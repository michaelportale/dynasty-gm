/**
 * The track record shown beside a verdict.
 *
 * `npm run backtest` saves a small local summary of how the shipped
 * evaluator's past calls turned out, by the size of the margin. When a verdict
 * is shown, the matching band's rate is printed under it with its interval.
 *
 * The rate is agreement with the same price source later. It is not a measure
 * of fantasy points, and every line that carries a rate says so.
 *
 * The summary holds tallies, so it stays in the git-ignored local data folder
 * and is never committed. It names its league only by a hash.
 */
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

import type { ValueFormat } from "../values/dynastyprocess.ts";
import {
  LONG_HORIZON_DAYS,
  MIN_TOTAL_VALUE,
  wilson,
  type BacktestResult,
  type BandRecord,
  type Tally,
} from "./backtest.ts";
import { LEAN_MARGIN, STRONG_MARGIN, type MarginBand } from "./evaluator.ts";

/** A rate is printed only for a cell with at least this many trades. */
export const MIN_TRADES_PER_CELL = 30;
/** A summary older than this is shown with its date and a prompt to rerun. */
export const STALE_SUMMARY_DAYS = 30;

export interface TrackRecordSummary {
  readonly version: 1;
  readonly producedAt: string; // ISO date-time
  /** sha256 hex of `dynasty-gm:track-record:${leagueId}`; the league ID itself is never stored. */
  readonly scope: string;
  readonly format: ValueFormat;
  readonly valuesAsOf: string;
  readonly leanMargin: number;
  readonly strongMargin: number;
  readonly longHorizonDays: number;
  readonly minTotalValue: number;
  readonly bands: readonly BandRecord[];
}
export type LoadedTrackRecord =
  | { readonly status: "missing" }
  | { readonly status: "ok" | "stale"; readonly summary: TrackRecordSummary };

const TallySchema = z
  .object({
    calls: z.number().int().nonnegative(),
    hits: z.number().int().nonnegative(),
  })
  .refine(({ calls, hits }) => hits <= calls);
const band = <B extends MarginBand>(name: B) =>
  z.object({
    band: z.literal(name),
    longHorizon: TallySchema,
    anyAge: TallySchema,
  });
const SummarySchema = z.object({
  version: z.literal(1),
  producedAt: z.iso.datetime(),
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  format: z.enum(["1qb", "2qb"]),
  valuesAsOf: z.iso.date(),
  leanMargin: z.literal(LEAN_MARGIN),
  strongMargin: z.literal(STRONG_MARGIN),
  longHorizonDays: z.literal(LONG_HORIZON_DAYS),
  minTotalValue: z.literal(MIN_TOTAL_VALUE),
  // One row per band, weakest first, as the backtest produces them.
  bands: z.tuple([band("close"), band("lean"), band("strong")]),
});

export function trackRecordScope(leagueId: string): string {
  return createHash("sha256")
    .update(`dynasty-gm:track-record:${leagueId}`)
    .digest("hex");
}

export function summarize(
  result: BacktestResult,
  meta: {
    leagueId: string;
    format: ValueFormat;
    valuesAsOf: string;
    producedAt: string;
  },
): TrackRecordSummary {
  return {
    version: 1,
    producedAt: meta.producedAt,
    scope: trackRecordScope(meta.leagueId),
    format: meta.format,
    valuesAsOf: meta.valuesAsOf,
    leanMargin: LEAN_MARGIN,
    strongMargin: STRONG_MARGIN,
    longHorizonDays: LONG_HORIZON_DAYS,
    minTotalValue: MIN_TOTAL_VALUE,
    bands: result.trackRecord,
  };
}

/** Owner-private directory (0o700) and file (0o600); write to a temp name, then rename. */
export function writePrivateFile(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(temporary, contents, { mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * A summary that would not load is refused here, so a bad one fails the
 * backtest loudly instead of reading as "none yet" under every verdict.
 */
export function saveTrackRecord(
  path: string,
  summary: TrackRecordSummary,
): void {
  SummarySchema.parse(summary);
  writePrivateFile(path, JSON.stringify(summary));
}

/**
 * The saved summary, if it is this league's, in this value format, measured
 * with today's thresholds, and not dated in the future. Anything else is
 * `missing`: a record measured some other way must not sit under a verdict.
 * Never throws.
 */
export function loadTrackRecord(
  path: string,
  expected: { scope: string; format: ValueFormat },
  now: Date,
): LoadedTrackRecord {
  let contents: unknown;
  try {
    contents = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { status: "missing" };
  }
  const parsed = SummarySchema.safeParse(contents);
  if (!parsed.success) return { status: "missing" };
  const summary = parsed.data;
  const age = now.getTime() - Date.parse(summary.producedAt);
  if (
    summary.scope !== expected.scope ||
    summary.format !== expected.format ||
    !(age >= 0)
  ) {
    return { status: "missing" };
  }
  return {
    status: age > STALE_SUMMARY_DAYS * 86_400_000 ? "stale" : "ok",
    summary,
  };
}

const BANDS = ["close", "lean", "strong"] as const;
const OPENING: Readonly<Record<MarginBand, string>> = {
  close: "completed trades in this league this close (under 7%)",
  lean: "completed trades in this league at a 7% to 20% margin",
  strong: "completed trades in this league at a 20% or more margin",
};
const HORIZON = "judged 18 or more months later";

const whole = (fraction: number) => `${String(Math.round(fraction * 100))}%`;
/** A rate with its 95% interval, or nothing when the cell is too thin to report. */
function rate({ calls, hits }: Tally) {
  if (calls < MIN_TRADES_PER_CELL) return undefined;
  const [low, high] = wilson(hits, calls);
  return {
    percent: whole(hits / calls),
    interval: `(${whole(low)} to ${whole(high)})`,
    // As printed: a rate shown as 50% or less flatters nothing.
    aboveHalf: Math.round((hits / calls) * 100) > 50,
    // Also when a bound only prints as 50%, so the printed interval never
    // touches 50% without the warning beside it.
    coinFlip: Math.round(low * 100) <= 50 && 50 <= Math.round(high * 100),
  };
}

/**
 * Lines printed under a shown verdict. `bands` are the bands the offer's
 * price scenarios span; `totalMarketValue` is get + give at market. A rate
 * never appears without its interval, and with no band to look up the lines
 * say so instead of going quiet.
 */
export function trackRecordLines(
  loaded: LoadedTrackRecord,
  bands: readonly MarginBand[],
  totalMarketValue: number,
): string[] {
  if (loaded.status === "missing") {
    return ["Track record: none yet. Run `npm run backtest` to produce one."];
  }
  if (!(totalMarketValue >= MIN_TOTAL_VALUE)) {
    return [
      `Track record: none. Trades worth under ${String(MIN_TOTAL_VALUE)} in total were not scored.`,
    ];
  }
  // The weakest band the scenarios reach: the least flattering record.
  const weakest = BANDS.find((name) => bands.includes(name));
  const record = loaded.summary.bands.find((row) => row.band === weakest);
  if (weakest === undefined || record === undefined) {
    return ["Track record: none. This margin could not be placed in a band."];
  }

  const long = rate(record.longHorizon);
  const any = rate(record.anyAge);
  const opening = `${OPENING[weakest]}, ${HORIZON}`;
  const sentence =
    long === undefined
      ? `${opening}: too few trades to say.`
      : weakest === "close"
        ? `${opening}: the side slightly ahead on price was ahead later ${long.percent} of the time ${long.interval}.`
        : `${opening}, matched the later market ${long.percent} of the time ${long.interval}.`;
  const lines =
    new Set(bands).size > 1
      ? [
          "Track record: unsettled picks put this margin in more than one band; the weaker band's record is shown.",
          `  ${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`,
        ]
      : [`Track record: ${sentence}`];
  // Straight under the rate it is about: after the any-age line it read as a
  // comment on that one, which is the more flattering of the two.
  if (long?.coinFlip) {
    lines.push(
      "  At 18 months or more this is not distinguishable from a coin flip. Read the verdict, however strong, as the price gap today, not as a forecast.",
    );
  }
  lines.push(
    any === undefined
      ? "  Judged at any age: too few trades to say."
      : `  Judged at any age: ${any.percent} ${any.interval}.${
          any.aboveHalf
            ? " Recent trades can lift this figure, because prices barely move in a few months."
            : ""
        }`,
  );
  lines.push(
    "  This is agreement with the same price source later, not fantasy points, and it comes from trades both managers accepted, not from offers.",
  );
  if (loaded.status === "stale") {
    lines.push(
      `  Produced ${loaded.summary.producedAt.slice(0, 10)}; rerun \`npm run backtest\` to refresh.`,
    );
  }
  return lines;
}
