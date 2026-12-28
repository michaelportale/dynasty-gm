import type { Asset, Trade } from "./domain/types.ts";
import {
  bandFor,
  scoreTrade,
  DIRECTION_LABEL,
  format,
  percent,
  type EvaluationContext,
  type ScoredAsset,
  type SideShape,
  type TradeScore,
} from "./analysis/evaluator.ts";
import { analyzePriceSensitivity } from "./analysis/sensitivity.ts";
import {
  trackRecordLines,
  type LoadedTrackRecord,
} from "./analysis/track-record.ts";
import {
  validateProposal,
  type ProposalInventory,
} from "./analysis/validity.ts";

/** Covers every cause left over, so it can hide a more exact one. */
export const NO_ONE_DIRECTION =
  "Verdict withheld: the market evidence does not establish one direction.";

export function describeAsset(a: Asset, ctx: EvaluationContext): string {
  if (a.kind === "draft_pick")
    return `${String(a.season)} round ${String(a.round)} from roster ${String(a.originalRosterId)}`;
  return (
    ctx.labels?.get(a.playerId) ??
    ctx.values.player(a.playerId)?.name ??
    ctx.values.unpriced(a.playerId)?.name ??
    `player:${a.playerId}`
  );
}

/** Plain facts about each side of the trade, with no judgement attached. */
export function shapeLines(shape: TradeScore["shape"]): string[] {
  const share = (fraction: number) => `${String(Math.round(fraction * 100))}%`;
  const side = (verb: string, s: SideShape) =>
    s.assets === 0
      ? `  You ${verb} nothing.`
      : `  You ${verb} ${String(s.assets)} asset${s.assets === 1 ? "" : "s"}: picks ${share(s.pickShare)} of value, ${
          s.averageAge === null
            ? "no player ages known"
            : `average player age ${s.averageAge.toFixed(1)}`
        }, largest asset ${share(s.largestShare)} of the side.`;
  return ["Shape:", side("give", shape.give), side("get", shape.get)];
}

/** Age and need effects the verdict leaves out, and the margin they would give. */
export function notCountedLines(score: TradeScore): string[] {
  const { notCounted } = score;
  if (notCounted === undefined) return [];
  return [
    "Not counted (unproven):",
    ...notCounted.notes.map((note) => `  - ${note}`),
    `  - With these counted the margin would be ${percent(notCounted.margin)} (${DIRECTION_LABEL[notCounted.direction]}).${
      notCounted.direction === score.direction
        ? ""
        : " This differs from the verdict."
    }`,
  ];
}

export function assessProposal(
  trade: Trade,
  inventory: ProposalInventory,
  context: EvaluationContext,
  holds: readonly string[] = [],
  rosterVerdict?: string,
  trackRecord: LoadedTrackRecord = { status: "missing" },
) {
  const validity = validateProposal(trade, inventory);
  const score = scoreTrade(trade, context);
  const sensitivity = analyzePriceSensitivity(trade, context);
  const reasons = [...validity.reasons, ...holds];
  const side = score.direction.endsWith("accept")
    ? "accept"
    : score.direction.endsWith("decline")
      ? "decline"
      : "fair";
  const actionable = validity.status === "verified" && !holds.length;
  const supported =
    actionable &&
    !rosterVerdict &&
    sensitivity.status === "stable" &&
    sensitivity.directionalSide === side;
  const kickerOrDefense = [
    ...trade.sides.flatMap((s) => s.sends.map(({ asset }) => asset)),
    ...(context.rosterCosts ?? []),
  ].some(
    (a) =>
      a.kind === "player" && context.values.unpriced(a.playerId) !== undefined,
  );
  const show = (items: readonly ScoredAsset[]) =>
    items.map((a) =>
      a.notes.includes("no value")
        ? `  ${a.label}: unpriced`
        : `  ${a.label.padEnd(38)}${format(a.market).padStart(7)}  ${a.notes.join(", ")}`.trimEnd(),
    );
  // Why there is no verdict, when there is none.
  const withheld = supported
    ? undefined
    : !actionable
      ? "Verdict withheld. Resolve the offer terms or ownership before making a decision."
      : (rosterVerdict ??
        (kickerOrDefense
          ? "Verdict withheld: this trade includes a kicker or team defense, and the value source prices neither."
          : NO_ONE_DIRECTION));
  const lines = [
    `Package: ${validity.status}.`,
    ...reasons.map((s) => "  " + s),
    `${"You give".padEnd(40)}${"market".padStart(7)}`,
    ...show(score.gives),
    "You get",
    ...show(score.gets),
    "",
    ...shapeLines(score.shape),
    "",
  ];
  if (withheld === undefined) {
    // The record was measured on margins priced the way the displayed one
    // is, so its band always counts. Scenario bands are added only when a
    // pick's slot is unsettled: `supported` means those scenarios are stable,
    // and the weakest band they reach is then the one shown.
    const unsettled = sensitivity.groups.length > 0;
    const bands = [
      bandFor(score.margin),
      ...(unsettled ? sensitivity.bands : []),
    ];
    lines.push(
      `Verdict: ${DIRECTION_LABEL[score.direction]} (${percent(score.margin)} at market value)`,
      // The backtest left out trades it scored as exact ties, so no past
      // call compares with a margin of exactly zero.
      ...(score.margin === 0 && !unsettled
        ? [
            "Track record: none. Neither side is ahead on price, and trades scored as exact ties were not counted.",
          ]
        : trackRecordLines(
            trackRecord,
            bands,
            score.marketGet + score.marketGive,
          )),
    );
    if (sensitivity.groups.length)
      lines.push(
        "The displayed margin and strength use the baseline pick prices.",
      );
    lines.push("Why:", ...score.reasons.map((x) => "  - " + x));
    if (!sensitivity.groups.length)
      lines.push(
        "What could change the baseline:",
        ...score.whatCouldChange.map((x) => "  - " + x),
      );
    lines.push(...notCountedLines(score));
    if (score.direction === "strong_accept") {
      const days = Math.max(
        0,
        Math.floor(
          (Date.parse(context.evaluationTime) -
            Date.parse(context.values.asOf)) /
            86_400_000,
        ),
      );
      lines.push(
        `Check the news first: these values are ${String(days)} day${days === 1 ? "" : "s"} old and carry no injury or news input.`,
      );
    }
  } else {
    lines.push(withheld);
  }
  lines.push(
    "Assumptions:",
    ...score.assumptions
      .filter((s) => !s.includes("count as 0"))
      .map((s) => "  - " + s),
    "Price sensitivity:",
    ...sensitivity.lines.map((s) => "  - " + s),
  );
  return {
    validity,
    score,
    sensitivity,
    actionable,
    supported,
    withheld,
    lines,
  };
}
