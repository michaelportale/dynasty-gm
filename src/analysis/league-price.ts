/**
 * League price study: does this league pay differently from the market for a
 * position or a pick round?
 *
 * ADR 0005 fixed the rule, and every number in it, before it was run on real
 * trades. Do not tune it to a result. Failing the test means a premium was
 * not shown, never that there is none. A price may be shown beside market
 * value, but nothing here reaches the verdict.
 *
 * The saved file holds trade counts and factors, so it stays in the
 * git-ignored local data folder and is never committed.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";

import type {
  Asset,
  AssetTransfer,
  DraftPickAsset,
  Trade,
} from "../domain/types.ts";
import type { HistoricalTrade } from "../sleeper/history.ts";
import type { ValueFormat, ValueTable } from "../values/dynastyprocess.ts";
import { MIN_TOTAL_VALUE, type BacktestInput } from "./backtest.ts";
import {
  marginOf,
  scoreTrade,
  type ScoredAsset,
  type TradeScore,
} from "./evaluator.ts";
import { STALE_SUMMARY_DAYS, writePrivateFile } from "./track-record.ts";

/** R3 is round 3 or later. */
export const CATEGORIES = ["QB", "RB", "WR", "TE", "R1", "R2", "R3"] as const;
export type Category = (typeof CATEGORIES)[number];
export const CATEGORY_LABEL: Readonly<Record<Category, string>> = {
  QB: "QB",
  RB: "RB",
  WR: "WR",
  TE: "TE",
  R1: "Round 1 pick",
  R2: "Round 2 pick",
  R3: "Round 3+ pick",
};
export type SideValues = Readonly<Partial<Record<Category, number>>>;
export interface PriceRow {
  readonly at: string;
  readonly a: SideValues;
  readonly b: SideValues;
}
export interface CategoryPrice {
  readonly factor: number;
  readonly low: number;
  readonly high: number;
  readonly trades: number;
}
export interface LeaguePrices {
  readonly version: 1;
  readonly producedAt: string;
  readonly scope: string;
  readonly format: ValueFormat;
  readonly trades: number;
  /** False means a premium was not shown, not that there is none. */
  readonly passed: boolean;
  /** Mean cut in the absolute held-out gap; positive means the factors help. */
  readonly improvement: {
    readonly mean: number;
    readonly low: number;
    readonly high: number;
  };
  /** Mean absolute held-out gap without factors, which the floor is a share of. */
  readonly unfactoredGap: number;
  /** For use only when `passed`. */
  readonly categories: Readonly<Record<Category, CategoryPrice>>;
}

/** A category in fewer trades than this keeps a factor of 1. */
export const MIN_CATEGORY_TRADES = 30;
/** Fewer held-out trades than this can never pass. */
export const MIN_HELD_OUT_TRADES = 30;
/**
 * The improvement must be at least this share of the unfactored gap. The
 * interval alone is not enough: factors can shrink a log ratio with no
 * premium behind them (ADR 0005).
 */
export const MIN_IMPROVEMENT_SHARE = 0.1;

const PENALTY = 3;
const GRID_LIMIT = 70; // hundredths: log factors run from -0.7 to 0.7
const TEST_RESAMPLES = 2000;
const FACTOR_REFITS = 200;
const SEED = 20261228;
const REVERSAL_MS = 24 * 60 * 60 * 1000;

/** The price category of an asset, or undefined when it has none. */
export function categoryOf(
  asset: Asset,
  values: ValueTable,
): Category | undefined {
  if (asset.kind === "draft_pick") {
    if (asset.round < 1) return undefined;
    return asset.round === 1 ? "R1" : asset.round === 2 ? "R2" : "R3";
  }
  const position = values.player(asset.playerId)?.position;
  return CATEGORIES.slice(0, 4).find((category) => category === position);
}

const assetKey = (asset: Asset) =>
  asset.kind === "player"
    ? `player:${asset.playerId}`
    : `pick:${String(asset.season)}:${String(asset.round)}:${String(asset.originalRosterId)}`;

/** Both halves of every two-team trade undone within 24 hours. */
function reversedTrades(
  trades: readonly HistoricalTrade[],
): ReadonlySet<HistoricalTrade> {
  const dropped = new Set<HistoricalTrade>();
  /** Trades not yet undone, by what each roster sent. */
  const open = new Map<string, { trade: HistoricalTrade; at: number }[]>();
  const ordered = trades
    .filter(({ trade }) => trade.sides.length === 2)
    .map((trade) => ({ trade, at: Date.parse(trade.trade.completedAt) }))
    .sort((x, y) => x.at - y.at);
  for (const entry of ordered) {
    const [first, second] = entry.trade.trade.sides;
    /** Who sends what, whichever roster is listed first. */
    const key = (fromFirst: typeof first, fromSecond: typeof first) =>
      [
        { rosterId: first.rosterId, sends: fromFirst.sends },
        { rosterId: second.rosterId, sends: fromSecond.sends },
      ]
        .map(({ rosterId, sends }) =>
          JSON.stringify([
            rosterId,
            sends.map(({ asset }) => assetKey(asset)).sort(),
          ]),
        )
        .sort()
        .join();
    const undone = open.get(key(second, first)) ?? [];
    const match = undone.findIndex(({ at }) => entry.at - at <= REVERSAL_MS);
    const earlier = match < 0 ? undefined : undone.splice(match, 1)[0];
    if (earlier) {
      dropped.add(earlier.trade).add(entry.trade);
      continue;
    }
    const own = key(first, second);
    open.set(own, [...(open.get(own) ?? []), entry]);
  }
  return dropped;
}

/** Value by category, and the assets that have no price or category. */
function sideValues(
  sends: readonly Pick<AssetTransfer, "asset">[],
  scored: readonly ScoredAsset[],
  values: ValueTable,
): { side: SideValues; unpriced: string[] } {
  const side: Partial<Record<Category, number>> = {};
  const unpriced: string[] = [];
  for (const [index, { asset }] of sends.entries()) {
    const priced = scored[index];
    const category = categoryOf(asset, values);
    if (!priced || !category || priced.notes.includes("no value"))
      unpriced.push(priced?.label ?? assetKey(asset));
    else side[category] = (side[category] ?? 0) + priced.market;
  }
  return { side, unpriced };
}

/** Why a completed trade is not in the sample; the first that applies. */
export type SkipReason =
  | "duplicate"
  | "other_format"
  | "reversed"
  | "multi_team"
  | "faab"
  | "no_values"
  | "unpriced"
  | "little_value";

export type PriceInput = Pick<
  BacktestInput,
  "trades" | "valuesAt" | "pickTier" | "leagueSize"
> & {
  /** Whether the trade's season used the format its values are read in. */
  readonly sameFormat: (trade: Trade) => boolean;
};

/** League history as study rows, after every sample rule in ADR 0005. */
export async function priceSample(input: PriceInput): Promise<{
  readonly rows: PriceRow[];
  readonly skipped: Readonly<Record<SkipReason, number>>;
}> {
  const skipped: Record<SkipReason, number> = {
    duplicate: 0,
    other_format: 0,
    reversed: 0,
    multi_team: 0,
    faab: 0,
    no_values: 0,
    unpriced: 0,
    little_value: 0,
  };
  // Before reversals: an undo cancels one record, so a repeat would survive it.
  const byId = new Map<string, HistoricalTrade>();
  for (const historical of input.trades) {
    if (byId.has(historical.trade.id)) skipped.duplicate++;
    else byId.set(historical.trade.id, historical);
  }
  const trades = [...byId.values()];
  const reversed = reversedTrades(trades);

  const rowOrReason = async (
    historical: HistoricalTrade,
  ): Promise<PriceRow | SkipReason> => {
    const { trade, hasFaab } = historical;
    const [first, second, ...others] = trade.sides;
    if (!input.sameFormat(trade)) return "other_format";
    if (reversed.has(historical)) return "reversed";
    if (others.length > 0) return "multi_team";
    if (hasFaab) return "faab";
    const values = await input.valuesAt(trade.completedAt);
    if (values === undefined) return "no_values";
    const size = input.leagueSize?.(trade);
    const score = scoreTrade(trade, {
      values,
      rosterId: first.rosterId,
      evaluationTime: trade.completedAt,
      pickTier: (pick: DraftPickAsset) => input.pickTier(trade, pick),
      ...(size !== undefined && { leagueSize: size }),
    });
    // `gives` and `gets` follow the order of `sends`; a test pins that.
    const a = sideValues(first.sends, score.gives, values);
    const b = sideValues(second.sends, score.gets, values);
    if (a.unpriced.length || b.unpriced.length) return "unpriced";
    if (
      score.marketGive <= 0 ||
      score.marketGet <= 0 ||
      score.marketGive + score.marketGet < MIN_TOTAL_VALUE
    )
      return "little_value";
    return { at: trade.completedAt, a: a.side, b: b.side };
  };

  const rows: PriceRow[] = [];
  for (const historical of trades) {
    const result = await rowOrReason(historical);
    if (typeof result === "string") skipped[result]++;
    else rows.push(result);
  }
  return { rows, skipped };
}

export async function priceRows(input: PriceInput): Promise<PriceRow[]> {
  return (await priceSample(input)).rows;
}

type Factors = Record<Category, number>;
/** Log factors in whole hundredths, so the search never drifts off its grid. */
type Steps = Record<Category, number>;

const each = <T>(value: (category: Category) => T) =>
  Object.fromEntries(CATEGORIES.map((c) => [c, value(c)])) as Record<
    Category,
    T
  >;
const toFactors = (steps: Steps): Factors =>
  each((c) => Math.exp(steps[c] / 100));
const total = (side: SideValues, factors: Factors) =>
  CATEGORIES.reduce((sum, c) => sum + (side[c] ?? 0) * factors[c], 0);
const absoluteGap = ({ a, b }: PriceRow, factors: Factors) =>
  Math.abs(Math.log(total(a, factors) / total(b, factors)));
const mean = (numbers: readonly number[]) =>
  numbers.length === 0
    ? 0
    : numbers.reduce((sum, n) => sum + n, 0) / numbers.length;

const includes = ({ a, b }: PriceRow, category: Category) =>
  (a[category] ?? 0) > 0 || (b[category] ?? 0) > 0;
const tradesWith = (rows: readonly PriceRow[], category: Category) =>
  rows.filter((row) => includes(row, category)).length;
const fittedCategories = (rows: readonly PriceRow[]) =>
  CATEGORIES.filter((c) => tradesWith(rows, c) >= MIN_CATEGORY_TRADES);

/** Coordinate descent over the grid until a full pass changes nothing. */
function descend(
  rows: readonly PriceRow[],
  fitted: readonly Category[],
  start: Steps,
): Steps {
  const steps = { ...start };
  for (let changed = true; changed;) {
    changed = false;
    for (const category of fitted) {
      const factors = toFactors(steps);
      // Only these gaps move with this category; the rest of each side is fixed.
      const moving = rows
        .filter((row) => includes(row, category))
        .map(({ a, b }) => ({
          restA: total({ ...a, [category]: 0 }, factors),
          ownA: a[category] ?? 0,
          restB: total({ ...b, [category]: 0 }, factors),
          ownB: b[category] ?? 0,
        }));
      const cost = (step: number) => {
        const factor = Math.exp(step / 100);
        let sum = PENALTY * (step / 100) ** 2;
        for (const { restA, ownA, restB, ownB } of moving) {
          sum +=
            Math.log((restA + ownA * factor) / (restB + ownB * factor)) ** 2;
        }
        return sum;
      };
      let best = steps[category];
      let lowest = cost(best);
      for (let step = -GRID_LIMIT; step <= GRID_LIMIT; step++) {
        const candidate = cost(step);
        // The margin stops rounding noise from trading equal steps forever.
        if (candidate < lowest - 1e-12) {
          lowest = candidate;
          best = step;
        }
      }
      if (best !== steps[category]) {
        steps[category] = best;
        changed = true;
      }
    }
  }
  return steps;
}

/** Unscaled factors fitted to these rows alone. */
export function fitFactors(rows: readonly PriceRow[]): Factors {
  return toFactors(
    descend(
      rows,
      fittedCategories(rows),
      each(() => 0),
    ),
  );
}

/** Small seeded generator (mulberry32), so a rerun resamples the same trades. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const resample = <T>(items: readonly T[], next: () => number): T[] =>
  items.map(() => items[Math.floor(next() * items.length)] as T);

/** The middle 95% of resampled results. */
function interval(results: readonly number[]): { low: number; high: number } {
  const sorted = results.toSorted((x, y) => x - y);
  const cut = Math.max(0, Math.ceil(sorted.length * 0.025) - 1);
  return {
    low: sorted[cut] ?? 0,
    high: sorted[sorted.length - 1 - cut] ?? 0,
  };
}

/** The oldest 70% fit, rounded down; the rest are held out. */
const splitAt = (trades: number) => Math.floor((trades * 7) / 10);
export const heldOutTrades = (trades: number) => trades - splitAt(trades);

function passes(
  result: Pick<LeaguePrices, "trades" | "improvement" | "unfactoredGap">,
): boolean {
  const { trades, improvement, unfactoredGap } = result;
  return (
    heldOutTrades(trades) >= MIN_HELD_OUT_TRADES &&
    improvement.low > 0 &&
    improvement.mean >= MIN_IMPROVEMENT_SHARE * unfactoredGap
  );
}

/** Oldest first. Ties break on contents, so the order given changes nothing. */
function inOrder(rows: readonly PriceRow[]): PriceRow[] {
  const contents = ({ a, b }: PriceRow) =>
    JSON.stringify([a, b].map((side) => CATEGORIES.map((c) => side[c] ?? 0)));
  return rows.toSorted((x, y) => {
    const apart = Date.parse(x.at) - Date.parse(y.at);
    if (apart !== 0) return apart;
    const [left, right] = [contents(x), contents(y)];
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/** The pass or fail part of the study: fit on the oldest 70%, test on the rest. */
export function testPrices(
  rows: readonly PriceRow[],
): Pick<LeaguePrices, "trades" | "passed" | "improvement" | "unfactoredGap"> {
  const ordered = inOrder(rows);
  const split = splitAt(ordered.length);
  const heldOut = ordered.slice(split);
  const factors = fitFactors(ordered.slice(0, split));
  const market = each(() => 1);
  const improvements = heldOut.map(
    (row) => absoluteGap(row, market) - absoluteGap(row, factors),
  );
  const next = seeded(SEED);
  const result = {
    trades: ordered.length,
    improvement: {
      mean: mean(improvements),
      ...interval(
        Array.from({ length: TEST_RESAMPLES }, () =>
          mean(resample(improvements, next)),
        ),
      ),
    },
    unfactoredGap: mean(heldOut.map((row) => absoluteGap(row, market))),
  };
  return { ...result, passed: passes(result) };
}

export function studyPrices(
  rows: readonly PriceRow[],
  meta: Pick<LeaguePrices, "producedAt" | "scope" | "format">,
): LeaguePrices {
  const ordered = inOrder(rows);
  const fitted = fittedCategories(ordered);
  const sample = each((c) =>
    ordered.reduce((sum, { a, b }) => sum + (a[c] ?? 0) + (b[c] ?? 0), 0),
  );
  const fittedValue = fitted.reduce((sum, c) => sum + sample[c], 0);
  /** Scaled together, so the fitted categories keep their combined value. */
  const scaled = (steps: Steps): Factors => {
    const factors = toFactors(steps);
    const value = fitted.reduce((sum, c) => sum + sample[c] * factors[c], 0);
    return each((c) =>
      fitted.includes(c) ? (factors[c] * fittedValue) / value : 1,
    );
  };
  const full = descend(
    ordered,
    fitted,
    each(() => 0),
  );
  const factors = scaled(full);
  const next = seeded(SEED);
  const refits = Array.from({ length: FACTOR_REFITS }, () =>
    scaled(descend(resample(ordered, next), fitted, full)),
  );
  return {
    version: 1,
    producedAt: meta.producedAt,
    scope: meta.scope,
    format: meta.format,
    ...testPrices(ordered),
    categories: each((c) => ({
      factor: factors[c],
      ...interval(refits.map((refit) => refit[c])),
      trades: tradesWith(ordered, c),
    })),
  };
}

const PriceSchema = z
  .object({
    factor: z.number().positive(),
    low: z.number().positive(),
    high: z.number().positive(),
    trades: z.number().int().nonnegative(),
  })
  .refine(({ low, high }) => low <= high);
const PricesSchema = z
  .object({
    version: z.literal(1),
    producedAt: z.iso.datetime(),
    scope: z.string().regex(/^[a-f0-9]{64}$/),
    format: z.enum(["1qb", "2qb"]),
    trades: z.number().int().nonnegative(),
    passed: z.boolean(),
    improvement: z
      .object({ mean: z.number(), low: z.number(), high: z.number() })
      .refine(({ low, high }) => low <= high),
    unfactoredGap: z.number().nonnegative(),
    categories: z.object(each(() => PriceSchema)),
  })
  // A pass must follow from the numbers beside it under today's rule.
  .refine((prices) => prices.passed === passes(prices));

/** A file that would not load is refused here, so a bad one fails loudly. */
export function saveLeaguePrices(path: string, prices: LeaguePrices): void {
  PricesSchema.parse(prices);
  writePrivateFile(path, JSON.stringify(prices));
}

/**
 * The saved study, if it is this league's, in this value format, consistent
 * with the rule and not dated in the future. Check `passed` before using a
 * factor. Never throws.
 */
export function loadLeaguePrices(
  path: string,
  expected: { scope: string; format: ValueFormat },
  now: Date,
): { status: "missing" } | { status: "ok" | "stale"; prices: LeaguePrices } {
  let contents: unknown;
  try {
    contents = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { status: "missing" };
  }
  const parsed = PricesSchema.safeParse(contents);
  if (!parsed.success) return { status: "missing" };
  const prices = parsed.data;
  const age = now.getTime() - Date.parse(prices.producedAt);
  if (
    prices.scope !== expected.scope ||
    prices.format !== expected.format ||
    !(age >= 0)
  )
    return { status: "missing" };
  return {
    status: age > STALE_SUMMARY_DAYS * 86_400_000 ? "stale" : "ok",
    prices,
  };
}

export type LoadedLeaguePrices = ReturnType<typeof loadLeaguePrices>;

/** One trade at this league's prices, or why there is no such price. */
export type LeaguePriceAnswer =
  | {
      readonly status: "ok";
      readonly stale: boolean;
      readonly get: number;
      readonly give: number;
      readonly margin: number;
      readonly basis: readonly ({ category: Category } & CategoryPrice)[];
      /** Categories here whose factor is where the model stops, not measured. */
      readonly atLimit: readonly Category[];
    }
  | { readonly status: "generic"; readonly reason: string }
  | { readonly status: "unavailable"; readonly reason: string };

/** Scaled factors lose their position on the grid, so only the spread tells. */
function atLimit(
  prices: LeaguePrices,
  present: readonly Category[],
): Category[] {
  const fitted = CATEGORIES.filter(
    (c) => prices.categories[c].trades >= MIN_CATEGORY_TRADES,
  );
  const log = (c: Category) => Math.log(prices.categories[c].factor);
  const highest = Math.max(...fitted.map(log));
  const lowest = Math.min(...fitted.map(log));
  const rounding = 1e-9;
  if (!(highest - lowest >= (2 * GRID_LIMIT) / 100 - rounding)) return [];
  return present.filter(
    (c) =>
      fitted.includes(c) &&
      (log(c) >= highest - rounding || log(c) <= lowest + rounding),
  );
}

export function applyLeaguePrice(
  trade: Trade,
  score: Pick<TradeScore, "gives" | "gets">,
  values: ValueTable,
  loaded: LoadedLeaguePrices,
  /** Whose side is "give", and the player IDs cut to fit the trade. */
  mine: {
    readonly rosterId: Trade["sides"][number]["rosterId"];
    readonly cuts: readonly string[];
  },
): LeaguePriceAnswer {
  if (loaded.status === "missing") {
    return {
      status: "unavailable",
      reason:
        "No usable league price is saved: there is none yet, or the file was rejected or could not be read. Run `npm run prices`.",
    };
  }
  const { prices } = loaded;
  if (!prices.passed) {
    return {
      status: "generic",
      reason: `The league price test of ${prices.producedAt.slice(0, 10)} did not show that this league pays differently from the market, so only market value applies. It does not mean the league pays the same.`,
    };
  }
  // The same order as `score.gives` and `score.gets`, cuts last.
  const sent = [
    ...trade.sides
      .filter((side) => side.rosterId === mine.rosterId)
      .flatMap((side) => side.sends),
    ...mine.cuts.map((playerId) => ({
      asset: { kind: "player" as const, playerId },
    })),
  ];
  const received = trade.sides
    .flatMap((side) => side.sends)
    .filter((transfer) => transfer.toRosterId === mine.rosterId);
  const give = sideValues(sent, score.gives, values);
  const get = sideValues(received, score.gets, values);
  const unpriced = [...give.unpriced, ...get.unpriced];
  if (unpriced.length) {
    return {
      status: "unavailable",
      reason: `No league price for this trade: no market value or price category for ${unpriced.join(", ")}.`,
    };
  }
  const factors = each((c) => prices.categories[c].factor);
  const priced = {
    give: Math.round(total(give.side, factors)),
    get: Math.round(total(get.side, factors)),
  };
  const present = CATEGORIES.filter(
    (c) => give.side[c] !== undefined || get.side[c] !== undefined,
  );
  return {
    status: "ok",
    stale: loaded.status === "stale",
    ...priced,
    margin: marginOf(priced.get, priced.give),
    basis: present.map((category) => ({
      category,
      ...prices.categories[category],
    })),
    atLimit: atLimit(prices, present),
  };
}
