export interface ComparableBid {
  readonly id: string;
  readonly partner: string;
  readonly sends: readonly { key: string; label: string }[];
  readonly gives: string;
  readonly receives: string;
  readonly price: string;
}

/** Each group spends one shared asset. A second overlap can never make two unrelated bids rivals. */
export function compareIncoming(
  bids: readonly ComparableBid[],
  asOf: string,
  selectedId?: string,
): string[] {
  const groups = new Map<string, { label: string; bids: ComparableBid[] }>();
  for (const bid of bids) {
    for (const asset of bid.sends) {
      const group = groups.get(asset.key) ?? { label: asset.label, bids: [] };
      group.bids.push(bid);
      groups.set(asset.key, group);
    }
  }
  const lines: string[] = [];
  for (const group of groups.values()) {
    if (
      group.bids.length < 2 ||
      (selectedId !== undefined && !group.bids.some((b) => b.id === selectedId))
    )
      continue;
    lines.push(`Hold ${group.label}: keep your roster and picks; no transfer.`);
    for (const bid of group.bids) {
      lines.push(
        `  Offer ${bid.id} (${bid.partner}): give ${bid.gives}; receive ${bid.receives}; ${bid.price}.`,
      );
    }
  }
  if (lines.length) {
    for (const bid of bids.filter((b) => !selectedId || b.id === selectedId)) {
      const spent = new Set(bid.sends.map((a) => a.key));
      const unaffected = bids.filter(
        (other) =>
          other.id !== bid.id && other.sends.every((a) => !spent.has(a.key)),
      );
      if (unaffected.length)
        lines.push(
          `Offer ${bid.id} uses none of the assets you would send in offer(s) ${unaffected.map((b) => b.id).join(", ")}. Recheck terms and roster space before combining.`,
        );
    }
  }
  return lines.length
    ? [
        "Competing incoming offers",
        `Market comparison as of ${asOf}. Confirm offers remain available before deciding.`,
        ...lines,
      ]
    : [];
}
