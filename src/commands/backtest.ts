import {
  MIN_TOTAL_VALUE,
  pairedDifference,
  runBacktest,
  wilson,
  type BandRecord,
  type Tally,
} from "../analysis/backtest.ts";
import { pickAttributionLines } from "../analysis/pick-attribution.ts";
import {
  MIN_TRADES_PER_CELL,
  saveTrackRecord,
  summarize,
} from "../analysis/track-record.ts";
import {
  draftedPlayer,
  leagueSizeAtTradeTime,
  loadLeagueHistory,
  tierAtTradeTime,
  tierRuleCheck,
} from "../sleeper/history.ts";
import type { SleeperPublic } from "../sleeper/public.ts";
import {
  ATTRIBUTION,
  type ValueFormat,
  type ValueTable,
} from "../values/dynastyprocess.ts";
import type { ValueSource } from "../values/source.ts";
/** "hits of calls", then the rate with its 95% interval when there are any calls. */
function rate({ hits, calls }: Tally): string {
  const tally = String(hits).padStart(4) + " of " + String(calls).padEnd(4);
  if (!calls) return tally;
  const [low, high] = wilson(hits, calls);
  const percent = (fraction: number) => String(Math.round(fraction * 100));
  return (
    tally +
    percent(hits / calls).padStart(3) +
    "% (" +
    percent(low) +
    "% to " +
    percent(high) +
    "%)"
  );
}

const BAND_LABEL = {
  close: "under 7%",
  lean: "7% to 20%",
  strong: "20% or more",
} as const;

/** The shipped evaluator's record by margin band. A thin cell prints no rate. */
export function trackRecordTable(bands: readonly BandRecord[]): string[] {
  const cell = (tally: Tally) =>
    tally.calls >= MIN_TRADES_PER_CELL ? rate(tally) : "too few trades";
  return [
    "Track record shown beside verdicts: the evaluator's calls by margin at trade time.",
    `  ${"margin".padEnd(14)}${"18 or more months old".padEnd(31)}any age`,
    ...bands.map(
      ({ band, longHorizon, anyAge }) =>
        `  ${BAND_LABEL[band].padEnd(14)}${cell(longHorizon).padEnd(31)}${cell(anyAge)}`,
    ),
    `Cells with fewer than ${String(MIN_TRADES_PER_CELL)} trades are not reported.`,
  ];
}

/** The table published at or before a time, each snapshot parsed once. */
export function tradeTimeValues(source: ValueSource, valueFormat: ValueFormat) {
  const tables = new Map<string, ValueTable>();
  return async (time: string): Promise<ValueTable | undefined> => {
    const snapshot = await source.asOf(time);
    if (snapshot === undefined) return undefined;
    const table =
      tables.get(snapshot.sha) ?? (await source.table(snapshot, valueFormat));
    tables.set(snapshot.sha, table);
    return table;
  };
}

/** " (EACCES)" for a file error. The message names no path: the folder is private. */
export function errorCode(error: unknown): string {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
    ? ` (${error.code})`
    : "";
}

export async function backtest(
  api: SleeperPublic,
  leagueId: string,
  source: ValueSource,
  valueFormat: ValueFormat,
  values: ValueTable,
  nowTime: string,
  pickHistory: boolean,
  /** Where the track record shown beside verdicts is saved. */
  summaryPath: string,
  out: (line: string) => void,
) {
  const history = await loadLeagueHistory(api, leagueId);
  const valuesAt = tradeTimeValues(source, valueFormat);
  const result = await runBacktest({
    trades: history.trades,
    now: values,
    nowTime,
    draftedPlayer: (pick) => draftedPlayer(history, pick),
    pickTier: (trade, pick) => tierAtTradeTime(history, trade, pick),
    leagueSize: (trade) => leagueSizeAtTradeTime(history, trade),
    valuesAt,
  });
  const points = (fraction: number) =>
    `${fraction >= 0 ? "+" : "-"}${Math.abs(fraction * 100).toFixed(1)}`;
  // Wide enough for the longest row name, so the columns line up.
  const nameWidth =
    Math.max(34, ...result.variants.map(({ name }) => name.length)) + 2;
  const { skipped, picks } = result;
  const rule = tierRuleCheck(history);
  [
    `Backtest: ${String(result.total)} completed trades, ${String(history.seasons[0] ?? "")} to ${String(history.seasons.at(-1) ?? "")} seasons`,
    "Values at trade time: the DynastyProcess snapshot published before each trade.",
    `Outcome: the same assets at the ${values.asOf} snapshot; a used pick counts as the player drafted.`,
    "",
    `Scored: ${String(result.scored)} two-team trades (the same trades for every row)`,
    `Not scored: ${String(skipped.multi_team)} multi-team, ${String(skipped.faab)} with FAAB, ${String(skipped.little_value)} under ${String(MIN_TOTAL_VALUE)} total value, ${String(skipped.no_values)} with no values yet, ${String(skipped.no_outcome)} tied today`,
    `Picks in scored trades: ${String(picks.total)}; tier known at trade time for ${String(picks.withTier)}`,
    `Tier rule check: it names the tier actually drafted in for ${String(rule.matched)} of ${String(rule.checked)} roster slots in completed drafts`,
    "",
    "How often the favored side is the side ahead today, with 95% intervals.",
    `${"".padEnd(nameWidth)}${"calls (margin 7%+)".padEnd(30)}${"all scored trades".padEnd(30)}vs market: gained/lost, difference in points`,
    ...result.variants.map((variant) => {
      const [low, high] = pairedDifference(
        variant.gained,
        variant.lost,
        result.scored,
      );
      return `${variant.name.padEnd(nameWidth)}${rate(variant.calls).padEnd(30)}${rate(variant.all).padEnd(30)}${variant === result.variants[0] ? "baseline" : `${String(variant.gained)}/${String(variant.lost)}, ${points(low)} to ${points(high)}`}`;
    }),
    "",
    "A signal beats market value only if its difference interval is entirely above zero.",
    "",
    "Evaluator calls by time since the trade:",
    ...result.byAge.map(
      ({ label, tally }) => `  ${label.padEnd(34)}${rate(tally)}`,
    ),
    "",
    ...trackRecordTable(result.trackRecord),
  ].forEach(out);
  let saved = "Saved the track record for verdicts to the local data folder.";
  try {
    saveTrackRecord(
      summaryPath,
      summarize(result, {
        leagueId,
        format: valueFormat,
        valuesAsOf: values.asOf,
        producedAt: nowTime,
      }),
    );
  } catch (error) {
    saved = `Could not save the track record to the local data folder${errorCode(error)}. Verdicts will show none until a backtest saves one.`;
  }
  [
    saved,
    "",
    "This compares market values then with market values now. It is not",
    "fantasy points or wins, and recent trades are easy because values persist.",
  ].forEach(out);
  if (pickHistory) {
    out("Draft-right and rookie attribution");
    let hasPicks = false;
    for (const historicalTrade of history.trades) {
      const lines = await pickAttributionLines({
        history,
        historicalTrade,
        valuesAt,
        evaluationAt: nowTime,
        evaluationValues: values,
      });
      if (lines.length) hasPicks = true;
      lines.forEach(out);
    }
    if (!hasPicks) out("No traded draft rights in the available history.");
  }
  out(ATTRIBUTION);
}
