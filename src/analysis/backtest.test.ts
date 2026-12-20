import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Asset, DraftPickAsset } from "../domain/types.ts";
import type { HistoricalTrade } from "../sleeper/history.ts";
import { PLAYERS, table } from "../testing/fixtures.ts";
import {
  pairedDifference,
  runBacktest,
  wilson,
  type BacktestInput,
  type BacktestResult,
} from "./backtest.ts";

const player = (playerId: string): Asset => ({ kind: "player", playerId });
const pick = (season: number, round: number): DraftPickAsset => ({
  kind: "draft_pick",
  season,
  round,
  originalRosterId: 11,
});

/** Roster 1 gives `gives` and gets `gets` from roster 2. SYNTHETIC. */
function traded(
  date: string,
  gives: readonly Asset[],
  gets: readonly Asset[],
  hasFaab = false,
): HistoricalTrade {
  return {
    hasFaab,
    trade: {
      id: date,
      leagueId: "100000000000000001",
      completedAt: `${date}T12:00:00.000Z`,
      sides: [
        {
          rosterId: 1,
          sends: gives.map((asset) => ({ asset, toRosterId: 2 })),
        },
        { rosterId: 2, sends: gets.map((asset) => ({ asset, toRosterId: 1 })) },
      ],
    },
  };
}

// Then: the shared fixture. Now: Alpha up, Bravo, Charlie and Foxtrot down.
const then = table({ date: "2025-01-03" });
const now = table({
  players: PLAYERS.map((row) => {
    const value = {
      "9001": 9000,
      "9002": 3000,
      "9003": 500,
      "9005": 2600,
      "9006": 1000,
    }[row[4]];
    return value === undefined ? row : [row[0], row[1], row[2], value, row[4]];
  }),
});

// Four weeks before early January: Alpha was higher and has been falling.
const earlier = table({
  date: "2024-12-06",
  players: PLAYERS.map((row) =>
    row[4] === "9001" ? [row[0], row[1], row[2], 9700, row[4]] : row,
  ),
});

const hit = traded("2026-09-01", [player("102")], [player("101")]);
const momentumTrade = traded("2025-01-20", [player("102")], [player("101")]);
const ageCurveHit = traded(
  "2025-12-01",
  [player("104")],
  [player("103"), player("107")],
);
const miss = traded(
  "2025-02-01",
  [player("105")],
  [player("106"), player("107")],
);
const fair = traded(
  "2025-03-01",
  [player("102")],
  [player("104"), player("106")],
);
// 8500 given for 8000: under 7% against roster 1, who ends up ahead. Over 18 months old.
const closeMiss = traded(
  "2025-01-10",
  [player("102"), player("105")],
  [player("101")],
);
const usedPick = traded("2025-06-01", [pick(2026, 1)], [player("102")]);
const futurePick = traded("2026-10-01", [pick(2028, 1)], [player("107")]);
const threeTeam: HistoricalTrade = {
  hasFaab: false,
  trade: {
    ...hit.trade,
    sides: [...hit.trade.sides, { rosterId: 3, sends: [] }],
  },
};

function run(
  trades: readonly HistoricalTrade[],
  pickTier: BacktestInput["pickTier"] = () => undefined,
  leagueSize?: BacktestInput["leagueSize"],
) {
  return runBacktest({
    ...(leagueSize && { leagueSize }),
    trades,
    now,
    nowTime: "2026-11-19T00:00:00Z",
    valuesAt: (time) =>
      Promise.resolve(
        time < "2024-12-01" ? undefined : time < "2025-01-03" ? earlier : then,
      ),
    draftedPlayer: (asset) => (asset.season === 2026 ? "101" : undefined),
    pickTier,
  });
}

/** `[calls, hits]` for the named row of the ablation table. */
function row(result: BacktestResult, name: string) {
  const variant = result.variants.find((v) => v.name.startsWith(name));
  assert.ok(variant, name);
  return {
    calls: [variant.calls.calls, variant.calls.hits],
    all: [variant.all.calls, variant.all.hits],
    vsMarket: [variant.gained, variant.lost],
  };
}

describe("runBacktest", () => {
  it("counts a hit when the side favored then is the side ahead now", async () => {
    const result = await run([hit]);
    for (const { calls, all } of result.variants) {
      assert.deepEqual(
        [calls, all],
        [
          { calls: 1, hits: 1 },
          { calls: 1, hits: 1 },
        ],
      );
    }
  });

  it("counts a miss when the favored side fell behind", async () => {
    const result = await run([miss]);
    assert.deepEqual(row(result, "Market value alone").calls, [1, 0]);
    assert.deepEqual(row(result, "+ age curve").calls, [1, 0]);
  });

  it("makes no call on a fair trade but still tracks which way it leaned", async () => {
    const result = await run([fair]);
    // At market the two sides are exactly even: no call and no lean.
    assert.deepEqual(row(result, "Market value alone"), {
      calls: [0, 0],
      all: [0, 0],
      vsMarket: [0, 0],
    });
    // The age curve tips it under 7%: still no call, but a lean, and wrong.
    assert.deepEqual(row(result, "+ age curve").calls, [0, 0]);
    assert.deepEqual(row(result, "+ age curve").all, [1, 0]);
    assert.equal(result.scored, 1);
  });

  it("counts where a signal and market value disagree", async () => {
    // At market the veteran side is even; the age curve leans against it, rightly.
    const result = await run([ageCurveHit]);
    assert.deepEqual(row(result, "+ age curve"), {
      calls: [1, 1],
      all: [1, 1],
      vsMarket: [1, 0],
    });
    assert.deepEqual(
      row(result, "+ age curve and pick tiers").vsMarket,
      [1, 0],
    );
    assert.deepEqual(row(result, "Evaluator").vsMarket, [0, 0]);
    assert.deepEqual(row(result, "+ package discount").vsMarket, [1, 0]);
  });

  it("scores every variant on the same trades, fixed by market value alone", async () => {
    const result = await run([
      hit,
      ageCurveHit,
      miss,
      fair,
      usedPick,
      futurePick,
    ]);
    assert.equal(result.scored, 6);
    assert.deepEqual(
      result.variants.map((variant) => variant.name),
      [
        "Market value alone",
        "+ age curve",
        "Evaluator: market value + settled pick tiers",
        "+ four-week momentum",
        "+ package discount",
        "+ age curve and pick tiers",
      ],
    );
    assert.deepEqual(row(result, "Market value alone").calls, [4, 2]);
    assert.deepEqual(row(result, "+ age curve").calls, [5, 3]);
    assert.deepEqual(result.byAge, [
      { label: "under 6 months ago", tally: { calls: 2, hits: 2 } },
      { label: "6 to 18 months ago", tally: { calls: 1, hits: 0 } },
      { label: "over 18 months ago", tally: { calls: 1, hits: 0 } },
    ]);
  });

  it("records the shipped evaluator by margin band and horizon", async () => {
    const result = await run([hit, miss, closeMiss]);
    assert.deepEqual(result.trackRecord, [
      {
        band: "close",
        longHorizon: { calls: 1, hits: 0 },
        anyAge: { calls: 1, hits: 0 },
      },
      {
        band: "lean",
        longHorizon: { calls: 1, hits: 0 },
        anyAge: { calls: 1, hits: 0 },
      },
      {
        band: "strong",
        longHorizon: { calls: 0, hits: 0 },
        anyAge: { calls: 1, hits: 1 },
      },
    ]);
  });

  it("leaves an exact tie out of the track record", async () => {
    const result = await run([fair]);
    assert.ok(result.trackRecord.every((r) => r.anyAge.calls === 0));
  });

  it("leaves the long horizon empty when no trade is 18 months old", async () => {
    const result = await run([hit, futurePick]);
    assert.ok(result.trackRecord.every((r) => r.longHorizon.calls === 0));
    assert.equal(
      result.trackRecord.reduce((total, r) => total + r.anyAge.calls, 0),
      2,
    );
  });

  it("puts a trade exactly 548 days old in the long horizon and the oldest bucket", async () => {
    // nowTime is 2026-11-19T00:00Z; 548 days earlier is 2025-05-20T00:00Z.
    const boundary = traded("2025-05-20", [player("102")], [player("101")]);
    const at = {
      ...boundary,
      trade: { ...boundary.trade, completedAt: "2025-05-20T00:00:00.000Z" },
    };
    const justUnder = {
      ...boundary,
      trade: { ...boundary.trade, completedAt: "2025-05-20T00:00:01.000Z" },
    };
    const strong = (result: BacktestResult) =>
      result.trackRecord.find((r) => r.band === "strong");
    const on = await run([at]);
    assert.deepEqual(strong(on)?.longHorizon, { calls: 1, hits: 1 });
    assert.deepEqual(on.byAge[2]?.tally, { calls: 1, hits: 1 });
    const under = await run([justUnder]);
    assert.deepEqual(strong(under)?.longHorizon, { calls: 0, hits: 0 });
    assert.deepEqual(strong(under)?.anyAge, { calls: 1, hits: 1 });
    assert.deepEqual(under.byAge[1]?.tally, { calls: 1, hits: 1 });
  });

  it("values a used pick as a round-average pick then and the player drafted now", async () => {
    // With its slot unknown the pick looked cheap; it became a star. A miss.
    const result = await run([usedPick]);
    assert.deepEqual(row(result, "Market value alone").calls, [1, 0]);
    assert.deepEqual(result.picks, { total: 1, withTier: 0 });
  });

  it("uses a pick tier only in the pick-tier rows, and only when one is supplied", async () => {
    // In a 3-team league the early third is the first slot, 1.01: as that pick
    // it was worth more than the player, the right call. The 1.12 slot keeps
    // the round average low.
    const result = await run(
      [usedPick],
      () => "early",
      () => 3,
    );
    assert.deepEqual(row(result, "Market value alone").calls, [1, 0]);
    assert.deepEqual(row(result, "+ age curve").calls, [1, 0]);
    assert.deepEqual(row(result, "Evaluator").calls, [1, 1]);
    assert.deepEqual(row(result, "Evaluator").vsMarket, [1, 0]);
    assert.deepEqual(row(result, "+ age curve and pick tiers").calls, [1, 1]);
    assert.deepEqual(result.picks, { total: 1, withTier: 1 });
  });

  it("prices a settled pick at the league's own slots", async () => {
    // In a 12-team league the early third is 1.01 to 1.04; with only 1.01
    // and 1.02 quoted, their mean is just under the player's value: a narrow
    // lean the wrong way, too close to count as a call.
    const result = await run(
      [usedPick],
      () => "early",
      () => 12,
    );
    assert.deepEqual(row(result, "Evaluator").all, [1, 0]);
    assert.deepEqual(row(result, "Evaluator").calls, [0, 0]);
    // Without a league size the source's 12-slot grid is the league.
    const unsized = await run([usedPick], () => "early");
    assert.deepEqual(row(unsized, "Evaluator"), row(result, "Evaluator"));
  });

  it("passes the trade to the tier lookup, so it can refuse to look ahead", async () => {
    const seen: string[] = [];
    await run([usedPick, futurePick], (trade, asset) => {
      seen.push(`${trade.completedAt.slice(0, 10)} ${String(asset.season)}`);
      return undefined;
    });
    assert.deepEqual(
      [...new Set(seen)],
      ["2025-06-01 2026", "2026-10-01 2028"],
    );
  });

  it("values an unused pick as a pick today", async () => {
    const result = await run([futurePick]);
    assert.deepEqual(row(result, "Market value alone").calls, [1, 1]);
  });

  it("momentum uses only the snapshot from four weeks before the trade", async () => {
    // Four weeks before this trade Alpha was 9,700 and falling to 8,000, so
    // momentum counts him as 6,300 and turns a clear win into a near tie.
    const result = await run([momentumTrade]);
    assert.deepEqual(row(result, "Market value alone").calls, [1, 1]);
    assert.deepEqual(row(result, "+ four-week momentum").calls, [0, 0]);
    assert.deepEqual(row(result, "+ four-week momentum").all, [1, 1]);
  });

  it("skips trades it cannot judge fairly, and says why", async () => {
    const result = await run([
      threeTeam,
      traded("2026-01-01", [player("102")], [player("101")], true),
      traded("2024-06-01", [player("102")], [player("101")]),
      traded("2026-02-01", [player("998")], [player("999")]),
      traded("2026-03-01", [player("107")], [player("106")]),
    ]);
    assert.deepEqual(result.skipped, {
      multi_team: 1,
      faab: 1,
      no_values: 1,
      little_value: 1,
      no_outcome: 1,
    });
    assert.equal(result.total, 5);
    assert.equal(result.scored, 0);
  });
});

describe("pairedDifference", () => {
  it("is zero width when the variant never disagrees with market value", () => {
    assert.deepEqual(pairedDifference(0, 0, 300), [0, 0]);
    assert.deepEqual(pairedDifference(0, 0, 0), [0, 0]);
  });

  it("straddles zero for a small, balanced disagreement", () => {
    const [low, high] = pairedDifference(15, 7, 302);
    assert.ok(low < 0 && high > 0);
    assert.equal(((low + high) / 2).toFixed(4), (8 / 302).toFixed(4));
  });

  it("clears zero only for a lopsided disagreement", () => {
    const [low] = pairedDifference(30, 5, 302);
    assert.ok(low > 0);
  });
});

describe("wilson", () => {
  it("gives a 95% interval around a proportion", () => {
    const [low, high] = wilson(50, 100);
    assert.equal(low.toFixed(3), "0.404");
    assert.equal(high.toFixed(3), "0.596");
  });

  it("is the whole range with no observations and stays within 0 to 1", () => {
    assert.deepEqual(wilson(0, 0), [0, 1]);
    const [low, high] = wilson(10, 10);
    assert.ok(low > 0.7 && high <= 1);
  });
});
