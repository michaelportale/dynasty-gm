import type { RosterId } from "./types.ts";

/** History builds the sender's transfers. Proposal review checks existing ones. */
export function indexTradeSides<T extends { rosterId: RosterId }>(
  sides: readonly T[],
) {
  const byRoster = new Map(sides.map((side) => [side.rosterId, side]));
  return {
    distinct: byRoster.size >= 2 && byRoster.size === sides.length,
    senderFor(from: RosterId | undefined, to: RosterId): T | undefined {
      if (from === undefined || from === to || !byRoster.has(to))
        return undefined;
      return byRoster.get(from);
    },
  };
}
