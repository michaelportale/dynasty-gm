import {
  CATEGORIES,
  CATEGORY_LABEL,
  heldOutTrades,
  MIN_CATEGORY_TRADES,
  MIN_HELD_OUT_TRADES,
  MIN_IMPROVEMENT_SHARE,
  priceSample,
  saveLeaguePrices,
  studyPrices,
  type LeaguePrices,
  type SkipReason,
} from "../analysis/league-price.ts";
import { MIN_TOTAL_VALUE } from "../analysis/backtest.ts";
import { trackRecordScope } from "../analysis/track-record.ts";
import {
  leagueSizeAtTradeTime,
  loadLeagueHistory,
  tierAtTradeTime,
} from "../sleeper/history.ts";
import type { SleeperPublic } from "../sleeper/public.ts";
import {
  ATTRIBUTION,
  formatForLineup,
  type ValueFormat,
} from "../values/dynastyprocess.ts";
import type { ValueSource } from "../values/source.ts";
import { errorCode, tradeTimeValues } from "./backtest.ts";

function report(
  result: LeaguePrices,
  completed: number,
  skipped: Readonly<Record<SkipReason, number>>,
): string[] {
  const { passed, improvement, unfactoredGap, categories } = result;
  const gap = (value: number) => value.toFixed(3);
  return [
    passed
      ? "League price test: PASS. This league's accepted trades support its own prices."
      : "League price test: FAIL. A league premium was not shown, so market value is used.",
    ...(passed
      ? []
      : [
          "This does not mean the league has no premium. The test misses most real ones.",
        ]),
    `Trades: ${String(result.trades)} in the sample of ${String(completed)} completed, ${String(heldOutTrades(result.trades))} held-out trades; at least ${String(MIN_HELD_OUT_TRADES)} are needed.`,
    `Left out: ${String(skipped.other_format)} from seasons in another lineup format or with no readable lineup, ${String(skipped.duplicate)} repeated, ${String(skipped.reversed)} in quick reversals, ${String(skipped.multi_team)} multi-team, ${String(skipped.faab)} with FAAB, ${String(skipped.no_values)} with no values yet, ${String(skipped.unpriced)} with an unpriced asset, ${String(skipped.little_value)} under ${String(MIN_TOTAL_VALUE)} total value or with a side worth nothing.`,
    `Improvement on held-out trades: ${gap(improvement.mean)} (95% interval ${gap(improvement.low)} to ${gap(improvement.high)}).`,
    `To pass, the interval must be entirely above zero and the improvement at least ${gap(MIN_IMPROVEMENT_SHARE * unfactoredGap)}, a tenth of the gap at market value.`,
    "",
    passed
      ? "Factors, as a multiple of market value:"
      : "Factors (not used), as a multiple of market value:",
    `  ${"".padEnd(16)}${"factor".padEnd(9)}${"95% interval".padEnd(19)}trades`,
    ...CATEGORIES.map((category) => {
      const { factor, low, high, trades } = categories[category];
      const range =
        trades < MIN_CATEGORY_TRADES
          ? `under ${String(MIN_CATEGORY_TRADES)} trades`
          : `${low.toFixed(2)} to ${high.toFixed(2)}`;
      const mark = result.atLimit.includes(category) ? " *" : "";
      return `  ${CATEGORY_LABEL[category].padEnd(16)}${factor.toFixed(2).padEnd(9)}${range.padEnd(19)}${String(trades)}${mark}`;
    }),
    ...(result.atLimit.length
      ? [
          "* At the limit of the range the model allows, so the true value could be further out.",
        ]
      : []),
    "",
  ];
}

export async function prices(
  api: SleeperPublic,
  leagueId: string,
  source: ValueSource,
  valueFormat: ValueFormat,
  nowTime: string,
  /** Where the prices shown beside market value are saved. */
  pricesPath: string,
  out: (line: string) => void,
) {
  const history = await loadLeagueHistory(api, leagueId);
  const { rows, skipped } = await priceSample({
    trades: history.trades,
    valuesAt: tradeTimeValues(source, valueFormat),
    pickTier: (trade, pick) => tierAtTradeTime(history, trade, pick),
    leagueSize: (trade) => leagueSizeAtTradeTime(history, trade),
    sameFormat: (trade) => {
      const lineup = history.lineupByLeague?.get(trade.leagueId);
      // An empty lineup says nothing, so it must not read as a 1QB season.
      return !!lineup?.length && formatForLineup(lineup) === valueFormat;
    },
  });
  const result = studyPrices(rows, {
    producedAt: nowTime,
    scope: trackRecordScope(leagueId),
    format: valueFormat,
  });
  report(result, history.trades.length, skipped).forEach(out);
  let saved = "Saved the league prices to the local data folder.";
  try {
    saveLeaguePrices(pricesPath, result);
  } catch (error) {
    saved = `Could not save the league prices to the local data folder${errorCode(error)}. This result was not saved. Any earlier saved result remains in place and may still be used.`;
  }
  [
    saved,
    "This output is private. Keep the counts and factors out of Git and shared documents.",
    "A price describes trades accepted in this league. It is not a forecast, and it never moves the verdict.",
    ATTRIBUTION,
  ].forEach(out);
}
