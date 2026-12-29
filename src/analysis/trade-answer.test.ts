/** SYNTHETIC: invented league, rosters, players and points. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Asset, Trade } from "../domain/types.ts";
import { assessProposal } from "../proposal-report.ts";
import type { SleeperLeague, SleeperRoster } from "../sleeper/public.ts";
import { kickerTable } from "../testing/fixtures.ts";
import type { History } from "./history.ts";
import { CATEGORIES, type LeaguePrices } from "./league-price.ts";
import { buildAnswer } from "./trade-answer.ts";
import { currentPickTier, type ProposalInventory } from "./validity.ts";
import type { SeasonPoints } from "./weekly-points.ts";

const values = kickerTable();
const league: SleeperLeague = {
  league_id: "100",
  season: "2026",
  status: "in_season",
  total_rosters: 2,
  roster_positions: ["RB", "WR", "BN"],
};
const rosters: SleeperRoster[] = [
  { roster_id: 1, players: ["102", "105", "999"] },
  { roster_id: 2, players: ["101", "201"] },
];
const inventory: ProposalInventory = { rosters, season: 2026 };
const context = {
  values,
  rosterId: 1,
  evaluationTime: "2026-11-19T12:00:00.000Z",
};

function seasonPoints(games: Readonly<Record<string, number>>): SeasonPoints {
  return {
    season: 2026,
    weeks: 10,
    byPlayer: new Map(
      Object.entries(games).map(([id, played]) => [
        id,
        { games: played, average: 10 },
      ]),
    ),
  };
}

const NO_HISTORY: History = {
  status: "ok",
  reason: null,
  talks: [],
  decisions: [],
  omitted: { talks: 0, decisions: 0 },
};

function answer(
  give: string,
  get: string,
  points: SeasonPoints | undefined = seasonPoints({ "101": 8, "102": 8 }),
  prices: Parameters<typeof buildAnswer>[0]["prices"] = { status: "missing" },
  roster = rosters[0],
) {
  const trade: Trade = {
    id: "hand-entered",
    leagueId: "100",
    completedAt: context.evaluationTime,
    sides: [
      {
        rosterId: 1,
        sends: [{ asset: { kind: "player", playerId: give }, toRosterId: 2 }],
      },
      {
        rosterId: 2,
        sends: [{ asset: { kind: "player", playerId: get }, toRosterId: 1 }],
      },
    ],
  };
  const report = assessProposal(trade, inventory, context);
  return buildAnswer({
    trade,
    inventory,
    context,
    report: { ...report, cuts: [] },
    points,
    league,
    roster,
    offer: null,
    holds: [],
    ruleNotes: [],
    history: NO_HISTORY,
    prices,
  });
}

describe("buildAnswer", () => {
  it("names the players weekly points left out or could not weigh", () => {
    const ok = answer("102", "101").weeklyPoints;
    assert.deepEqual(ok.status === "ok" && ok.leftOut, [
      "Echo Tight",
      "player:999",
    ]);
    const short = answer("102", "101", seasonPoints({ "102": 8 }));
    assert.deepEqual(
      short.weeklyPoints.status === "unavailable" && short.weeklyPoints.missing,
      ["Alpha Runner"],
    );
  });

  it("names the rostered players weekly points did not count", () => {
    assert.ok(
      answer("102", "101").caveats.includes(
        "Weekly points do not count Echo Tight, player:999 in either lineup: too few games (under 4) or no known position.",
      ),
    );
    const all = answer("102", "101", undefined, undefined, {
      roster_id: 1,
      players: ["102"],
    });
    assert.equal(all.weeklyPoints.status, "ok");
    assert.doesNotMatch(all.caveats.join("\n"), /do not count/);
  });

  it("never starts a player on IR or taxi, and names each one", () => {
    const points = seasonPoints({ "101": 8, "102": 8, "105": 8 });
    const lineup = (roster: Partial<SleeperRoster>) =>
      answer("105", "101", points, undefined, {
        roster_id: 1,
        players: ["102", "105"],
        reserve: null,
        taxi: null,
        ...roster,
      });
    const active = lineup({});
    assert.equal(
      active.weeklyPoints.status === "ok" && active.weeklyPoints.before,
      10,
    );
    for (const squad of ["reserve", "taxi"] as const) {
      const result = lineup({ [squad]: ["102"] });
      // With Bravo Catcher inactive nobody can start before the trade.
      assert.equal(result.weeklyPoints.status, "unavailable", squad);
    }
    const benched = lineup({
      players: ["102", "105", "999"],
      taxi: ["999"],
    });
    assert.deepEqual(
      benched.weeklyPoints.status === "ok" && benched.weeklyPoints.leftOut,
      [],
    );
    assert.ok(
      benched.caveats.includes(
        "Weekly points do not start player:999: on IR or taxi now.",
      ),
      benched.caveats.join("\n"),
    );
    assert.doesNotMatch(active.caveats.join("\n"), /IR or taxi/);
  });

  it("says when IR or taxi membership is unknown", () => {
    assert.ok(
      answer("102", "101").caveats.includes(
        "Sleeper did not list who is on IR or taxi, so weekly points may start a player who cannot play.",
      ),
    );
  });

  it("says when weekly points come from an earlier season", () => {
    const points = seasonPoints({ "101": 8, "102": 8 });
    assert.ok(
      answer("102", "101", { ...points, season: 2025 }).caveats.includes(
        "Weekly points are from the 2025 season, not 2026.",
      ),
    );
    assert.doesNotMatch(
      answer("102", "101", points).caveats.join("\n"),
      /Weekly points are from/,
    );
  });

  it("compares no points for a trade that cannot happen", () => {
    const result = answer("101", "102");
    assert.equal(result.ownership.status, "impossible");
    assert.equal(result.weeklyPoints.status, "unavailable");
    assert.equal(result.market.direction, "withheld");
  });

  it("says an unpriced asset counts as nothing in the totals", () => {
    const result = answer("102", "201");
    assert.equal(result.market.direction, "withheld");
    assert.match(result.caveats.join("\n"), /Kilo Kicker.*count as 0/);
    assert.match(result.caveats.join("\n"), /Verdict withheld/);
  });

  /** Invented saved prices: RB at the top of the range, WR at the bottom. */
  function saved(passed: boolean, status: "ok" | "stale") {
    const categories = Object.fromEntries(
      CATEGORIES.map((c) => {
        const factor =
          c === "RB" ? Math.exp(0.7) : c === "WR" ? Math.exp(-0.7) : 1;
        const trades = c === "RB" || c === "WR" ? 80 : 0;
        return [c, { factor, low: factor, high: factor, trades }];
      }),
    ) as LeaguePrices["categories"];
    const prices: LeaguePrices = {
      version: 1,
      producedAt: "2026-10-01T00:00:00.000Z",
      scope: "0".repeat(64),
      format: "1qb",
      trades: 200,
      passed,
      improvement: { mean: 0.1, low: 0.05, high: 0.15 },
      unfactoredGap: 0.3,
      categories,
      atLimit: ["RB", "WR"],
    };
    return { status, prices };
  }

  it("puts the league price beside an unchanged market answer", () => {
    const without = answer("102", "101");
    const { leaguePrice, ...rest } = answer(
      "102",
      "101",
      undefined,
      saved(true, "ok"),
    );
    assert.equal(leaguePrice.status, "ok");
    assert.deepEqual(rest.market, without.market);
    assert.deepEqual(rest.report, without.report);
    assert.equal(without.leaguePrice.status, "unavailable");
    const added = rest.caveats.filter((c) => !without.caveats.includes(c));
    assert.match(
      added.join("\n"),
      /accepted trades.*not a forecast.*does not change the verdict/,
    );
    assert.match(added.join("\n"), /RB, WR.*further out.*rough guide/);
    assert.doesNotMatch(added.join("\n"), /2026-10-01/);
  });

  it("says which factors were never fitted", () => {
    const fitted = answer("102", "101", undefined, saved(true, "ok"));
    assert.doesNotMatch(fitted.caveats.join("\n"), /too few trades/);
    const loaded = saved(true, "ok");
    const thin = answer("102", "101", undefined, {
      ...loaded,
      prices: {
        ...loaded.prices,
        categories: {
          ...loaded.prices.categories,
          WR: { factor: 1, low: 1, high: 1, trades: 29 },
        },
        atLimit: [],
      },
    });
    assert.match(
      thin.caveats.join("\n"),
      /for WR is held at market value.*too few trades.*not measured/,
    );
  });

  it("names unpriced assets by key in the caveat", () => {
    assert.match(
      answer("102", "201").caveats.join("\n"),
      /No price for Kilo Kicker \(K\) \[player:201\]/,
    );
  });

  it("says an unsettled pick's league price assumes a slot", () => {
    const pick: Asset = {
      kind: "draft_pick",
      season: 2026,
      round: 1,
      originalRosterId: 2,
    };
    const trade: Trade = {
      id: "hand-entered",
      leagueId: "100",
      completedAt: context.evaluationTime,
      sides: [
        {
          rosterId: 1,
          sends: [
            { asset: { kind: "player", playerId: "102" }, toRosterId: 2 },
          ],
        },
        { rosterId: 2, sends: [{ asset: pick, toRosterId: 1 }] },
      ],
    };
    const settled: ProposalInventory = {
      ...inventory,
      tradedPicks: [],
      currentDraftRounds: 4,
      pickSeasons: new Map([[2026, "open"]]),
      currentOrder: {
        format: "linear",
        slotByOrigin: new Map([
          [2, 1],
          [1, 2],
        ]),
      },
    };
    const caveats = (held: ProposalInventory, passed = true) =>
      buildAnswer({
        trade,
        inventory: held,
        context,
        report: { ...assessProposal(trade, held, context), cuts: [] },
        points: undefined,
        league,
        roster: rosters[0],
        offer: null,
        holds: [],
        ruleNotes: [],
        history: NO_HISTORY,
        prices: saved(passed, "ok"),
      }).caveats.join("\n");
    const assumed = /same assumed slot as the market total.*could change/;
    assert.match(caveats(inventory), assumed);
    assert.doesNotMatch(caveats(settled), assumed);
    assert.doesNotMatch(caveats(inventory, false), assumed);
  });

  /** A sketch or trade of Bravo Catcher for one pick, with nothing saved. */
  function forPick(
    pick: Pick<Extract<Asset, { kind: "draft_pick" }>, "season" | "round">,
    held: ProposalInventory = inventory,
    pickContext: Parameters<typeof buildAnswer>[0]["context"] = context,
  ) {
    const trade: Trade = {
      id: "hand-entered",
      leagueId: "100",
      completedAt: context.evaluationTime,
      sides: [
        {
          rosterId: 1,
          sends: [
            { asset: { kind: "player", playerId: "102" }, toRosterId: 2 },
          ],
        },
        {
          rosterId: 2,
          sends: [
            {
              asset: { kind: "draft_pick", originalRosterId: 2, ...pick },
              toRosterId: 1,
            },
          ],
        },
      ],
    };
    const scoring = {
      ...pickContext,
      pickTier: (p: Parameters<typeof currentPickTier>[0]) =>
        currentPickTier(p, held),
    };
    return buildAnswer({
      trade,
      inventory: held,
      context: pickContext,
      report: { ...assessProposal(trade, held, scoring), cuts: [] },
      points: undefined,
      league,
      roster: rosters[0],
      offer: null,
      holds: [],
      ruleNotes: [],
      history: NO_HISTORY,
      prices: { status: "missing" },
    });
  }

  it("says how the market total prices an unsettled pick, with no league price saved", () => {
    for (const [pick, value, how] of [
      [
        { season: 2026, round: 1 },
        values.pick(2026, 1)?.value,
        "2026 1st: draft slot unknown, valued at the round average.",
      ],
      [
        { season: 2027, round: 1 },
        values.pick(2027, 1)?.value,
        "2027 1st: draft slot unknown, valued as a mid-round pick.",
      ],
      [
        { season: 2028, round: 1 },
        values.pick(2028, 1)?.value,
        "2028 1st: the source lists one price for the whole round.",
      ],
      [
        { season: 2029, round: 1 },
        values.pick(2028, 1)?.value,
        "2029 1st: beyond the source's horizon, valued as a 2028 1st.",
      ],
    ] as const) {
      const result = forPick(pick);
      assert.equal(result.leaguePrice.status, "unavailable");
      assert.equal(result.market.get, value);
      assert.ok(
        result.caveats.includes(
          `The draft slot of ${String(pick.season)} round 1 from roster 2 is not settled, so its price in the market total is an assumption. ${how} The margin could change with the slot.`,
        ),
        result.caveats.join("\n"),
      );
    }
  });

  it("calls an unpriced pick unpriced, not assumed", () => {
    const text = forPick({ season: 2027, round: 5 }).caveats.join("\n");
    assert.match(text, /No price for .*\[pick:2027:5:2\]/);
    assert.doesNotMatch(text, /not settled/);
  });

  it("says when a settled pick is still priced by assumption", () => {
    const open = (season: number): ProposalInventory => ({
      ...inventory,
      season,
      tradedPicks: [],
      currentDraftRounds: 4,
      pickSeasons: new Map([[season, "open"]]),
      currentOrder: {
        format: "linear",
        slotByOrigin: new Map([
          [2, 1],
          [1, 2],
        ]),
      },
    });
    const quoted = forPick({ season: 2027, round: 1 }, open(2027));
    assert.equal(quoted.ownership.status, "verified");
    assert.doesNotMatch(quoted.caveats.join("\n"), /not settled|assumption/);
    const borrowed = forPick({ season: 2029, round: 1 }, open(2029));
    const text = borrowed.caveats.join("\n");
    assert.match(text, /2029 round 1 from roster 2 .*valued as a 2028 1st\./);
    assert.doesNotMatch(text, /not settled/);
  });

  const TOO_OLD = "Verdict withheld: these market values are too old";
  const NO_DIRECTION = /does not establish one direction/;

  it("gives the age of stale values as the reason for no verdict", () => {
    const late = { ...context, evaluationTime: "2026-12-03T12:00:00.000Z" };
    const result = forPick({ season: 2027, round: 1 }, inventory, late);
    const stale = result.caveats.filter((c) => c.startsWith(TOO_OLD));
    assert.deepEqual(stale, [
      "Verdict withheld: these market values are too old. Player values are dated 2026-11-13 (20 days old) and pick values are dated 2026-11-13 (20 days old); the limit is 14 days. The market totals and any league price use the same values.",
    ]);
    assert.equal(result.market.direction, "withheld");
  });

  it("does not blame the evidence when the values are stale", () => {
    const late = { ...context, evaluationTime: "2026-12-03T12:00:00.000Z" };
    const verified: ProposalInventory = { ...inventory };
    const trade: Trade = {
      id: "hand-entered",
      leagueId: "100",
      completedAt: late.evaluationTime,
      sides: [
        {
          rosterId: 1,
          sends: [
            { asset: { kind: "player", playerId: "102" }, toRosterId: 2 },
          ],
        },
        {
          rosterId: 2,
          sends: [
            { asset: { kind: "player", playerId: "101" }, toRosterId: 1 },
          ],
        },
      ],
    };
    const caveats = (now: typeof context) => {
      const report = assessProposal(trade, verified, now);
      return {
        lines: report.lines.join("\n"),
        caveats: buildAnswer({
          trade,
          inventory: verified,
          context: now,
          report: { ...report, cuts: [] },
          points: undefined,
          league,
          roster: rosters[0],
          offer: null,
          holds: [],
          ruleNotes: [],
          history: NO_HISTORY,
          prices: saved(true, "ok"),
        }).caveats,
      };
    };
    const old = caveats(late);
    // The text report keeps its wording; only the caveats give the cause.
    assert.match(old.lines, NO_DIRECTION);
    assert.doesNotMatch(old.caveats.join("\n"), NO_DIRECTION);
    assert.equal(old.caveats.filter((c) => c.startsWith(TOO_OLD)).length, 1);
    // No pick is traded, so the age of the pick values is not a reason.
    assert.doesNotMatch(old.caveats.join("\n"), /pick values/);
    // Fourteen days exactly is still inside the limit.
    const edge = caveats({
      ...context,
      evaluationTime: "2026-11-27T00:00:00.000Z",
    });
    assert.doesNotMatch(edge.caveats.join("\n"), /too old/);
  });

  it("dates a stale league price", () => {
    const result = answer("102", "101", undefined, saved(true, "stale"));
    assert.equal(
      result.leaguePrice.status === "ok" && result.leaguePrice.stale,
      true,
    );
    assert.match(result.caveats.join("\n"), /2026-10-01/);
  });

  it("adds no league price caveat when the test did not pass", () => {
    const result = answer("102", "101", undefined, saved(false, "stale"));
    assert.equal(result.leaguePrice.status, "generic");
    assert.deepEqual(result.caveats, answer("102", "101").caveats);
  });
});
