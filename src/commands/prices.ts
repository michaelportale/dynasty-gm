import {
  CATEGORIES,
  heldOutTrades,
  MIN_CATEGORY_TRADES,
  MIN_HELD_OUT_TRADES,
  MIN_IMPROVEMENT_SHARE,
  priceRows,
  saveLeaguePrices,
  studyPrices,
  type LeaguePrices,
} from "../analysis/league-price.ts";
import { trackRecordScope } from "../analysis/track-record.ts";
import {
  leagueSizeAtTradeTime,
  loadLeagueHistory,
  tierAtTradeTime,
} from "../sleeper/history.ts";
import type { SleeperPublic } from "../sleeper/public.ts";
import { ATTRIBUTION, type ValueFormat } from "../values/dynastyprocess.ts";
import type { ValueSource } from "../values/source.ts";
import { errorCode, tradeTimeValues } from "./backtest.ts";

const LABEL = {
  QB: "QB",
  RB: "RB",
  WR: "WR",
  TE: "TE",
  R1: "Round 1 pick",
  R2: "Round 2 pick",
  R3: "Round 3+ pick",
} as const;

function report(result: LeaguePrices, heldOut: number): string[] {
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
    `Trades: ${String(result.trades)} in the sample, ${String(heldOut)} held-out trades; at least ${String(MIN_HELD_OUT_TRADES)} are needed.`,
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
      return `  ${LABEL[category].padEnd(16)}${factor.toFixed(2).padEnd(9)}${range.padEnd(19)}${String(trades)}`;
    }),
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
  const rows = await priceRows({
    trades: history.trades,
    valuesAt: tradeTimeValues(source, valueFormat),
    pickTier: (trade, pick) => tierAtTradeTime(history, trade, pick),
    leagueSize: (trade) => leagueSizeAtTradeTime(history, trade),
  });
  const result = studyPrices(rows, {
    producedAt: nowTime,
    scope: trackRecordScope(leagueId),
    format: valueFormat,
  });
  report(result, heldOutTrades(rows.length)).forEach(out);
  let saved = "Saved the league prices to the local data folder.";
  try {
    saveLeaguePrices(pricesPath, result);
  } catch (error) {
    saved = `Could not save the league prices to the local data folder${errorCode(error)}. This result will not be used.`;
  }
  [
    saved,
    "This output is private. Keep the counts and factors out of Git and shared documents.",
    "A price describes trades accepted in this league. It is not a forecast, and it never moves the verdict.",
    ATTRIBUTION,
  ].forEach(out);
}
