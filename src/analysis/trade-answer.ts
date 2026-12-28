/**
 * One evaluated trade as data, for a reader that is not a person. It carries
 * the same facts as the text report and says when one of them is unavailable.
 */
import type { RuleNote } from "../config.ts";
import type { Asset, Trade } from "../domain/types.ts";
import type { assessProposal } from "../proposal-report.ts";
import { describeAsset } from "../proposal-report.ts";
import type { SleeperLeague, SleeperRoster } from "../sleeper/public.ts";
import type { EvaluationContext } from "./evaluator.ts";
import {
  applyLeaguePrice,
  CATEGORY_LABEL,
  MIN_CATEGORY_TRADES,
  sideAssets,
  type LeaguePriceAnswer,
  type LoadedLeaguePrices,
} from "./league-price.ts";
import type { RecommendationDirection } from "./trade-recommendation.ts";
import {
  assetKey,
  currentPickTier,
  resolveOwnership,
  type ProposalInventory,
  type ProposalValidity,
} from "./validity.ts";
import {
  comparePoints,
  MIN_GAMES,
  type PointsChange,
  type SeasonPoints,
} from "./weekly-points.ts";
import { STALE_SUMMARY_DAYS } from "./track-record.ts";

export interface AnswerAsset {
  readonly key: string;
  readonly label: string;
  readonly side: "give" | "get";
  readonly currentOwnerRosterId: number | null;
  readonly originalRosterId?: number;
}
export interface OfferDetails {
  readonly id: string;
  readonly direction: string;
  readonly partner: string;
  readonly observedAt: string | null;
  readonly retrievedAt: string;
}
export interface TradeAnswer {
  readonly offer: OfferDetails | null;
  readonly ownership: {
    readonly status: ProposalValidity["status"];
    readonly reasons: readonly string[];
    readonly assets: readonly AnswerAsset[];
  };
  readonly market: {
    readonly asOf: string;
    readonly picksAsOf: string | null;
    readonly get: number;
    readonly give: number;
    readonly margin: number;
    readonly direction: RecommendationDirection | "withheld";
  };
  readonly leaguePrice: LeaguePriceAnswer;
  readonly weeklyPoints: PointsChange;
  readonly caveats: readonly string[];
  readonly report: readonly string[];
}
/** What became of a requested journal record. */
export type Recorded =
  | { readonly status: "saved" | "already"; readonly id: string }
  | { readonly status: "failed"; readonly reason: string };
export interface AnswerEnvelope {
  readonly version: 1;
  readonly evaluatedAt: string;
  readonly snapshot: {
    readonly retrievedAt: string;
    readonly total: number;
    readonly possiblyTruncated: boolean;
    readonly warnings: readonly string[];
  } | null;
  readonly answers: readonly TradeAnswer[];
  readonly problems: readonly {
    readonly offerId: string;
    readonly reason: string;
  }[];
  /** What the text report says across offers rather than about one. */
  readonly notes: readonly string[];
  /** Null when no recording was asked for. */
  readonly recorded: Recorded | null;
}

/** Season points as read, or why they could not be. */
export interface WeeklyPoints {
  readonly points: SeasonPoints | undefined;
  readonly issue?: string;
}

/** What is read once per run and only for a structured answer. */
export interface AnswerFacts extends WeeklyPoints {
  readonly prices: LoadedLeaguePrices;
}

type ProposalReport = ReturnType<typeof assessProposal> & {
  readonly cuts: readonly string[];
};

export function buildAnswer({
  trade,
  inventory,
  context,
  report,
  points,
  issue,
  league,
  roster,
  offer,
  holds,
  ruleNotes,
  prices,
}: AnswerFacts & {
  trade: Trade;
  inventory: ProposalInventory;
  context: EvaluationContext;
  report: ProposalReport;
  league: SleeperLeague;
  roster: SleeperRoster | undefined;
  offer: OfferDetails | null;
  holds: readonly string[];
  ruleNotes: readonly RuleNote[];
}): TradeAnswer {
  const { values, rosterId } = context;
  const { validity, score } = report;
  const assets: AnswerAsset[] = [];
  const give: string[] = [];
  const receive: string[] = [];
  for (const side of trade.sides) {
    const mine = side.rosterId === rosterId;
    for (const { asset } of side.sends) {
      if (asset.kind === "player") (mine ? give : receive).push(asset.playerId);
      assets.push(answerAsset(asset, mine, inventory, context));
    }
  }

  const listed = (id: string) => values.player(id) ?? values.unpriced(id);
  const name = (id: string) =>
    listed(id)?.name ?? context.labels?.get(id) ?? id;
  const players = roster?.players;
  const noComparison =
    issue ??
    (validity.status === "impossible"
      ? "Ownership is impossible, so the trade cannot be compared."
      : !players
        ? "Your roster's players could not be read."
        : [...give, ...report.cuts].some((id) => !players.includes(id))
          ? "A player you would send or cut is not on your roster."
          : undefined);
  const compared: PointsChange =
    noComparison === undefined
      ? comparePoints({
          points,
          rosterPositions: league.roster_positions,
          players: players ?? [],
          give,
          receive,
          cuts: report.cuts,
          position: (id) => listed(id)?.position,
        })
      : { status: "unavailable", reason: noComparison, missing: [] };

  const own = { rosterId, cuts: report.cuts };
  const ordered = sideAssets(trade, own);
  const inScoreOrder = [...ordered.give, ...ordered.get];
  const unpriced = [...score.gives, ...score.gets].flatMap((a, index) => {
    const held = inScoreOrder[index];
    return held && a.notes.includes("no value")
      ? [`${a.label} [${assetKey(held.asset)}]`]
      : [];
  });
  const leaguePrice = applyLeaguePrice(trade, score, values, prices, own);
  const openPick = inScoreOrder.some(
    ({ asset }) =>
      asset.kind === "draft_pick" &&
      currentPickTier(asset, inventory) === undefined,
  );
  // The totals count a cut as given up, but `assets` lists only the trade.
  const cuts = report.cuts.map(name);
  const caveats = [
    ...holds,
    ...leaguePriceCaveats(leaguePrice, prices, openPick),
    ...(cuts.length
      ? [
          `Includes cutting ${cuts.join(", ")}: the give total${compared.status === "ok" ? ", margin and weekly points" : " and margin"} count each cut as given up.`,
        ]
      : []),
    // "ok" all the same, though a likely starter can be among them.
    ...(compared.status === "ok" && compared.leftOut.length
      ? [
          `Weekly points do not count ${compared.leftOut.map(name).join(", ")} in either lineup: too few games (under ${String(MIN_GAMES)}) or no known position.`,
        ]
      : []),
    ...(compared.status === "ok" && compared.season < Number(league.season)
      ? [
          `Weekly points are from the ${String(compared.season)} season, not ${league.season}.`,
        ]
      : []),
    ...(report.withheld ? [report.withheld] : []),
    ...(unpriced.length
      ? [
          `No price for ${unpriced.join(", ")}: they count as 0 in get, give and margin.`,
        ]
      : []),
    ...(league.status === "complete"
      ? [
          "This league season is complete. If Sleeper has created next season's league, update leagueId before trusting ownership.",
        ]
      : []),
    ...ruleNotes
      .filter((rule) => rule.season >= Number(league.season))
      .map(
        (rule) => `League rule note for ${String(rule.season)}: ${rule.note}`,
      ),
  ];

  return {
    offer,
    ownership: {
      status: validity.status,
      reasons: validity.reasons,
      assets,
    },
    market: {
      asOf: values.asOf,
      picksAsOf: values.picksAsOf ?? null,
      get: score.marketGet,
      give: score.marketGive,
      margin: score.margin,
      direction: report.supported ? score.direction : "withheld",
    },
    leaguePrice,
    weeklyPoints:
      compared.status === "ok"
        ? { ...compared, leftOut: compared.leftOut.map(name) }
        : { ...compared, missing: compared.missing.map(name) },
    caveats: [...new Set(caveats)],
    report: report.lines,
  };
}

/** What a reader must not take a league price to mean. */
function leaguePriceCaveats(
  answer: LeaguePriceAnswer,
  loaded: LoadedLeaguePrices,
  /** Whether the trade holds a pick whose slot is not settled. */
  openPick: boolean,
): string[] {
  if (answer.status !== "ok" || loaded.status === "missing") return [];
  const limited = answer.atLimit.map((c) => CATEGORY_LABEL[c]);
  const thin = answer.basis
    .filter((b) => b.trades < MIN_CATEGORY_TRADES)
    .map((b) => CATEGORY_LABEL[b.category]);
  return [
    "League price compares accepted trades in this league with this value source. It is not a forecast, and it does not change the verdict.",
    ...(answer.stale
      ? [
          `League price dates from ${loaded.prices.producedAt.slice(0, 10)}, more than ${String(STALE_SUMMARY_DAYS)} days ago. Run \`npm run prices\` to refresh it.`,
        ]
      : []),
    ...(thin.length
      ? [
          `The league price factor for ${thin.join(", ")} is held at market value because there were too few trades. It was not measured.`,
        ]
      : []),
    ...(openPick
      ? [
          "League price uses the same assumed slot as the market total for an unsettled pick, so its margin could change with the slot.",
        ]
      : []),
    ...(limited.length
      ? [
          `The league price factor for ${limited.join(", ")} is at the limit of the range the model allows, so the true value could be further out. Treat the league price as a rough guide.`,
        ]
      : []),
  ];
}

function answerAsset(
  asset: Asset,
  mine: boolean,
  inventory: ProposalInventory,
  context: EvaluationContext,
): AnswerAsset {
  const ownership = resolveOwnership(asset, inventory);
  return {
    key: assetKey(asset),
    label: describeAsset(asset, context),
    side: mine ? "give" : "get",
    currentOwnerRosterId: ownership.owner ?? null,
    ...(asset.kind === "draft_pick" && {
      originalRosterId: asset.originalRosterId,
    }),
  };
}
