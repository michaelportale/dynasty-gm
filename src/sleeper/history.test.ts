import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fakeFetch } from "../testing/fixtures.ts";
import {
  draftedPlayer,
  leagueSizeAtTradeTime,
  loadLeagueHistory,
  seasonFinish,
  tierAtTradeTime,
  tierFromFinish,
  tierRuleCheck,
  TradeDataError,
  tradeFromSleeper,
} from "./history.ts";
import { SleeperPublic, type SleeperTrade } from "./public.ts";

// SYNTHETIC IDs, matching tests/sleeper/league.test.json.
const LEAGUE = "100000000000000001";
const PREVIOUS = "100000000000000000";
const ROOT = "https://api.sleeper.app/v1";

const ROW: SleeperTrade = {
  transaction_id: "9000000000000000001",
  status_updated: Date.UTC(2026, 8, 12, 15, 30),
  roster_ids: [1, 9],
  adds: { "101": 1, "102": 9 },
  drops: { "101": 9, "102": 1 },
  draft_picks: [
    {
      season: "2028",
      round: 2,
      roster_id: 11,
      owner_id: 9,
      previous_owner_id: 1,
    },
  ],
  waiver_budget: [],
};

describe("tradeFromSleeper", () => {
  it("builds one side per roster with each asset's recipient", () => {
    assert.deepEqual(tradeFromSleeper(ROW, LEAGUE), {
      hasFaab: false,
      trade: {
        id: "9000000000000000001",
        leagueId: LEAGUE,
        completedAt: "2026-09-12T15:30:00.000Z",
        sides: [
          {
            rosterId: 1,
            sends: [
              { asset: { kind: "player", playerId: "102" }, toRosterId: 9 },
              {
                asset: {
                  kind: "draft_pick",
                  season: 2028,
                  round: 2,
                  originalRosterId: 11,
                },
                toRosterId: 9,
              },
            ],
          },
          {
            rosterId: 9,
            sends: [
              { asset: { kind: "player", playerId: "101" }, toRosterId: 1 },
            ],
          },
        ],
      },
    });
  });

  it("keeps every side and the recipient of each leg in a three-party history row", () => {
    const { trade } = tradeFromSleeper(
      {
        ...ROW,
        roster_ids: [9, 1, 3],
        adds: { "101": 1, "102": 3, "103": 9 },
        drops: { "101": 9, "102": 1, "103": 3 },
        draft_picks: [],
      },
      LEAGUE,
    );
    assert.deepEqual(
      trade.sides.map((s) => [s.rosterId, s.sends[0]?.toRosterId]),
      [
        [9, 1],
        [1, 3],
        [3, 9],
      ],
    );
    assert.throws(
      () => tradeFromSleeper({ ...ROW, roster_ids: [1, 9, 9] }, LEAGUE),
      TradeDataError,
    );
  });

  it("flags FAAB and accepts a trade with no players", () => {
    const picksOnly = tradeFromSleeper(
      { ...ROW, adds: null, drops: null, waiver_budget: [{ amount: 5 }] },
      LEAGUE,
    );
    assert.equal(picksOnly.hasFaab, true);
    assert.equal(picksOnly.trade.sides[1].sends.length, 0);
  });

  it("rejects trades that break the invariants the types cannot express", () => {
    const invalid: Partial<SleeperTrade>[] = [
      { roster_ids: [1] },
      { roster_ids: [1, 1] },
      { adds: { "101": 1 }, drops: {} },
      { adds: { "101": 1 }, drops: { "999": 9 } },
      { adds: { "101": 1 }, drops: { "101": 1 } },
      { adds: { "101": 5 }, drops: { "101": 9 } },
      { adds: { "101": 1 }, drops: { "101": 5 } },
      {
        draft_picks: [
          {
            season: "2028",
            round: 1,
            roster_id: 1,
            owner_id: 9,
            previous_owner_id: 9,
          },
        ],
      },
    ];
    for (const change of invalid) {
      assert.throws(
        () => tradeFromSleeper({ ...ROW, ...change }, LEAGUE),
        TradeDataError,
        JSON.stringify(change),
      );
    }
  });
});

// A synthetic 12-team league where 8 make the playoffs: rosters 1-4 miss, 5-12 finish
// in places 8 (roster 5) down to 1 (roster 12).
const FINISH = seasonFinish(
  [
    { w: 12, l: 11, p: 1 },
    { w: 10, l: 9, p: 3 },
    { w: 8, l: 7, p: 5 },
    { w: 6, l: 5, p: 7 },
  ],
  12,
);
const pickOf = (season: number, originalRosterId: number) =>
  ({ kind: "draft_pick", season, round: 1, originalRosterId }) as const;
const tradeIn = (leagueId: string) => tradeFromSleeper(ROW, leagueId).trade;

describe("tierFromFinish", () => {
  it("puts non-playoff teams early and playoff teams by reverse finish", () => {
    assert.deepEqual(
      [1, 4, 5, 8, 9, 12].map((roster) => tierFromFinish(FINISH, roster)),
      ["early", "early", "mid", "mid", "late", "late"],
    );
  });

  it("gives no tier to a playoff team with no recorded place", () => {
    const partial = seasonFinish(
      [
        { w: 12, l: 11, p: 1 },
        { w: 12, l: 6 },
      ],
      12,
    );
    assert.equal(tierFromFinish(partial, 6), undefined);
    assert.equal(tierFromFinish(partial, 12), "late");
  });

  it("gives non-playoff teams no tier when they would span two", () => {
    // Six of twelve miss the playoffs: slots 1-6 cover early and mid.
    const half = seasonFinish(
      [
        { w: 12, l: 11, p: 1 },
        { w: 10, l: 9, p: 3 },
        { w: 8, l: 7, p: 5 },
      ],
      12,
    );
    assert.equal(tierFromFinish(half, 1), undefined);
    assert.equal(tierFromFinish(half, 7), "mid");
  });
});

describe("tierRuleCheck", () => {
  it("compares the rule with the slots rosters actually drafted from", () => {
    const draft = (slots: [number, number][]) => ({
      slotByRoster: new Map(slots),
      playerBySlot: new Map<string, string>(),
    });
    const check = tierRuleCheck({
      finishes: new Map([[2025, FINISH]]),
      drafts: new Map([
        // Roster 1 early (slot 2): match. Roster 12 late (slot 12): match.
        // Roster 5 predicted mid but drafted from slot 1: miss.
        [
          2026,
          draft([
            [1, 2],
            [12, 12],
            [5, 1],
          ]),
        ],
        // No 2026 finish on record, so the 2027 draft is not checked.
        [2027, draft([[1, 1]])],
      ]),
    });
    assert.deepEqual(check, { checked: 3, matched: 2 });
  });
});

it("puts a slot in the same third as the price does", () => {
  // 10 teams: thirds of 3, 4 and 3 slots, as `pickTierForSlot` draws them.
  // Slot 4 (seventh place among the playoff teams' slots) is mid.
  const finish = {
    rosters: 10,
    playoffTeams: new Set([4]),
    place: new Map([[4, 7]]),
  };
  assert.equal(tierFromFinish(finish, 4), "mid");
});

describe("tierAtTradeTime has no lookahead", () => {
  const history = {
    finishes: new Map([[2025, FINISH]]),
    seasonByLeague: new Map([
      [LEAGUE, 2026],
      [PREVIOUS, 2025],
    ]),
  };

  it("knows a tier only for this season's draft, from last season's finish", () => {
    assert.equal(
      tierAtTradeTime(history, tradeIn(LEAGUE), pickOf(2026, 12)),
      "late",
    );
    assert.equal(
      tierAtTradeTime(history, tradeIn(LEAGUE), pickOf(2026, 2)),
      "early",
    );
  });

  it("knows the league size from the same finish", () => {
    assert.equal(
      leagueSizeAtTradeTime(history, tradeIn(LEAGUE)),
      FINISH.rosters,
    );
    assert.equal(leagueSizeAtTradeTime(history, tradeIn(PREVIOUS)), undefined);
  });

  it("does not know next season's order while this season is unfinished", () => {
    assert.equal(
      tierAtTradeTime(history, tradeIn(LEAGUE), pickOf(2027, 12)),
      undefined,
    );
    // A 2026 pick traded during the 2025 season: 2025 had not finished yet.
    assert.equal(
      tierAtTradeTime(history, tradeIn(PREVIOUS), pickOf(2026, 12)),
      undefined,
    );
  });

  it("is unchanged by anything recorded after the trade", () => {
    // The same trades, with the future filled in: the trade's own season
    // finishes in the opposite order and a later season exists. A tier read
    // from any of it would differ.
    const reversed = seasonFinish(
      [
        { w: 5, l: 6, p: 1 },
        { w: 7, l: 8, p: 3 },
        { w: 9, l: 10, p: 5 },
        { w: 11, l: 12, p: 7 },
      ],
      12,
    );
    const later = {
      finishes: new Map([
        [2025, FINISH],
        [2026, reversed],
        [2027, reversed],
      ]),
      seasonByLeague: new Map([
        ...history.seasonByLeague,
        ["100000000000000002", 2027],
      ]),
    };
    for (const leagueId of [LEAGUE, PREVIOUS]) {
      for (const season of [2026, 2027, 2028]) {
        for (const roster of [1, 5, 9, 12]) {
          assert.equal(
            tierAtTradeTime(later, tradeIn(leagueId), pickOf(season, roster)),
            tierAtTradeTime(history, tradeIn(leagueId), pickOf(season, roster)),
          );
        }
      }
    }
  });

  it("knows nothing when the previous season's finish is not on record", () => {
    const first = {
      finishes: new Map(),
      seasonByLeague: history.seasonByLeague,
    };
    assert.equal(
      tierAtTradeTime(first, tradeIn(LEAGUE), pickOf(2026, 12)),
      undefined,
    );
    assert.equal(
      tierAtTradeTime(history, tradeIn("999"), pickOf(2026, 12)),
      undefined,
    );
  });
});

describe("loadLeagueHistory", () => {
  const league = (id: string, season: string, previous: string | null) => ({
    league_id: id,
    season,
    previous_league_id: previous,
    status: season === "2026" ? "in_season" : "complete",
    total_rosters: 12,
    roster_positions: ["QB", "RB", "WR", "TE", "FLEX", "BN"],
    name: "ignored",
  });
  const weeks = (id: string) =>
    Object.fromEntries(
      Array.from({ length: 18 }, (_, index) => [
        `${ROOT}/league/${id}/transactions/${String(index + 1)}`,
        [] as unknown[],
      ]),
    );
  const routes = {
    ...weeks(LEAGUE),
    ...weeks(PREVIOUS),
    [`${ROOT}/league/${LEAGUE}`]: league(LEAGUE, "2026", PREVIOUS),
    [`${ROOT}/league/${PREVIOUS}`]: league(PREVIOUS, "2025", "0"),
    [`${ROOT}/league/${LEAGUE}/transactions/2`]: [
      { type: "trade", status: "complete", ...ROW },
      { type: "trade", status: "proposed", ...ROW, transaction_id: "42" },
      { type: "waiver", status: "complete", adds: { "5": 3 }, roster_ids: [3] },
      { type: "trade", status: "failed", ...ROW },
    ],
    [`${ROOT}/league/${PREVIOUS}/transactions/7`]: [
      {
        type: "trade",
        status: "complete",
        ...ROW,
        transaction_id: "9000000000000000000",
        status_updated: Date.UTC(2025, 9, 20),
      },
    ],
    [`${ROOT}/league/${PREVIOUS}/winners_bracket`]: [
      { r: 1, m: 1, w: 3, l: 4 },
      { r: 2, m: 2, w: 5, l: 3, p: 1 },
    ],
    [`${ROOT}/league/${LEAGUE}/drafts`]: [{ draft_id: "200000000000000001" }],
    [`${ROOT}/league/${PREVIOUS}/drafts`]: [{ draft_id: "200000000000000000" }],
    [`${ROOT}/draft/200000000000000001`]: {
      season: "2026",
      status: "complete",
      slot_to_roster_id: { "1": 11, "2": 1, "3": null },
    },
    [`${ROOT}/draft/200000000000000001/picks`]: [
      { round: 1, draft_slot: 1, player_id: "301" },
      { round: 2, draft_slot: 1, player_id: "302" },
      { round: 1, draft_slot: 2, player_id: null },
    ],
    [`${ROOT}/draft/200000000000000000`]: {
      season: "2025",
      status: "drafting",
      slot_to_roster_id: { "1": 4 },
    },
  };

  it("follows earlier seasons and keeps completed trades in date order", async () => {
    const history = await loadLeagueHistory(
      new SleeperPublic(fakeFetch(routes)),
      LEAGUE,
    );
    assert.deepEqual(history.seasons, [2025, 2026]);
    assert.deepEqual(
      history.trades.map(({ trade }) => [trade.id, trade.leagueId]),
      [
        ["9000000000000000000", PREVIOUS],
        ["9000000000000000001", LEAGUE],
      ],
    );
  });

  it("leaves duplicate selections unresolved regardless of which row lacks a player", async () => {
    const row = { round: 1, draft_slot: 1, pick_no: 1, player_id: "101" };
    const empty = { ...row, player_id: null };
    for (const duplicateRows of [
      [row, empty],
      [empty, row],
    ]) {
      const history = await loadLeagueHistory(
        new SleeperPublic(
          fakeFetch({
            ...routes,
            [`${ROOT}/draft/200000000000000001/picks`]: duplicateRows,
          }),
        ),
        LEAGUE,
      );
      assert.equal(
        history.attributionDrafts?.get(2026)?.[0]?.selections.has("1.11"),
        false,
      );
    }
  });

  it("uses chronological pick numbers for a snake draft and preserves separate season drafts", async () => {
    const history = await loadLeagueHistory(
      new SleeperPublic(
        fakeFetch({
          ...routes,
          [`${ROOT}/league/${LEAGUE}/drafts`]: [
            { draft_id: "71" },
            { draft_id: "72" },
          ],
          [`${ROOT}/draft/71`]: {
            season: "2026",
            status: "complete",
            type: "snake",
            settings: { teams: 12, player_type: 1 },
            slot_to_roster_id: { "1": 11 },
            start_time: Date.UTC(2026, 4, 1),
            last_picked: Date.UTC(2026, 4, 4),
          },
          [`${ROOT}/draft/71/picks`]: [
            { round: 2, draft_slot: 1, pick_no: 24, player_id: "302" },
          ],
          [`${ROOT}/draft/72`]: {
            season: "2026",
            status: "complete",
            settings: { player_type: 2 },
            slot_to_roster_id: { "1": 11 },
          },
          [`${ROOT}/draft/72/picks`]: [
            { round: 2, draft_slot: 1, pick_no: 13, player_id: "880" },
          ],
        }),
      ),
      LEAGUE,
    );
    const drafts = history.attributionDrafts?.get(2026);
    assert.equal(drafts?.length, 2);
    const rookie = drafts.find((d) => d.rookie === true);
    assert.deepEqual(rookie?.selections.get("2.11"), {
      slot: 12,
      playerId: "302",
    });
    assert.equal(rookie.end, "2026-05-04T00:00:00.000Z");
    assert.equal(drafts[1]?.rookie, false);
  });

  it("resolves a pick to the player drafted with it, for completed drafts only", async () => {
    const history = await loadLeagueHistory(
      new SleeperPublic(fakeFetch(routes)),
      LEAGUE,
    );
    const pick = (season: number, round: number, originalRosterId: number) =>
      ({ kind: "draft_pick", season, round, originalRosterId }) as const;
    // Roster 11 held slot 1, so its second-round pick was 2.01.
    assert.equal(draftedPlayer(history, pick(2026, 2, 11)), "302");
    assert.equal(draftedPlayer(history, pick(2026, 1, 11)), "301");
    // Slot 2 made no selection; roster 7 had no slot; 2025 is still drafting.
    assert.equal(draftedPlayer(history, pick(2026, 1, 1)), undefined);
    assert.equal(draftedPlayer(history, pick(2026, 1, 7)), undefined);
    assert.equal(draftedPlayer(history, pick(2025, 1, 4)), undefined);
    assert.equal(draftedPlayer(history, pick(2027, 1, 11)), undefined);
  });

  it("records how each completed season finished, and no bracket for a live one", async () => {
    const fetchImpl = fakeFetch(routes);
    const history = await loadLeagueHistory(
      new SleeperPublic(fetchImpl),
      LEAGUE,
    );
    assert.deepEqual([...history.finishes.keys()], [2025]);
    assert.deepEqual(history.finishes.get(2025), {
      rosters: 12,
      playoffTeams: new Set([3, 4, 5]),
      place: new Map([
        [5, 1],
        [3, 2],
      ]),
    });
    assert.deepEqual(
      [...history.seasonByLeague],
      [
        [LEAGUE, 2026],
        [PREVIOUS, 2025],
      ],
    );
    assert.deepEqual(
      history.lineupByLeague?.get(PREVIOUS),
      league(PREVIOUS, "2025", null).roster_positions,
    );
    assert.equal(
      fetchImpl.calls.includes(`${ROOT}/league/${LEAGUE}/winners_bracket`),
      false,
    );
  });

  it("fails closed on a transaction or league it cannot validate", async () => {
    for (const [url, body] of [
      [`${ROOT}/league/${LEAGUE}/transactions/3`, ["not an object"]],
      [
        `${ROOT}/league/${LEAGUE}/transactions/3`,
        [{ type: "trade", status: "complete", ...ROW, roster_ids: ["1", 9] }],
      ],
      [`${ROOT}/league/${LEAGUE}`, { league_id: LEAGUE }],
    ] as const) {
      await assert.rejects(
        loadLeagueHistory(
          new SleeperPublic(fakeFetch({ ...routes, [url]: body })),
          LEAGUE,
        ),
        { message: "api.sleeper.app returned unexpected data." },
      );
    }
  });
});
