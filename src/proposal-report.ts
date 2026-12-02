import type { Asset, Trade } from "./domain/types.ts";
import {
  scoreTrade,
  DIRECTION_LABEL,
  format,
  percent,
  type EvaluationContext,
  type ScoredAsset,
} from "./analysis/evaluator.ts";
import { analyzePriceSensitivity } from "./analysis/sensitivity.ts";
import {
  validateProposal,
  type ProposalInventory,
} from "./analysis/validity.ts";

export function describeAsset(a: Asset, ctx: EvaluationContext): string {
  if (a.kind === "draft_pick")
    return `${String(a.season)} round ${String(a.round)} from roster ${String(a.originalRosterId)}`;
  return (
    ctx.labels?.get(a.playerId) ??
    ctx.values.player(a.playerId)?.name ??
    `player:${a.playerId}`
  );
}

export function assessProposal(
  trade: Trade,
  inventory: ProposalInventory,
  context: EvaluationContext,
  holds: readonly string[] = [],
  rosterVerdict?: string,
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
  const show = (items: readonly ScoredAsset[]) =>
    items.map((a) =>
      a.notes.includes("no value")
        ? `  ${a.label}: unpriced`
        : `  ${a.label.padEnd(38)}${format(a.market).padStart(7)}${format(a.adjusted).padStart(9)}  ${a.notes.join(", ")}`.trimEnd(),
    );
  const lines = [
    `Package: ${validity.status}.`,
    ...reasons.map((s) => "  " + s),
    `${"You give".padEnd(40)}${"market".padStart(7)}${"to you".padStart(9)}`,
    ...show(score.gives),
    "You get",
    ...show(score.gets),
    "",
  ];
  if (supported) {
    lines.push(
      `Verdict: ${DIRECTION_LABEL[score.direction]} (${percent(score.margin)} margin, ${score.confidence} confidence)`,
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
  } else {
    lines.push(
      !actionable
        ? "Verdict withheld. Resolve the offer terms or ownership before making a decision."
        : (rosterVerdict ??
            "Verdict withheld: the market evidence does not establish one direction."),
    );
  }
  lines.push(
    "Assumptions:",
    ...score.assumptions
      .filter((s) => !s.includes("count as 0"))
      .map((s) => "  - " + s),
    "Price sensitivity:",
    ...sensitivity.lines.map((s) => "  - " + s),
  );
  return { validity, score, sensitivity, actionable, supported, lines };
}
