import assert from "node:assert/strict";
import { it } from "node:test";

import type { Asset, Trade } from "../domain/types.ts";
import {
  PICKS,
  PICKS_CSV,
  PLAYERS_CSV,
  picksCsv,
  table,
} from "../testing/fixtures.ts";
import { ValueTable } from "../values/dynastyprocess.ts";
import type { EvaluationContext } from "./evaluator.ts";
import { analyzePriceSensitivity } from "./sensitivity.ts";

const player = (playerId: string): Asset => ({ kind: "player", playerId });
const pick = (season: number, round = 1, originalRosterId = 2): Asset => ({
  kind: "draft_pick",
  season,
  round,
  originalRosterId,
});

function trade(gives: readonly Asset[], gets: readonly Asset[]): Trade {
  return {
    id: "demo_trade",
    leagueId: "demo_league",
    completedAt: "2026-11-14T00:00:00Z",
    sides: [
      { rosterId: 1, sends: gives.map((asset) => ({ asset, toRosterId: 2 })) },
      { rosterId: 2, sends: gets.map((asset) => ({ asset, toRosterId: 1 })) },
    ],
  };
}

const context: EvaluationContext = {
  values: table(),
  rosterId: 1,
  evaluationTime: "2026-11-14T00:00:00Z",
};

it("separates unknown price at parity from the price for an accept lean", () => {
  const result = analyzePriceSensitivity(
    trade([player("105")], [player("unlisted")]),
    context,
  );
  assert.equal(result.parityUnknownNet, 2500);
  assert.match(result.lines.join("\n"), /2,689/);
  assert.equal(result.supportsDirectionalVerdict, false);
});

it("uses net unknown value when both sides contain missing prices", () => {
  const result = analyzePriceSensitivity(
    trade(
      [player("105"), player("unlisted1")],
      [player("107"), player("unlisted2")],
    ),
    context,
  );
  assert.equal(result.parityUnknownNet, 1500);
  assert.match(result.lines.join("\n"), /unknown received minus unknown sent/i);
  assert.equal(result.status, "incomplete");
});

it("shows 4,613, 2,027 and 1,001 against 2,500 as mixed", () => {
  const result = analyzePriceSensitivity(
    trade([player("105")], [pick(2027)]),
    context,
  );
  assert.deepEqual(
    result.groups[0]?.options.map((option) => [option.tier, option.get]),
    [
      ["early", 4613],
      ["mid", 2027],
      ["late", 1001],
    ],
  );
  assert.deepEqual(result.gapRange, [-1499, 2113]);
  assert.equal(result.status, "mixed");
  assert.equal(result.supportsDirectionalVerdict, false);
});

it("varies tiers across rounds from the same original roster", () => {
  const values = new ValueTable({
    playersCsv: PLAYERS_CSV,
    picksCsv: picksCsv("2026-11-13", [
      ...PICKS,
      ["2027 Early 2nd", 130],
      ["2027 Late 2nd", 190],
    ]),
    sleeperIdByFpId: new Map([["9005", "105"]]),
    format: "1qb",
  });
  const result = analyzePriceSensitivity(trade([pick(2027)], [pick(2027, 2)]), {
    ...context,
    values,
    pickTier: (asset) => (asset.round === 1 ? "mid" : undefined),
  });
  assert.equal(result.knownGive, 2027);
  assert.equal(result.knownGet, 0);
  assert.equal(result.groups[0]?.round, 2);
  assert.equal(result.evaluatedCombinations, 3);

  const bothUnsettled = analyzePriceSensitivity(
    trade([pick(2027)], [pick(2027, 2)]),
    { ...context, values },
  );
  assert.equal(bothUnsettled.evaluatedCombinations, 9);
});

it("keeps identical rights in the same scenario tier", () => {
  const result = analyzePriceSensitivity(
    trade([pick(2027)], [pick(2027)]),
    context,
  );
  assert.equal(result.groups.length, 1);
  assert.equal(result.evaluatedCombinations, 3);
  assert.deepEqual(result.gapRange, [0, 0]);
});

it("assesses pick freshness using the pick file date", () => {
  for (const pickDate of ["2026-10-20", "2026-11-13", "2026-11-15"]) {
    const values = new ValueTable({
      playersCsv: PLAYERS_CSV,
      picksCsv: PICKS_CSV.replaceAll("2026-11-13", pickDate),
      sleeperIdByFpId: new Map([["9007", "107"]]),
      format: "1qb",
    });
    const result = analyzePriceSensitivity(
      trade([player("107")], [pick(2027)]),
      {
        ...context,
        values,
      },
    );
    assert.equal(result.status, pickDate === "2026-11-13" ? "mixed" : "stale");
    assert.match(
      result.lines.join("\n"),
      new RegExp(`Pick quote date ${pickDate}`),
    );
    const playersOnly = analyzePriceSensitivity(trade([], [player("107")]), {
      ...context,
      values,
    });
    assert.equal(playersOnly.status, "stable");
  }
});

it("distinguishes class quotes, missing tier rows and extrapolated prices", () => {
  // No 2026 first-round slot from 1.05 to 1.08 is quoted.
  assert.equal(context.values.pickScenario(2026, 1, "mid", 12), undefined);
  // A 3-team league's late first is overall pick 3, which is not quoted:
  // priced at the grid's own late third (1.12), and it says so.
  assert.match(
    context.values.pickScenario(2026, 1, "late", 3)?.assumption ?? "",
    /not every slot of the league's late third is quoted/,
  );
  assert.equal(context.values.pickClass(2028, 1)?.value, 1602);
  assert.equal(context.values.pickClass(2029, 1), undefined);
  const classOnly = analyzePriceSensitivity(
    trade([player("105")], [pick(2028)]),
    context,
  );
  assert.equal(classOnly.status, "incomplete");
  assert.match(classOnly.lines.join("\n"), /class quote/i);
  const extrapolated = analyzePriceSensitivity(
    trade([player("105")], [pick(2029)]),
    context,
  );
  assert.match(
    extrapolated.lines.join("\n"),
    /no usable in-season tier quote/i,
  );
});

it("uses market prices", () => {
  const result = analyzePriceSensitivity(
    trade([player("105")], [player("103")]),
    context,
  );
  assert.equal(result.knownGet, 3000);
  assert.equal(result.status, "stable");
  assert.equal(result.directionalSide, "accept");
});

it("reports the single band of a fully priced trade", () => {
  const result = analyzePriceSensitivity(
    trade([player("102")], [player("101")]),
    context,
  );
  assert.deepEqual(result.bands, ["strong"]); // 8000 for 6000 is 25%
});

it("reports every band the quoted tiers reach, even on one side", () => {
  // 5,000 received for a 2027 1st: 4,613 early is 8%, 1,001 late is 80%.
  const result = analyzePriceSensitivity(
    trade([pick(2027)], [player("104"), player("107")]),
    context,
  );
  assert.equal(result.status, "stable");
  assert.equal(result.directionalSide, "accept");
  assert.equal(result.bands.length, 2);
  assert.deepEqual(result.bands, ["lean", "strong"]);
});

it("reports no band when no combination was evaluated", () => {
  const result = analyzePriceSensitivity(
    trade([player("105")], [player("unlisted")]),
    context,
  );
  assert.equal(result.status, "incomplete");
  assert.deepEqual(result.bands, []);
});

it("says market value, never adjusted points", () => {
  const result = analyzePriceSensitivity(
    trade([player("105")], [player("103")]),
    context,
  );
  const text = result.lines.join("\n");
  assert.doesNotMatch(text, /adjusted/i);
  assert.match(text, /Price sensitivity uses market value\./);
  assert.match(text, /Known market points received 3,000, sent 2,500\./);
  // Still market value when the caller counts age in its own verdict.
  const counted = analyzePriceSensitivity(
    trade([player("105")], [player("103")]),
    { ...context, countUnproven: true },
  );
  assert.equal(counted.knownGet, 3000);
});

it("marks stale and future prices as unusable for a directional verdict", () => {
  for (const evaluationTime of [
    "2026-12-01T00:00:00Z",
    "2026-11-12T00:00:00Z",
  ]) {
    const result = analyzePriceSensitivity(
      trade([player("105")], [player("101")]),
      {
        ...context,
        evaluationTime,
      },
    );
    assert.equal(result.status, "stale");
    assert.equal(result.supportsDirectionalVerdict, false);
  }
});

it("checks all mixed-tier combinations before calling a result stable", () => {
  const result = analyzePriceSensitivity(
    trade([pick(2027, 1, 2)], [pick(2027, 1, 1), player("107")]),
    context,
  );
  assert.equal(result.evaluatedCombinations, 9);
  assert.equal(result.status, "mixed");
});

it("withholds a verdict above the combination limit", () => {
  const result = analyzePriceSensitivity(
    trade(
      [player("107")],
      Array.from({ length: 10 }, (_, i) => pick(2027, 1, i + 1)),
    ),
    context,
  );
  assert.equal(result.status, "incomplete");
  assert.equal(result.gapRange, undefined);
  assert.equal(result.supportsDirectionalVerdict, false);
  assert.match(result.lines.join("\n"), /combination limit/i);
});

it("uses post-trade cut costs and withholds verdicts if a cut is unpriced", () => {
  const proposal = trade([player("105")], [player("101")]);
  const priced = analyzePriceSensitivity(proposal, {
    ...context,
    rosterCosts: [{ kind: "player", playerId: "102" }],
  });
  assert.equal(priced.knownGive, 8500);
  assert.equal(priced.directionalSide, "fair");

  const missing = analyzePriceSensitivity(proposal, {
    ...context,
    rosterCosts: [{ kind: "player", playerId: "unlisted" }],
  });
  assert.equal(missing.knownGive, 2500);
  assert.equal(missing.status, "incomplete");
  assert.match(missing.lines.join("\n"), /hypothetical cut.*unlisted/i);
});

it("gives a positive break-even for the side carrying the uncertain assets", () => {
  for (const [proposal, flow] of [
    [trade([player("105")], [pick(2027)]), "received"],
    [trade([pick(2027)], [player("105")]), "sent"],
  ] as const) {
    const lines = analyzePriceSensitivity(proposal, context).lines.join("\n");
    assert.match(lines, new RegExp("2,500 market points " + flow + " to tie"));
    assert.doesNotMatch(lines, /net unknown points/);
  }
});

it("explains unreachable ties, zero-price ties and lean thresholds already met", () => {
  for (const [proposal, flow, lean] of [
    [
      trade([player("107")], [player("105"), player("unknown")]),
      "received",
      "accept",
    ],
    [
      trade([player("105"), player("unknown")], [player("107")]),
      "sent",
      "decline",
    ],
  ] as const) {
    const lines = analyzePriceSensitivity(proposal, context).lines.join("\n");
    assert.match(
      lines,
      new RegExp("known " + flow + " value leads by 1,500", "i"),
    );
    assert.match(lines, /cannot tie at a nonnegative price/i);
    assert.match(
      lines,
      new RegExp("already meet the " + lean + "-lean threshold"),
    );
  }
  const tied = analyzePriceSensitivity(
    trade([], [player("unknown")]),
    context,
  ).lines.join("\n");
  assert.match(tied, /tie only at zero/i);
  assert.match(tied, /at least 1 unknown points? received/);
});

it("keeps the signed net equation for a transfer with unresolved direction", () => {
  const result = analyzePriceSensitivity(trade([player("105")], [pick(2027)]), {
    ...context,
    caveats: ["FAAB direction unresolved"],
  });
  assert.match(result.lines.join("\n"), /2,500 net unknown points/);
});

it("supports a verdict that no price for a one-price class could change", () => {
  // 1,000 and a 2028 2nd for 8,000. The highest 2nd quoted is 2026 2.01 at 626.
  const thrownIn = analyzePriceSensitivity(
    trade([player("107"), pick(2028, 2)], [player("101")]),
    context,
  );
  assert.equal(thrownIn.status, "stable");
  assert.equal(thrownIn.directionalSide, "accept");
  assert.equal(thrownIn.supportsDirectionalVerdict, true);
  assert.deepEqual(thrownIn.gapRange, [6374, 7000]);
  const text = thrownIn.lines.join("\n");
  assert.match(text, /class quote 193/);
  assert.match(text, /from 0 to 626, the highest quote for any round 2 pick/);
  assert.doesNotMatch(text, /quoted tier combinations|coverage is incomplete/);

  // A class beyond the source's horizon is bounded the same way.
  const beyond = analyzePriceSensitivity(
    trade([player("107"), pick(2029, 2)], [player("101")]),
    context,
  );
  assert.equal(beyond.directionalSide, "accept");
});

it("withholds when a one-price class could change the verdict or has no quote", () => {
  // 2,500 for a 2028 1st listed at 1,602: worth 0 to 6,563.
  const open = analyzePriceSensitivity(
    trade([player("105")], [pick(2028)]),
    context,
  );
  assert.equal(open.status, "incomplete");
  assert.equal(open.supportsDirectionalVerdict, false);
  // The source lists no 4th-round pick at all, so there is no upper bound.
  const unquoted = analyzePriceSensitivity(
    trade([player("107"), pick(2028, 4)], [player("101")]),
    context,
  );
  assert.equal(unquoted.status, "incomplete");
});

it("bounds a one-price class together with tiered picks", () => {
  const result = analyzePriceSensitivity(
    trade([player("107"), pick(2028, 2)], [player("101"), pick(2027)]),
    context,
  );
  assert.equal(result.evaluatedCombinations, 6);
  assert.equal(result.directionalSide, "accept");
});
