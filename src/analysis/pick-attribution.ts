import type { DraftPickAsset } from "../domain/types.ts";
import {
  tierAtTradeTime,
  type HistoricalTrade,
  type LeagueHistory,
} from "../sleeper/history.ts";
import {
  pickTierForSlot,
  type ValueTable,
  type PickValue,
} from "../values/dynastyprocess.ts";

interface Input {
  history: LeagueHistory;
  historicalTrade: HistoricalTrade;
  valuesAt: (cutoff: string) => Promise<ValueTable | undefined>;
  evaluationAt: string;
  evaluationValues: ValueTable;
}

interface Mark {
  value: number;
  label: string;
  date: string;
}
function mark(
  date: string | undefined,
  cutoff: string | undefined,
  quote: PickValue | undefined,
  method: string,
): Mark | undefined {
  if (!date || !cutoff || !quote || date > cutoff.slice(0, 10))
    return undefined;
  return {
    value: quote.value,
    label: method + " " + quote.label,
    date,
  };
}
function display(point: Mark | undefined): string {
  return point
    ? `${point.label} = ${String(point.value)} (quote ${point.date})`
    : "unavailable";
}
function movement(from: Mark | undefined, to: Mark | undefined): string {
  if (!from || !to) return "unavailable";
  const diff = to.value - from.value;
  return (diff > 0 ? "+" : "") + String(diff);
}
function acquisition(
  input: Input,
  table: ValueTable | undefined,
  pick: DraftPickAsset,
  size: number | undefined,
) {
  const { trade } = input.historicalTrade;
  const tier = tierAtTradeTime(input.history, trade, pick);
  const scenario =
    tier && table?.pickScenario(pick.season, pick.round, tier, size);
  if (scenario)
    return mark(
      table?.picksAsOf,
      trade.completedAt,
      scenario,
      "finish-based tier",
    );
  const listed = table?.pickClass(pick.season, pick.round);
  if (listed) return mark(table?.picksAsOf, trade.completedAt, listed, "class");
  const mid = table?.pickScenario(pick.season, pick.round, "mid", size);
  return mark(
    table?.picksAsOf,
    trade.completedAt,
    mid,
    "unknown slot, mid-tier estimate",
  );
}
function player(
  table: ValueTable | undefined,
  cutoff: string | undefined,
  id: string,
) {
  const row = table?.player(id);
  return mark(
    table?.asOf,
    cutoff,
    row && { label: id, value: row.value },
    "player",
  );
}
/** One comparison per original right; tables must be published by their cutoffs. */
export async function pickAttributionLines(input: Input): Promise<string[]> {
  const { trade, hasFaab } = input.historicalTrade;
  const transfers = trade.sides.flatMap((side) =>
    side.sends.map((t) => ({ ...t, from: side.rosterId })),
  );
  const picks = transfers.filter((t) => t.asset.kind === "draft_pick");
  if (!picks.length) return [];
  const cache = new Map<string, ValueTable | undefined>();
  const at = async (date: string | undefined) => {
    if (!date || date < trade.completedAt || date > input.evaluationAt)
      return undefined;
    if (!cache.has(date)) cache.set(date, await input.valuesAt(date));
    return cache.get(date);
  };
  const initial = await at(trade.completedAt);
  const lines: string[] = [];
  for (const transfer of picks) {
    const pick = transfer.asset;
    if (pick.kind !== "draft_pick") continue;
    const candidates = (
      input.history.attributionDrafts?.get(pick.season) ?? []
    ).filter((d) => d.rookie !== false);
    const draft = candidates.length === 1 ? candidates[0] : undefined;
    const selection = draft?.selections.get(
      `${String(pick.round)}.${String(pick.originalRosterId)}`,
    );
    const coherent =
      !(draft?.start && draft.end && draft.start > draft.end) &&
      !(
        selection?.at &&
        ((draft?.start !== undefined && selection.at < draft.start) ||
          (draft?.end !== undefined && selection.at > draft.end))
      );
    const selectionCutoff = coherent ? selection?.at : undefined;
    const pre =
      coherent && selection ? (selectionCutoff ?? draft?.start) : undefined;
    const post =
      coherent && selection ? (selectionCutoff ?? draft?.end) : undefined;
    const before = await at(pre);
    const after = await at(post);
    // Use only the contemporaneous league size for a trade-time estimate.
    const sizeAtTrade = input.history.finishes.get(
      (input.history.seasonByLeague.get(trade.leagueId) ?? 0) - 1,
    )?.rosters;
    const start = acquisition(input, initial, pick, sizeAtTrade);
    const slot = selection?.slot;
    const exact =
      slot === undefined || !draft
        ? undefined
        : before?.pickSlot(pick.season, pick.round, slot, draft.leagueSize);
    const tier =
      slot !== undefined && draft
        ? pickTierForSlot(slot, draft.leagueSize)
        : undefined;
    const quote =
      exact ??
      (tier &&
        before?.pickScenario(pick.season, pick.round, tier, draft?.leagueSize));
    const right = mark(
      before?.picksAsOf,
      pre,
      quote,
      exact ? "exact slot" : "tier fallback",
    );
    const baseline = selection && player(after, post, selection.playerId);
    const selectedByEvaluation =
      post && post <= input.evaluationAt && post >= trade.completedAt;
    const later =
      selection && selectedByEvaluation
        ? player(input.evaluationValues, input.evaluationAt, selection.playerId)
        : undefined;
    lines.push(
      `Trade ${trade.id}, ${String(pick.season)} round ${String(pick.round)} origin ${String(pick.originalRosterId)}, roster ${String(transfer.from)} to ${String(transfer.toRosterId)}`,
      `  Acquisition ${trade.completedAt}: ${display(start)}`,
      `  Pre-selection (${selectionCutoff ? "selection time" : "draft start proxy"} ${pre ?? "unavailable"}): ${display(right)}; draft-right movement ${movement(start, right)}`,
      `  Rookie baseline (${selectionCutoff ? "selection time" : "last pick proxy"} ${post ?? "unavailable"}): ${display(baseline)}; evaluation ${input.evaluationAt}: ${display(later)}; rookie movement ${movement(baseline, later)}`,
    );
    if (!draft || !selection)
      lines.push(
        "  Draft association unavailable: missing or ambiguous draft/selection.",
      );
    else if (draft.rookie === undefined)
      lines.push(
        "  Draft association inferred from the season’s sole eligible draft; rookie-only pool unconfirmed.",
      );
    for (const other of transfers) {
      if (other === transfer) continue;
      const { asset } = other;
      const route = `roster ${String(other.from)} to ${String(other.toRosterId)}`;
      if (asset.kind === "draft_pick") {
        lines.push(
          `  Companion ${String(asset.season)} round ${String(asset.round)} origin ${String(asset.originalRosterId)} (${route}): incomplete at this pick’s cutoffs; see its own comparison.`,
        );
        continue;
      }
      lines.push(
        `  Companion ${asset.playerId} (${route}): acquisition ${display(player(initial, trade.completedAt, asset.playerId))}; pre-selection ${display(player(before, pre, asset.playerId))}; rookie baseline ${display(player(after, post, asset.playerId))}; evaluation ${display(player(input.evaluationValues, input.evaluationAt, asset.playerId))}`,
      );
    }
    if (hasFaab) lines.push("  Companion FAAB market comparison unavailable.");
  }
  return lines;
}
