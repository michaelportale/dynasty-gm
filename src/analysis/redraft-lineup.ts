export interface LineupSlot {
  readonly id: string;
  readonly positions: readonly string[];
  readonly currentPlayerId: string | null;
}
export interface LineupPlayer {
  readonly id: string;
  readonly positions: readonly string[];
  readonly availability: "available" | "unavailable" | "unknown";
  readonly lock: "open" | "locked" | "unknown";
  readonly projection?:
    { readonly points: number; readonly observedAtMs: number } | undefined;
}
export interface RedraftLineupInput {
  readonly format: string;
  readonly asOfMs: number;
  readonly slots: readonly LineupSlot[];
  readonly players: readonly LineupPlayer[];
}
interface Assignment {
  readonly slotId: string;
  /** Null when no available player is left for the slot; it counts as zero. */
  readonly playerId: string | null;
}
export type RedraftLineupResult =
  | { readonly status: "unavailable"; readonly reason: string }
  | {
      readonly status: "ok";
      readonly currentPoints: number;
      readonly optimalPoints: number;
      readonly delta: number;
      readonly optimal: readonly Assignment[];
    };
interface State {
  readonly points: number;
  readonly kept: number;
  readonly ids: readonly (string | undefined)[];
}
const missing = (reason: string): RedraftLineupResult => ({
  status: "unavailable",
  reason,
});
const eligible = (slot: LineupSlot, player: LineupPlayer) =>
  slot.positions.some((position) => player.positions.includes(position));
function quote(player: LineupPlayer, asOfMs: number): number | undefined {
  const p = player.projection;
  if (
    !p ||
    !Number.isSafeInteger(p.observedAtMs) ||
    p.observedAtMs < 0 ||
    p.observedAtMs > asOfMs ||
    !Number.isFinite(p.points) ||
    Math.abs(p.points) > 1000
  )
    return undefined;
  return p.points;
}
/** Projections must already be league-scored, for the same week and score basis as the snapshot. */
export function solveRedraftLineup(
  input: RedraftLineupInput,
): RedraftLineupResult {
  const { format, asOfMs, slots, players } = input;
  if (
    format !== "redraft_full_ppr" ||
    !Number.isSafeInteger(asOfMs) ||
    asOfMs < 0 ||
    slots.length < 1 ||
    slots.length > 12 ||
    players.length > 64
  )
    return missing("Unsupported lineup snapshot.");
  const byId = new Map(players.map((p) => [p.id, p]));
  if (
    byId.size !== players.length ||
    new Set(slots.map((s) => s.id)).size !== slots.length ||
    players.some((p) => !p.id.trim()) ||
    slots.some((s) => !s.id.trim() || !s.positions.length)
  )
    return missing("Invalid or duplicate IDs, or missing slot eligibility.");
  const current = new Set<string>();
  const fixed = new Set<string>();
  const base: (string | undefined)[] = [];
  let mask = 0;
  let currentPoints = 0;
  let fixedPoints = 0;
  for (const [i, slot] of slots.entries()) {
    const id = slot.currentPlayerId;
    if (id === null) continue;
    const player = byId.get(id);
    if (
      !player ||
      current.has(id) ||
      !eligible(slot, player) ||
      player.lock === "unknown" ||
      player.availability === "unknown"
    )
      return missing(
        "Current lineup, eligibility, lock or availability is unverified.",
      );
    current.add(id);
    const points =
      player.availability === "unavailable" && player.lock === "open"
        ? 0
        : quote(player, asOfMs);
    if (points === undefined)
      return missing("A current starter lacks an as-of projection.");
    currentPoints += points;
    if (player.lock === "locked") {
      fixed.add(id);
      fixedPoints += points;
      base[i] = id;
      mask |= 1 << i;
    }
  }
  let states = new Map<number, State>([
    [mask, { points: fixedPoints, kept: fixed.size, ids: base }],
  ]);
  const openSlots = slots
    .map((slot, i) => ({ slot, bit: 1 << i, i }))
    .filter(({ bit }) => (mask & bit) === 0);
  const ordered = [...players].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  // Each candidate is processed once against the previous layer, so it can never fill two slots.
  for (const player of ordered) {
    if (
      fixed.has(player.id) ||
      player.lock === "locked" ||
      player.availability === "unavailable"
    )
      continue;
    if (!player.positions.length)
      return missing("Candidate eligibility is missing.");
    const possible = openSlots.filter(({ slot }) => eligible(slot, player));
    if (!possible.length) continue;
    const points = quote(player, asOfMs);
    if (
      player.availability !== "available" ||
      player.lock !== "open" ||
      points === undefined
    )
      return missing(
        "An eligible candidate lacks an as-of projection, lock or availability.",
      );
    const next = new Map(states);
    for (const [used, state] of states) {
      for (const { bit, i } of possible) {
        if ((used & bit) !== 0) continue;
        const after = used | bit;
        const total = state.points + points;
        const kept =
          state.kept + Number(slots[i]?.currentPlayerId === player.id);
        const best = next.get(after);
        if (
          best &&
          (total < best.points - 1e-9 ||
            (Math.abs(total - best.points) <= 1e-9 && kept <= best.kept))
        )
          continue;
        const ids = state.ids.slice();
        ids[i] = player.id;
        next.set(after, { points: total, kept, ids });
      }
    }
    states = next;
  }
  // Fill as many slots as possible first, then compare points: a slot is left
  // empty only when nobody can take it, never to dodge a negative projection.
  let best: State | undefined;
  let filled = 0;
  for (const state of states.values()) {
    const count = state.ids.filter((id) => id !== undefined).length;
    if (
      count > filled ||
      (count === filled &&
        best &&
        (state.points > best.points + 1e-9 ||
          (Math.abs(state.points - best.points) <= 1e-9 &&
            state.kept > best.kept)))
    ) {
      best = state;
      filled = count;
    }
  }
  if (!best) return missing("No available player can fill any slot.");
  // The current lineup may count a slot as zero: it is empty, or its starter
  // is out. Filling it with a negative projection is not an improvement.
  if (best.points < currentPoints - 1e-9)
    return missing(
      filled === slots.length
        ? "The best complete lineup projects below the current one."
        : "The fullest possible lineup projects below the current one.",
    );
  const { ids } = best;
  const optimal = slots.map((slot, i) => ({
    slotId: slot.id,
    playerId: ids[i] ?? null,
  }));
  const clean = (n: number) => Number(n.toFixed(6));
  return {
    status: "ok",
    currentPoints: clean(currentPoints),
    optimalPoints: clean(best.points),
    delta: clean(best.points - currentPoints),
    optimal,
  };
}
