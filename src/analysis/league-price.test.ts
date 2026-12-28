// SYNTHETIC: invented leagues, trades, values and IDs. No real league data.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import type { Asset, DraftPickAsset } from "../domain/types.ts";
import type { HistoricalTrade } from "../sleeper/history.ts";
import { kickerTable, table } from "../testing/fixtures.ts";
import { scoreTrade, type ScoredAsset } from "./evaluator.ts";
import {
  applyLeaguePrice,
  CATEGORIES,
  categoryOf,
  fitFactors,
  loadLeaguePrices,
  priceRows,
  priceSample,
  saveLeaguePrices,
  studyPrices,
  testPrices,
  type Category,
  type LeaguePrices,
  type PriceRow,
  type SideValues,
} from "./league-price.ts";
import { trackRecordScope } from "./track-record.ts";

const meta = {
  producedAt: "2026-12-01T00:00:00.000Z",
  scope: trackRecordScope("100000000000000001"),
  format: "1qb" as const,
};

/** Seeded generator for invented leagues, separate from the study's own. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const normal = (next: () => number) =>
  Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());

type Side = Partial<Record<Category, number>>;
const add = (side: Side, category: Category, value: number) => {
  side[category] = (side[category] ?? 0) + value;
};
const total = (side: SideValues, rb = 1) =>
  CATEGORIES.reduce(
    (sum, c) => sum + (side[c] ?? 0) * (c === "RB" ? rb : 1),
    0,
  );
const at = (index: number) =>
  new Date(Date.UTC(2024, 0, 1) + index * 86_400_000).toISOString();

const SHARE: Readonly<Record<Category, number>> = {
  QB: 0.09,
  RB: 0.2,
  WR: 0.25,
  TE: 0.08,
  R1: 0.16,
  R2: 0.13,
  R3: 0.09,
};
function addPiece(side: Side, next: () => number): void {
  let left = next();
  const category =
    CATEGORIES.find((c) => {
      left -= SHARE[c];
      return left < 0;
    }) ?? "R3";
  const value =
    category === "R1"
      ? 1500 + next() * 3000
      : category === "R2"
        ? 400 + next() * 700
        : category === "R3"
          ? 80 + next() * 220
          : Math.exp(Math.log(200) + next() * Math.log(40));
  add(side, category, value);
}

/**
 * The confirmation run's "accept" league: one to three random pieces a side,
 * a headline category on both sides of most trades, kept with a probability
 * that falls with the gap at the league's own prices.
 */
function acceptLeague(
  seed: number,
  count: number,
  options: { headline: Category | "mixed"; spread: number },
): PriceRow[] {
  const next = random(seed);
  const rows: PriceRow[] = [];
  while (rows.length < count) {
    const a: Side = {};
    const b: Side = {};
    for (const side of [a, b]) {
      const pieces = 1 + Math.floor(next() * 3);
      for (let n = 0; n < pieces; n++) addPiece(side, next);
    }
    if (next() < 0.9) {
      const headline =
        options.headline === "mixed"
          ? (CATEGORIES[Math.floor(next() * 5)] ?? "QB")
          : options.headline;
      add(a, headline, 1000 + next() * 5000);
      add(b, headline, 1000 + next() * 5000);
    }
    const gap = Math.log(total(a) / total(b));
    if (next() > Math.exp(-(gap ** 2) / (2 * options.spread ** 2))) continue;
    rows.push({ at: at(rows.length), a, b });
  }
  return rows;
}

/**
 * The "RB for something else" league: running backs, sometimes with a small
 * piece, for a package without one. The other side is sized so that the trade
 * is even at `rb` times market, give or take 15%.
 */
function rbForOthersLeague(seed: number, count: number, rb: number) {
  const next = random(seed);
  const others = ["WR", "QB", "TE", "R1"] as const;
  return Array.from({ length: count }, (_, index): PriceRow => {
    const a: Side = {};
    const b: Side = {};
    add(a, "RB", 1000 + next() * 5000);
    if (next() < 0.5) add(a, "WR", 200 + next() * 1000);
    add(b, others[Math.floor(next() * 4)] ?? "WR", 1000 + next() * 4000);
    if (next() < 0.5) add(b, "R2", 400 + next() * 700);
    const scale = (total(a, rb) / total(b)) * Math.exp(0.15 * normal(next));
    for (const c of CATEGORIES) if (b[c] !== undefined) b[c] *= scale;
    const row = { at: at(index), a, b };
    // Which side is listed first carries no information.
    return next() < 0.5 ? row : { at: row.at, a: b, b: a };
  });
}

describe("studyPrices", () => {
  it("recovers a running back premium", () => {
    // Several leagues, so the result does not rest on a lucky seed.
    for (let seed = 1; seed <= 8; seed++) {
      const rows = rbForOthersLeague(seed, 300, 1.3);
      assert.equal(testPrices(rows).passed, true, `seed ${String(seed)}`);
      const { RB, WR } = fitFactors(rows);
      const ratio = RB / WR;
      assert.ok(ratio > 1.2 && ratio < 1.4, `ratio ${String(ratio)}`);
    }
    const prices = studyPrices(rbForOthersLeague(1, 300, 1.3), meta);
    assert.equal(prices.passed, true);
    const { RB, WR } = prices.categories;
    const ratio = RB.factor / WR.factor;
    assert.ok(ratio > 1.2 && ratio < 1.4, `ratio ${String(ratio)}`);
    assert.ok(RB.low <= RB.factor && RB.factor <= RB.high);
    assert.ok(RB.low > WR.high);
  });

  it("does not pass when trades follow the market", () => {
    // Loose trades with a shared headline are where the interval alone
    // passed most often. ADR 0005 allows 5%; its larger run found at most 2%.
    let intervalAlone = 0;
    for (const headline of ["RB", "WR", "mixed"] as const) {
      let passes = 0;
      for (let seed = 1; seed <= 40; seed++) {
        const prices = testPrices(
          acceptLeague(seed, 300, { headline, spread: 0.4 }),
        );
        if (prices.passed) passes++;
        if (prices.improvement.low > 0) intervalAlone++;
      }
      assert.ok(passes <= 2, `${headline}: ${String(passes)} of 40 passed`);
    }
    // Shows these leagues do exercise the floor and are not simply easy.
    assert.ok(intervalAlone > 6, `interval alone: ${String(intervalAlone)}`);
  });

  it("needs an improvement of a tenth of the gap, not only a sure one", () => {
    // A real but small premium: certain to be above zero, too small to use.
    const prices = testPrices(rbForOthersLeague(1, 2000, 1.07));
    assert.ok(prices.improvement.low > 0);
    assert.ok(prices.improvement.mean < 0.1 * prices.unfactoredGap);
    assert.equal(prices.passed, false);
  });

  it("cannot pass with fewer than 30 held-out trades", () => {
    // 97 trades hold out 30; 96 hold out 29.
    const rows = rbForOthersLeague(1, 97, 1.6);
    assert.equal(testPrices(rows).passed, true);
    const short = testPrices(rows.slice(0, 96));
    assert.ok(short.improvement.low > 0);
    assert.equal(short.passed, false);
    assert.equal(studyPrices([], meta).passed, false);
  });

  it("keeps a category under 30 trades at 1", () => {
    const rows = rbForOthersLeague(1, 300, 1.3).map((row, index) =>
      index < 29 ? { ...row, a: { ...row.a, R3: 500 } } : row,
    );
    const { R3, RB } = studyPrices(rows, meta).categories;
    assert.deepEqual(R3, { factor: 1, low: 1, high: 1, trades: 29 });
    assert.notEqual(RB.factor, 1);
    const more = rows.map((row, index) =>
      index === 29 ? { ...row, b: { ...row.b, R3: 500 } } : row,
    );
    assert.equal(fitFactors(rows).R3, 1);
    assert.notEqual(fitFactors(more).R3, 1);
  });

  it("scales fitted categories so their value in the sample is unchanged", () => {
    const rows = rbForOthersLeague(2, 300, 1.3);
    const { categories } = studyPrices(rows, meta);
    const sum = (factored: boolean) =>
      rows
        .flatMap(({ a, b }) => [a, b])
        .flatMap((side) =>
          CATEGORIES.filter((c) => categories[c].trades >= 30).map(
            (c) => (side[c] ?? 0) * (factored ? categories[c].factor : 1),
          ),
        )
        .reduce((x, y) => x + y, 0);
    assert.ok(Math.abs(sum(true) / sum(false) - 1) < 1e-9);
  });

  it("gives the same result twice", () => {
    const rows = rbForOthersLeague(3, 100, 1.3);
    // Two trades at the same moment, so the order given must not matter.
    const tied = rows.map((row, i) =>
      i === 70 ? { ...row, at: at(69) } : row,
    );
    const first = studyPrices(tied, meta);
    assert.deepEqual(studyPrices(tied, meta), first);
    assert.deepEqual(studyPrices(tied.toReversed(), meta), first);
  });

  it("never reads the newest trades while fitting the test", () => {
    const rows = rbForOthersLeague(4, 200, 1.3);
    const heldOut = rows.slice(140);
    // With every held-out trade replaced by one probe, its improvement must
    // be the one given by factors fitted to the oldest trades alone.
    const probe: PriceRow = {
      at: "",
      a: { RB: 3000 },
      b: { WR: 2000, R2: 500 },
    };
    const replaced = [
      ...rows.slice(0, 140),
      ...heldOut.map((row) => ({ ...probe, at: row.at })),
    ];
    const factors = fitFactors(rows.slice(0, 140));
    const gap = (f: Record<Category, number>) =>
      Math.abs(Math.log((3000 * f.RB) / (2000 * f.WR + 500 * f.R2)));
    const ones = { QB: 1, RB: 1, WR: 1, TE: 1, R1: 1, R2: 1, R3: 1 };
    const { improvement } = testPrices(replaced);
    assert.ok(Math.abs(improvement.mean - (gap(ones) - gap(factors))) < 1e-9);
  });

  it("never counts held-out trades toward a thin category in the test", () => {
    // R3 is in 29 of the 140 trades fitted and in all 60 held out.
    const training = rbForOthersLeague(4, 200, 1.3)
      .slice(0, 140)
      .map((row, i) => (i < 29 ? { ...row, a: { ...row.a, R3: 900 } } : row));
    const heldOut = Array.from({ length: 60 }, (_, i) => ({
      at: at(140 + i),
      a: { RB: 3000, R3: 1500 },
      b: { WR: 2000, R2: 500 },
    }));
    const factors = fitFactors(training);
    assert.equal(factors.R3, 1);
    const market = Math.abs(Math.log(4500 / 2500));
    const gap = Math.abs(
      Math.log(
        (3000 * factors.RB + 1500) / (2000 * factors.WR + 500 * factors.R2),
      ),
    );
    const { improvement } = testPrices([...training, ...heldOut]);
    assert.ok(Math.abs(improvement.mean - (market - gap)) < 1e-9);
  });
});

const player = (playerId: string): Asset => ({ kind: "player", playerId });
const pick = (season: number, round: number): DraftPickAsset => ({
  kind: "draft_pick",
  season,
  round,
  originalRosterId: 11,
});
/** Roster `from` gives `gives` and gets `gets` from roster `to`. */
function traded(
  completedAt: string,
  gives: readonly Asset[],
  gets: readonly Asset[],
  over: { from?: number; to?: number; hasFaab?: boolean } = {},
): HistoricalTrade {
  const { from = 1, to = 2, hasFaab = false } = over;
  return {
    hasFaab,
    trade: {
      id: completedAt,
      leagueId: "100000000000000001",
      completedAt,
      sides: [
        {
          rosterId: from,
          sends: gives.map((asset) => ({ asset, toRosterId: to })),
        },
        {
          rosterId: to,
          sends: gets.map((asset) => ({ asset, toRosterId: from })),
        },
      ],
    },
  };
}
const values = kickerTable();
const rowsFor = (trades: readonly HistoricalTrade[]) =>
  priceRows({
    trades,
    valuesAt: (time) =>
      Promise.resolve(time < "2025-01-01" ? undefined : values),
    pickTier: () => undefined,
    sameFormat: () => true,
  });

describe("priceRows", () => {
  const swap = traded(
    "2026-01-10T12:00:00.000Z",
    [player("102"), pick(2028, 2)],
    [player("101")],
  );

  it("adds up each side's trade-time value by category", async () => {
    const [row] = await rowsFor([swap]);
    assert.deepEqual(row, {
      at: "2026-01-10T12:00:00.000Z",
      a: { WR: 6000, R2: values.pick(2028, 2)?.value },
      b: { RB: 8000 },
    });
  });

  it("prices a settled pick at its slot", async () => {
    const settled = traded(
      swap.trade.completedAt,
      [pick(2027, 1)],
      [player("102")],
    );
    const [row] = await priceRows({
      trades: [settled],
      valuesAt: () => Promise.resolve(values),
      pickTier: () => "early",
      sameFormat: () => true,
    });
    assert.equal(row?.a.R1, values.settledPick(2027, 1, "early")?.value);
    assert.notEqual(row?.a.R1, values.pick(2027, 1)?.value);
  });

  it("prices a settled pick at the league's own slots, not the source's grid", async () => {
    // The source lists 12 slots. In a league of 4 the early third is one slot.
    const settled = traded(
      swap.trade.completedAt,
      [pick(2026, 1)],
      [player("102")],
    );
    const [row] = await priceRows({
      trades: [settled],
      valuesAt: () => Promise.resolve(values),
      pickTier: () => "early",
      leagueSize: () => 4,
      sameFormat: () => true,
    });
    assert.equal(row?.a.R1, values.pickSlot(2026, 1, 1, 4)?.value);
    assert.notEqual(row?.a.R1, values.settledPick(2026, 1, "early")?.value);
  });

  it("counts a repeated transaction once, before matching reversals", async () => {
    const repeat = structuredClone(swap);
    const undone = traded(
      "2026-01-11T00:00:00.000Z",
      [player("101")],
      [player("102"), pick(2028, 2)],
    );
    assert.equal((await rowsFor([swap, repeat])).length, 1);
    assert.deepEqual(await rowsFor([swap, repeat, undone]), []);
    // A repeated undo must not cancel a later deal for the same assets.
    const again = {
      ...swap,
      trade: {
        ...swap.trade,
        id: "another deal",
        completedAt: "2026-01-11T06:00:00.000Z",
      },
    };
    assert.deepEqual(
      (await rowsFor([swap, undone, structuredClone(undone), again])).map(
        (row) => row.at,
      ),
      [again.trade.completedAt],
    );
    const sample = await priceSample({
      trades: [swap, repeat, undone],
      valuesAt: () => Promise.resolve(values),
      pickTier: () => undefined,
      sameFormat: () => true,
    });
    assert.equal(sample.skipped.duplicate, 1);
    assert.equal(sample.skipped.reversed, 2);
  });

  it("leaves out seasons in another format and counts every exclusion once", async () => {
    const time = "2026-02-01T00:00:00.000Z";
    const other = traded(time, [player("102")], [player("101")]);
    const faab = traded(
      "2026-02-02T00:00:00.000Z",
      [player("102")],
      [player("101")],
      { hasFaab: true },
    );
    const kicker = traded(
      "2026-02-03T00:00:00.000Z",
      [player("201")],
      [player("101")],
    );
    const { rows, skipped } = await priceSample({
      trades: [swap, other, faab, kicker],
      valuesAt: () => Promise.resolve(values),
      pickTier: () => undefined,
      sameFormat: (trade) => trade.completedAt !== time,
    });
    assert.deepEqual(
      rows.map((row) => row.at),
      [swap.trade.completedAt],
    );
    assert.deepEqual(skipped, {
      duplicate: 0,
      other_format: 1,
      reversed: 0,
      multi_team: 0,
      faab: 1,
      no_values: 0,
      unpriced: 1,
      little_value: 0,
    });
  });

  it("relies on scores that keep the order the assets were sent in", () => {
    const { trade } = traded(
      swap.trade.completedAt,
      [player("107"), player("102"), pick(2028, 2)],
      [player("105"), player("101"), pick(2028, 1)],
    );
    const priced = table();
    const score = scoreTrade(trade, {
      values: priced,
      rosterId: 1,
      evaluationTime: trade.completedAt,
    });
    assert.deepEqual(
      score.gives.map(({ market }) => market),
      [1000, 6000, priced.pick(2028, 2)?.value],
    );
    assert.deepEqual(
      score.gets.map(({ market }) => market),
      [2500, 8000, priced.pick(2028, 1)?.value],
    );
  });

  it("leaves out trades it cannot price or compare", async () => {
    const time = swap.trade.completedAt;
    const threeTeam: HistoricalTrade = {
      hasFaab: false,
      trade: {
        ...swap.trade,
        sides: [...swap.trade.sides, { rosterId: 3, sends: [] }],
      },
    };
    const out: Record<string, HistoricalTrade> = {
      "three teams": threeTeam,
      FAAB: traded(time, [player("102")], [player("101")], { hasFaab: true }),
      "no values yet": traded(
        "2024-06-01T00:00:00.000Z",
        [player("102")],
        [player("101")],
      ),
      kicker: traded(time, [player("102"), player("201")], [player("101")]),
      "unlisted player": traded(
        time,
        [player("102")],
        [player("101"), player("999")],
      ),
      "unpriced pick": traded(
        time,
        [player("102"), pick(2020, 1)],
        [player("101")],
      ),
      "one empty side": traded(time, [player("102")], []),
      "under 500": traded(time, [pick(2028, 2)], [pick(2029, 2)]),
    };
    for (const [name, trade] of Object.entries(out)) {
      assert.deepEqual(await rowsFor([trade]), [], name);
    }
  });

  it("drops both halves of a quick reversal", async () => {
    const back = (completedAt: string, over = {}) =>
      traded(
        completedAt,
        [player("101")],
        [player("102"), pick(2028, 2)],
        over,
      );
    const undone = back("2026-01-11T12:00:00.000Z");
    assert.deepEqual(await rowsFor([swap, undone]), []);
    // The same undo listed from the other roster's side.
    const mirrored = traded(
      "2026-01-11T00:00:00.000Z",
      [player("102"), pick(2028, 2)],
      [player("101")],
      { from: 2, to: 1 },
    );
    assert.deepEqual(await rowsFor([mirrored, swap]), []);
    // A repeat of the trade after the undo stands.
    const again = {
      ...swap,
      trade: {
        ...swap.trade,
        id: "another deal",
        completedAt: "2026-01-11T13:00:00.000Z",
      },
    };
    assert.equal((await rowsFor([swap, undone, again])).length, 1);
    // An undo of a FAAB trade is still an undo.
    assert.deepEqual(await rowsFor([{ ...swap, hasFaab: true }, undone]), []);

    // Later, with someone else, not the same assets, or not sent back: kept.
    for (const other of [
      back("2026-01-11T12:00:00.001Z"),
      back("2026-01-11T00:00:00.000Z", { to: 3 }),
      traded("2026-01-11T00:00:00.000Z", [player("101")], [player("102")]),
      {
        ...swap,
        trade: {
          ...swap.trade,
          id: "another deal",
          completedAt: "2026-01-11T00:00:00.000Z",
        },
      },
    ]) {
      assert.equal((await rowsFor([swap, other])).length, 2);
    }
  });
});

describe("categoryOf", () => {
  it("names the position or pick round, and nothing for other assets", () => {
    const cases: [Asset, Category | undefined][] = [
      [player("104"), "QB"],
      [player("101"), "RB"],
      [player("102"), "WR"],
      [player("105"), "TE"],
      [pick(2027, 1), "R1"],
      [pick(2027, 2), "R2"],
      [pick(2027, 3), "R3"],
      [pick(2027, 5), "R3"],
      [player("999"), undefined],
    ];
    for (const [asset, category] of cases) {
      assert.equal(categoryOf(asset, table()), category);
    }
    // A kicker the source names but does not price.
    assert.equal(categoryOf(player("201"), values), undefined);
    const odd = table({ players: [["Alpha Runner", "LB", 25, 900, "9001"]] });
    assert.equal(categoryOf(player("101"), odd), undefined);
  });
});

describe("league price file", () => {
  const root = mkdtempSync(join(tmpdir(), "dynasty-gm-prices-"));
  after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const prices = studyPrices(rbForOthersLeague(1, 100, 1.3), meta);
  const now = new Date("2026-12-10T00:00:00Z");
  const expected = { scope: meta.scope, format: meta.format };
  const write = (name: string, over: Partial<LeaguePrices> | string) => {
    const path = join(root, name);
    writeFileSync(
      path,
      typeof over === "string" ? over : JSON.stringify({ ...prices, ...over }),
    );
    return path;
  };

  it("saves a private file and loads it back", () => {
    const path = join(root, "new", "league-prices.json");
    saveLeaguePrices(path, prices);
    assert.deepEqual(loadLeaguePrices(path, expected, now), {
      status: "ok",
      prices,
    });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(root, "new")), ["league-prices.json"]);
  });

  it("leaves no partial file when the save fails", () => {
    const folder = join(root, "blocked");
    mkdirSync(join(folder, "league-prices.json"), { recursive: true });
    assert.throws(() => {
      saveLeaguePrices(join(folder, "league-prices.json"), prices);
    });
    assert.deepEqual(readdirSync(folder), ["league-prices.json"]);
  });

  it("rejects a file from another league, format or the future", () => {
    const missing = { status: "missing" };
    const path = write("good.json", {});
    const other = trackRecordScope("100000000000000009");
    for (const wanted of [
      { ...expected, scope: other },
      { ...expected, format: "2qb" as const },
    ]) {
      assert.deepEqual(loadLeaguePrices(path, wanted, now), missing);
    }
    assert.deepEqual(
      loadLeaguePrices(path, expected, new Date("2026-11-30T00:00:00Z")),
      missing,
    );
    assert.deepEqual(
      loadLeaguePrices(join(root, "absent.json"), expected, now),
      missing,
    );
    assert.deepEqual(
      loadLeaguePrices(write("text.json", "not json"), expected, now),
      missing,
    );
  });

  it("rejects a file saved without its at-limit list", () => {
    const path = write(
      "old.json",
      JSON.stringify({ ...prices, atLimit: undefined }),
    );
    assert.deepEqual(loadLeaguePrices(path, expected, now), {
      status: "missing",
    });
  });

  it("rejects a pass that its own numbers do not support", () => {
    const { improvement } = prices;
    const missing = { status: "missing" };
    assert.equal(prices.passed, true);
    for (const over of [
      { passed: false },
      { trades: 96 },
      { improvement: { ...improvement, low: -0.01 } },
      { unfactoredGap: improvement.mean * 11 },
    ]) {
      const path = write("bad.json", over);
      assert.deepEqual(loadLeaguePrices(path, expected, now), missing);
    }
  });

  it("marks prices older than 30 days stale", () => {
    const path = write("age.json", {});
    const status = (time: string) =>
      loadLeaguePrices(path, expected, new Date(time)).status;
    assert.equal(status("2026-12-31T00:00:00.000Z"), "ok");
    assert.equal(status("2026-12-31T00:00:00.001Z"), "stale");
  });
});

describe("applyLeaguePrice", () => {
  const values = kickerTable();
  const runner: Asset = { kind: "player", playerId: "101" };
  const catcher: Asset = { kind: "player", playerId: "102" };
  const kicker: Asset = { kind: "player", playerId: "201" };
  const first: Asset = {
    kind: "draft_pick",
    season: 2027,
    round: 1,
    originalRosterId: 2,
  };
  const trade = (give: readonly Asset[], get: readonly Asset[]) => ({
    id: "hand-entered",
    leagueId: "100",
    completedAt: meta.producedAt,
    sides: [
      { rosterId: 2, sends: get.map((asset) => ({ asset, toRosterId: 1 })) },
      { rosterId: 1, sends: give.map((asset) => ({ asset, toRosterId: 2 })) },
    ] as const,
  });
  const priced = (market: number, label = "Invented"): ScoredAsset => ({
    label,
    market,
    adjusted: market,
    notes: [],
  });
  const unvalued = (label: string): ScoredAsset => ({
    ...priced(0, label),
    notes: ["no value"],
  });
  const mine = { rosterId: 1, cuts: [] as string[] };

  /** Invented saved prices; a category not listed is thin, at exactly 1. */
  function saved(
    factors: Partial<Record<Category, number>>,
    over: Partial<LeaguePrices> = {},
    status: "ok" | "stale" = "ok",
  ) {
    const categories = Object.fromEntries(
      CATEGORIES.map((c) => {
        const factor = factors[c];
        return [
          c,
          factor === undefined
            ? { factor: 1, low: 1, high: 1, trades: 4 }
            : { factor, low: factor, high: factor, trades: 80 },
        ];
      }),
    ) as LeaguePrices["categories"];
    const prices: LeaguePrices = {
      version: 1,
      ...meta,
      trades: 200,
      passed: true,
      improvement: { mean: 0.1, low: 0.05, high: 0.15 },
      unfactoredGap: 0.3,
      categories,
      atLimit: [],
      ...over,
    };
    return { status, prices };
  }
  const even = { gives: [priced(1000)], gets: [priced(1000)] };
  const apply = (
    loaded: Parameters<typeof applyLeaguePrice>[3],
    give: readonly Asset[] = [runner],
    get: readonly Asset[] = [first],
    score: Parameters<typeof applyLeaguePrice>[1] = even,
  ) => applyLeaguePrice(trade(give, get), score, values, loaded, mine);

  it("prices each side with the league's factors", () => {
    assert.deepEqual(apply(saved({ RB: 1.2, R1: 0.9, WR: 1.1 })), {
      status: "ok",
      stale: false,
      give: 1200,
      get: 900,
      margin: -0.25,
      basis: [
        { category: "RB", factor: 1.2, low: 1.2, high: 1.2, trades: 80 },
        { category: "R1", factor: 0.9, low: 0.9, high: 0.9, trades: 80 },
      ],
      atLimit: [],
    });
  });

  it("counts a cut on the give side and keeps a thin category in the basis", () => {
    const result = applyLeaguePrice(
      trade([runner], [first]),
      { gives: [priced(1000), priced(500)], gets: [priced(1000)] },
      values,
      saved({ RB: 1.2, R1: 0.9 }),
      { rosterId: 1, cuts: ["102"] },
    );
    assert.ok(result.status === "ok");
    assert.equal(result.give, 1700);
    assert.deepEqual(
      result.basis.map((b) => [b.category, b.factor, b.trades]),
      [
        ["RB", 1.2, 80],
        ["WR", 1, 4],
        ["R1", 0.9, 80],
      ],
    );
  });

  it("lines cuts up with the evaluator's own give list", () => {
    const sent = trade([runner], [first]);
    const rosterCosts = [{ kind: "player" as const, playerId: "102" }];
    const score = scoreTrade(sent, {
      values,
      rosterId: 1,
      evaluationTime: sent.completedAt,
      rosterCosts,
    });
    const result = applyLeaguePrice(
      sent,
      score,
      values,
      saved({ RB: 1.2, WR: 0.5 }),
      { rosterId: 1, cuts: ["102"] },
    );
    // Alpha (RB, 8,000) at 1.2 and the cut Bravo (WR, 6,000) at 0.5.
    assert.equal(result.status === "ok" && result.give, 12_600);
  });

  it("uses the generic price when the test did not pass", () => {
    const result = apply(saved({ RB: 1.2 }, { passed: false }));
    assert.ok(result.status === "generic");
    assert.match(result.reason, /did not show/);
    assert.match(result.reason, /does not mean/);
    assert.match(result.reason, /2026-12-01/);
  });

  it("is unavailable with an unpriced kicker or pick, naming it", () => {
    const result = apply(saved({ RB: 1.2 }), [runner], [kicker, first], {
      gives: [priced(1000)],
      gets: [unvalued("Kilo Kicker (K)"), unvalued("2027 round 1 pick")],
    });
    assert.ok(result.status === "unavailable");
    assert.match(
      result.reason,
      /Kilo Kicker \(K\) \[player:201\], 2027 round 1 pick \[pick:2027:1:2\]/,
    );
  });

  it("is unavailable for a priced asset with no category", () => {
    const stranger: Asset = { kind: "player", playerId: "999" };
    const result = apply(saved({ RB: 1.2 }), [stranger], [catcher], {
      gives: [priced(700, "Invented Stranger")],
      gets: [priced(1000)],
    });
    assert.ok(result.status === "unavailable");
    assert.match(result.reason, /Invented Stranger/);
  });

  it("tells you to run prices when there is no file", () => {
    const result = apply({ status: "missing" });
    assert.ok(result.status === "unavailable");
    assert.match(result.reason, /npm run prices` again/);
  });

  it("marks stale prices", () => {
    const result = apply(saved({ RB: 1.2 }, {}, "stale"));
    assert.equal(result.status === "ok" && result.stale, true);
  });

  it("returns the saved at-limit categories that are in this trade", () => {
    const result = apply(saved({ RB: 1.2 }, { atLimit: ["QB", "RB"] }));
    assert.deepEqual(result.status === "ok" && result.atLimit, ["RB"]);
  });

  it("adds up a category that is on both sides", () => {
    const veteran: Asset = { kind: "player", playerId: "103" };
    const result = applyLeaguePrice(
      trade([runner], [veteran]),
      { gives: [priced(1000)], gets: [priced(400)] },
      table(),
      saved({ RB: 1.5 }),
      mine,
    );
    assert.ok(result.status === "ok");
    assert.deepEqual(
      [result.give, result.get, result.basis.map((b) => b.category)],
      [1500, 600, ["RB"]],
    );
  });

  it("prices a pick at the same slot as the market total, settled or not", () => {
    const sent = trade([runner], [first]);
    const context = { values, rosterId: 1, evaluationTime: sent.completedAt };
    const early = scoreTrade(sent, { ...context, pickTier: () => "early" });
    const open = scoreTrade(sent, context);
    assert.notEqual(early.marketGet, open.marketGet);
    for (const score of [early, open]) {
      const result = apply(saved({ R1: 0.5 }), [runner], [first], score);
      assert.equal(
        result.status === "ok" && result.get,
        Math.round(score.marketGet * 0.5),
      );
    }
  });

  it("names unpriced assets apart, by key", () => {
    const stranger = (playerId: string): Asset => ({
      kind: "player",
      playerId,
    });
    const pickFrom = (originalRosterId: number): Asset => ({
      kind: "draft_pick",
      season: 2025,
      round: 1,
      originalRosterId,
    });
    const give = [stranger("998"), stranger("999")];
    const get = [pickFrom(2), pickFrom(3)];
    const sent = trade(give, get);
    const score = scoreTrade(sent, {
      values,
      rosterId: 1,
      evaluationTime: sent.completedAt,
    });
    const result = apply(saved({}), give, get, score);
    assert.ok(result.status === "unavailable");
    for (const key of [
      "player:998",
      "player:999",
      "pick:2025:1:2",
      "pick:2025:1:3",
    ]) {
      assert.ok(result.reason.includes(key), key);
    }
  });
});

describe("categories at the model's limit", () => {
  /** RB against one other category at a time, the RB side priced `rb`. */
  const rows = (rb: number): PriceRow[] =>
    Array.from({ length: 120 }, (_, n) => ({
      at: at(n),
      a: { RB: 1000 },
      b: { [(["QB", "WR", "TE"] as const)[n % 3] ?? "QB"]: 1000 * rb },
    }));

  it("records only the category with the strong premium", () => {
    // The penalty centres the logs, so one end is reached and not the other.
    assert.deepEqual(studyPrices(rows(2.7), meta).atLimit, ["RB"]);
    assert.deepEqual(studyPrices(rows(1 / 2.7), meta).atLimit, ["RB"]);
  });

  it("records none when every factor is inside the range", () => {
    assert.deepEqual(studyPrices(rows(1.2), meta).atLimit, []);
  });
});
