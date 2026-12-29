/**
 * Backtest: score each completed trade with the values published before it,
 * then check which side is ahead at today's values.
 *
 * Every variant is scored on the same trades with the same outcome, so the
 * rows of the ablation table differ only in the signal being tested. One row
 * is the evaluator as shipped: market value, with a pick priced at its slot
 * when that slot was settled at trade time. Its record is also broken down by
 * the size of the margin and by how long ago the trade was.
 *
 * This measures agreement between the market then and the market now. It is
 * not a measure of fantasy points or wins, and because player values persist
 * from week to week, a recent trade is easy to "get right".
 */
import type {
  Asset,
  DraftPickAsset,
  ISODateTime,
  Trade,
} from "../domain/types.ts";
import type { HistoricalTrade } from "../sleeper/history.ts";
import type { PickTier, ValueTable } from "../values/dynastyprocess.ts";
import {
  bandFor,
  scoreTrade,
  type EvaluationContext,
  type MarginBand,
} from "./evaluator.ts";

/** Trades worth less than this in total at trade time are not judged. */
export const MIN_TOTAL_VALUE = 500;
/** How far back the momentum signal looks. */
const MOMENTUM_DAYS = 28;
/** Trades at least this old count toward the long-horizon record (matches the "over 18 months" bucket). */
export const LONG_HORIZON_DAYS = 548;

export interface BacktestInput {
  readonly trades: readonly HistoricalTrade[];
  /** The value table published at or before `time`, if there was one. */
  readonly valuesAt: (time: ISODateTime) => Promise<ValueTable | undefined>;
  readonly now: ValueTable;
  readonly nowTime: ISODateTime;
  /** The player a pick became, when its draft is complete. Outcome only. */
  readonly draftedPlayer: (pick: DraftPickAsset) => string | undefined;
  /** A pick's tier from what was on record when the trade happened. */
  readonly pickTier: (
    trade: Trade,
    pick: DraftPickAsset,
  ) => PickTier | undefined;
  /**
   * Teams in the league when the trade happened, so a pick with a settled
   * tier is priced at that league's slots, as the verdict prices it.
   */
  readonly leagueSize?: (trade: Trade) => number | undefined;
}

export interface Tally {
  calls: number;
  hits: number;
}

export interface BandRecord {
  readonly band: MarginBand;
  /** Trades at least `LONG_HORIZON_DAYS` old. */
  readonly longHorizon: Tally;
  readonly anyAge: Tally;
}

type SkipReason =
  "multi_team" | "faab" | "no_values" | "little_value" | "no_outcome";

type Signals = Pick<
  EvaluationContext,
  "countUnproven" | "pickTier" | "earlierValues" | "packageDiscount"
>;

interface VariantResult {
  readonly name: string;
  /** Trades where this variant leaned one way (margin of 7% or more). */
  readonly calls: Tally;
  /** Every scored trade this variant did not score as an exact tie. */
  readonly all: Tally;
  /** Scored trades this variant got right and market value alone got wrong. */
  readonly gained: number;
  /** Scored trades this variant got wrong and market value alone got right. */
  readonly lost: number;
}

export interface BacktestResult {
  readonly total: number;
  readonly scored: number;
  readonly skipped: Readonly<Record<SkipReason, number>>;
  /** First row is market value alone; the rest each add one signal to it. */
  readonly variants: readonly VariantResult[];
  /** Picks in scored trades, and how many had a tier known at trade time. */
  readonly picks: { readonly total: number; readonly withTier: number };
  /** The evaluator's calls by time elapsed since the trade. */
  readonly byAge: readonly { readonly label: string; readonly tally: Tally }[];
  /** The shipped evaluator's record by |margin| at trade time, in order close, lean, strong. */
  readonly trackRecord: readonly BandRecord[];
}

/** The signals the evaluator ships with. Named so the table can point at it. */
const EVALUATOR = "Evaluator: market value + settled pick tiers";

const AGE_BUCKETS = [
  { label: "under 6 months ago", maxDays: 183 },
  { label: "6 to 18 months ago", maxDays: LONG_HORIZON_DAYS },
  { label: "over 18 months ago", maxDays: Infinity },
] as const;
const BANDS = ["close", "lean", "strong"] as const;

export async function runBacktest(
  input: BacktestInput,
): Promise<BacktestResult> {
  const skipped: Record<SkipReason, number> = {
    multi_team: 0,
    faab: 0,
    no_values: 0,
    little_value: 0,
    no_outcome: 0,
  };
  const names = [
    "Market value alone",
    "+ age curve",
    EVALUATOR,
    "+ four-week momentum",
    "+ package discount",
    "+ age curve and pick tiers",
  ] as const;
  const variants = names.map((name) => ({
    name,
    calls: { calls: 0, hits: 0 },
    all: { calls: 0, hits: 0 },
    gained: 0,
    lost: 0,
  }));
  const byAge = AGE_BUCKETS.map(({ label }) => ({
    label,
    tally: { calls: 0, hits: 0 },
  }));
  const emptyRecord = () => ({
    longHorizon: { calls: 0, hits: 0 },
    anyAge: { calls: 0, hits: 0 },
  });
  const byBand: Record<MarginBand, Omit<BandRecord, "band">> = {
    close: emptyRecord(),
    lean: emptyRecord(),
    strong: emptyRecord(),
  };
  const picks = { total: 0, withTier: 0 };
  let scored = 0;

  const valueNow = (asset: Asset, size: number | undefined): number => {
    if (asset.kind === "player") {
      return input.now.player(asset.playerId)?.value ?? 0;
    }
    const drafted = input.draftedPlayer(asset);
    return drafted === undefined
      ? (input.now.pick(asset.season, asset.round, size)?.value ?? 0)
      : (input.now.player(drafted)?.value ?? 0);
  };

  for (const { trade, hasFaab } of input.trades) {
    const [first, second, ...others] = trade.sides;
    if (others.length > 0) {
      skipped.multi_team++;
      continue;
    }
    if (hasFaab) {
      skipped.faab++;
      continue;
    }
    const values = await input.valuesAt(trade.completedAt);
    if (values === undefined) {
      skipped.no_values++;
      continue;
    }
    const size = input.leagueSize?.(trade);
    const base = {
      values,
      rosterId: first.rosterId,
      evaluationTime: trade.completedAt,
      ...(size !== undefined && { leagueSize: size }),
    };
    // The scored set is fixed by market value alone, so every variant is
    // judged on the same trades.
    const market = scoreTrade(trade, base);
    if (market.marketGet + market.marketGive < MIN_TOTAL_VALUE) {
      skipped.little_value++;
      continue;
    }
    const sum = (transfers: typeof first.sends) =>
      transfers.reduce((total, { asset }) => total + valueNow(asset, size), 0);
    const outcome = sum(second.sends) - sum(first.sends);
    if (outcome === 0) {
      skipped.no_outcome++;
      continue;
    }
    scored++;

    const pickTier = (pick: DraftPickAsset) => input.pickTier(trade, pick);
    for (const { asset } of [...first.sends, ...second.sends]) {
      if (asset.kind !== "draft_pick") continue;
      picks.total++;
      if (pickTier(asset) !== undefined) picks.withTier++;
    }
    const earlierValues = await input.valuesAt(
      new Date(
        Date.parse(trade.completedAt) - MOMENTUM_DAYS * 86_400_000,
      ).toISOString(),
    );
    const signals: readonly Signals[] = [
      {},
      { countUnproven: true },
      { pickTier },
      earlierValues ? { earlierValues } : {},
      { packageDiscount: true },
      { countUnproven: true, pickTier },
    ];
    const days =
      (Date.parse(input.nowTime) - Date.parse(trade.completedAt)) / 86_400_000;
    const bucket = byAge[AGE_BUCKETS.findIndex((b) => days < b.maxDays)];
    const right = (margin: number) =>
      margin !== 0 && margin > 0 === outcome > 0;

    signals.forEach((signal, index) => {
      const variant = variants[index];
      if (variant === undefined) return;
      const score =
        index === 0 ? market : scoreTrade(trade, { ...base, ...signal });
      if (score.margin !== 0) {
        variant.all.calls++;
        if (right(score.margin)) variant.all.hits++;
      }
      if (right(score.margin) && !right(market.margin)) variant.gained++;
      if (!right(score.margin) && right(market.margin)) variant.lost++;
      const shipped = variant.name === EVALUATOR;
      if (shipped && score.margin !== 0) {
        const { anyAge, longHorizon } = byBand[bandFor(score.margin)];
        for (const tally of days >= LONG_HORIZON_DAYS
          ? [anyAge, longHorizon]
          : [anyAge]) {
          tally.calls++;
          if (right(score.margin)) tally.hits++;
        }
      }
      if (score.direction === "fair_preference_dependent") return;
      variant.calls.calls++;
      if (right(score.margin)) variant.calls.hits++;
      if (shipped && bucket) {
        bucket.tally.calls++;
        if (right(score.margin)) bucket.tally.hits++;
      }
    });
  }

  return {
    total: input.trades.length,
    scored,
    skipped,
    variants,
    picks,
    byAge,
    trackRecord: BANDS.map((band) => ({ band, ...byBand[band] })),
  };
}

/** 95% Wilson score interval for a proportion, as fractions. */
export function wilson(hits: number, calls: number): [number, number] {
  if (calls === 0) return [0, 1];
  const z = 1.96;
  const p = hits / calls;
  const center = p + (z * z) / (2 * calls);
  const spread =
    z * Math.sqrt((p * (1 - p)) / calls + (z * z) / (4 * calls * calls));
  const scale = 1 + (z * z) / calls;
  return [(center - spread) / scale, (center + spread) / scale];
}

/**
 * 95% interval for a variant's hit rate minus market value's, on the same
 * `n` trades, from the trades where the two disagree (paired comparison).
 * A signal beats market value only if this interval is entirely above zero.
 */
export function pairedDifference(
  gained: number,
  lost: number,
  n: number,
): [number, number] {
  if (n === 0) return [0, 0];
  const difference = (gained - lost) / n;
  const spread =
    (1.96 * Math.sqrt(gained + lost - (gained - lost) ** 2 / n)) / n;
  return [difference - spread, difference + spread];
}
