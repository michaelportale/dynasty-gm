import type { SleeperLeague, SleeperRoster } from "../sleeper/public.ts";
import type { ValueTable } from "../values/dynastyprocess.ts";

interface LineupInput {
  roster: SleeperRoster | undefined;
  rosterPositions: readonly string[] | undefined;
  settings?: SleeperLeague["settings"];
  give: readonly string[];
  receive: readonly string[];
  cuts?: readonly string[];
  values: Pick<ValueTable, "player" | "unpriced">;
}

export const SLOT_ELIGIBILITY: Readonly<Record<string, readonly string[]>> = {
  QB: ["QB"],
  RB: ["RB"],
  WR: ["WR"],
  TE: ["TE"],
  K: ["K"],
  DEF: ["DEF", "DST", "D/ST"],
  FLEX: ["RB", "WR", "TE"],
  SUPER_FLEX: ["QB", "RB", "WR", "TE"],
  REC_FLEX: ["WR", "TE"],
  WRRB_FLEX: ["WR", "RB"],
};
const knownPositions = new Set(Object.values(SLOT_ELIGIBILITY).flat());
interface Slot {
  label: string;
  eligible: readonly string[];
}

function assign(
  slots: readonly Slot[],
  players: readonly string[],
  position: (id: string) => string,
) {
  const used = new Map<string, number>();
  function fill(index: number, seen: Set<string>): boolean {
    const slot = slots[index];
    if (!slot) return false;
    for (const id of players) {
      if (seen.has(id) || !slot.eligible.includes(position(id))) continue;
      seen.add(id);
      const prior = used.get(id);
      if (prior === undefined || fill(prior, seen)) {
        used.set(id, index);
        return true;
      }
    }
    return false;
  }
  // Give mandatory positions priority when several maximum matchings exist.
  const order = slots
    .map((slot, index) => ({ index, size: slot.eligible.length }))
    .sort((a, b) => a.size - b.size);
  for (const { index } of order) fill(index, new Set());
  return new Map([...used].map(([id, index]) => [index, id]));
}

export function compareLineups({
  roster,
  rosterPositions,
  settings,
  give,
  receive,
  cuts = [],
  values,
}: LineupInput) {
  const lines: string[] = [];
  const issues = new Set<string>();
  const listed = (id: string) => values.player(id) ?? values.unpriced(id);
  const name = (id: string) => listed(id)?.name ?? id;
  const owned = new Set(roster?.players);
  const inactive = new Set([
    ...(roster?.reserve ?? []),
    ...(roster?.taxi ?? []),
  ]);
  const unknownSquads = [
    ...(roster?.reserve === undefined && settings?.reserve_slots !== 0
      ? ["reserve"]
      : []),
    ...(roster?.taxi === undefined && settings?.taxi_slots !== 0
      ? ["taxi"]
      : []),
  ];
  if (!roster?.players) issues.add("Roster player inventory unavailable.");
  else if (
    [...inactive].some((id) => !owned.has(id)) ||
    roster.reserve?.some((id) => roster.taxi?.includes(id)) ||
    give.some((id) => !owned.has(id)) ||
    receive.some((id) => owned.has(id))
  )
    issues.add(
      "Player transfers or reserve/taxi membership conflict with roster inventory.",
    );
  if (unknownSquads.length)
    issues.add(
      "Active status unknown: missing " +
        unknownSquads.join(" and ") +
        " membership.",
    );
  const invalid = cuts.find(
    (id, index) =>
      cuts.indexOf(id) !== index ||
      give.includes(id) ||
      receive.includes(id) ||
      inactive.has(id) ||
      (roster?.players && !owned.has(id)),
  );
  let cutIssue: string | undefined;
  if (invalid !== undefined)
    cutIssue =
      "Invalid hypothetical cut: " +
      name(invalid) +
      " must be a distinct owned active player retained after transfers.";
  else if (cuts.length && issues.size)
    cutIssue =
      "Unverified hypothetical cut: retained active ownership could not be established for " +
      cuts.map(name).join(", ") +
      ".";
  if (cutIssue) issues.add(cutIssue);
  if (!rosterPositions?.length)
    issues.add("League slot configuration unavailable.");
  let overLimit: number | undefined;
  /** How far the trade moves the roster past the limit from where it is now. */
  let addedOver: number | undefined;
  if (issues.size || !rosterPositions)
    return { lines, blockers: [...issues], cutIssue, overLimit, addedOver };
  const hold = [...owned].filter((id) => !inactive.has(id));
  const offer = new Set([
    ...hold.filter((id) => !give.includes(id) && !cuts.includes(id)),
    ...receive,
  ]);
  const slots: Slot[] = [];
  const counts = new Map<string, number>();
  const activeSlots = rosterPositions.filter(
    (s) => !["IR", "RES", "TAXI"].includes(s),
  );
  for (const type of activeSlots.filter((s) => s !== "BN")) {
    const index = (counts.get(type) ?? 0) + 1;
    counts.set(type, index);
    const supported = Object.hasOwn(SLOT_ELIGIBILITY, type);
    if (!supported)
      issues.add(
        "Unsupported starting slot " + type + "; its coverage is unknown.",
      );
    slots.push({
      label: `${type} #${String(index)}`,
      eligible: supported ? (SLOT_ELIGIBILITY[type] ?? []) : [],
    });
  }
  lines.push(
    "Eligibility uses listed positions only. These assignments illustrate coverage; Sleeper dual designations and game-day availability are unverified. Incoming players count as active.",
  );
  if (cuts.length)
    lines.push("Hypothetical active cuts: " + cuts.map(name).join(", ") + ".");
  const position = (id: string) =>
    (listed(id)?.position ?? "").trim().toUpperCase();
  const snapshots = [
    { label: "Hold", players: [...new Set(hold)] },
    { label: "Offer", players: [...offer] },
  ];
  let holdMatch = new Map<number, string>();
  for (const { label, players } of snapshots) {
    const missing = players.filter((id) => !knownPositions.has(position(id)));
    if (missing.length)
      issues.add(
        label +
          " eligibility missing or unsupported for " +
          missing.map(name).join(", ") +
          ".",
      );
    const over = players.length - activeSlots.length;
    if (label === "Offer") {
      overLimit = Math.max(0, over);
      addedOver = overLimit - Math.max(0, hold.length - activeSlots.length);
    }
    if (over > 0)
      lines.push(
        `${label} is ${String(over)} over the active limit. Sleeper permits trades and scoring but locks starting-lineup edits and free-agent adds. To restore capacity, trade or drop active players, or move eligible players into open IR or taxi slots.`,
      );
    lines.push(
      `${label} active: ${String(players.length)}/${String(activeSlots.length)}${over > 0 ? ` (${String(over)} over)` : ""}.`,
    );
    const match = assign(slots, players, position);
    if (label === "Hold") holdMatch = match;
    else {
      const lost = slots.filter((_, i) => holdMatch.has(i) && !match.has(i));
      if (lost.length)
        lines.push(
          (missing.length
            ? "Cannot verify offer coverage at "
            : "Offer loses modeled hold coverage at ") +
            lost.map((slot) => slot.label).join(", ") +
            ".",
        );
    }
    function show(slot: Slot, id: string | undefined) {
      const status =
        id !== undefined
          ? name(id)
          : !slot.eligible.length || missing.length
            ? "unverified"
            : "unfilled";
      return slot.label + " = " + status;
    }
    lines.push(
      label +
        " coverage: " +
        slots.map((slot, i) => show(slot, match.get(i))).join(", ") +
        ".",
    );
    for (const id of match.values()) {
      const absent = assign(
        slots,
        players.filter((other) => other !== id),
        position,
      );
      const changes = slots.flatMap((slot, i) =>
        match.get(i) !== absent.get(i) ? [show(slot, absent.get(i))] : [],
      );
      const gaps = slots.flatMap((s, i) => (!absent.has(i) ? [s.label] : []));
      lines.push(
        label +
          " without " +
          name(id) +
          ": " +
          changes.join(", ") +
          (gaps.length
            ? " (slots without verified cover: " + gaps.join(", ") + ")"
            : " (all slots covered)") +
          ".",
      );
    }
  }
  return { lines, blockers: [...issues], cutIssue, overLimit, addedOver };
}
