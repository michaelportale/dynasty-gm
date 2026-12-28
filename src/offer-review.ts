import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Asset, AssetTransfer, Trade } from "./domain/types.ts";

const roster = z.number().int().positive();
const asset = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("player"),
    playerId: z.string().min(1),
    label: z.string(),
    senderRosterId: roster,
    recipientRosterId: roster,
  }),
  z.object({
    kind: z.literal("draft_pick"),
    season: z.number().int().positive(),
    round: z.number().int().positive(),
    originalRosterId: roster,
    label: z.string(),
    senderRosterId: roster,
    recipientRosterId: roster,
  }),
]);
const entry = z.object({
  transactionId: z.string().regex(/^\d{1,24}$/),
  status: z.literal("proposed").optional(),
  direction: z.enum(["incoming", "outgoing", "awaiting_execution"]),
  partner: z.string(),
  participantRosterIds: z.array(roster).min(2),
  consenterRosterIds: z.array(roster).optional(),
  observedAt: z.iso.datetime({ offset: true }).optional(),
  retrievedAt: z.iso.datetime({ offset: true }).optional(),
  warnings: z.array(z.string()),
  unresolvedFaab: z.array(z.unknown()),
  sends: z.array(asset),
  receives: z.array(asset),
});
const header = z.object({
  schemaVersion: z.literal(1).optional(),
  leagueId: z.string(),
  userId: z.string(),
  myRosterId: roster,
  retrievedAt: z.string(),
  possiblyTruncated: z.boolean(),
  warnings: z.array(z.string()),
  offers: z.array(z.unknown()),
});
export type ReaderOffer = z.infer<typeof entry>;
export class OfferReadError extends Error {}
export function readOfferSnapshot(path: string) {
  const parsed = (() => {
    try {
      return header.parse(JSON.parse(readFileSync(path, "utf8")) as unknown);
    } catch {
      throw new OfferReadError(
        "No readable offer snapshot. Run `python3 scripts/sleeper_reader.py offers` first.",
      );
    }
  })();
  const offers: ReaderOffer[] = [];
  const malformedIds: string[] = [];
  const counts = new Map<string, number>();
  for (const raw of parsed.offers) {
    const identity = z.object({ transactionId: z.string() }).safeParse(raw);
    if (identity.success)
      counts.set(
        identity.data.transactionId,
        (counts.get(identity.data.transactionId) ?? 0) + 1,
      );
    const item = entry.safeParse(raw);
    if (item.success) offers.push(item.data);
    else {
      // Only a well-formed ID is worth repeating back.
      const id = identity.data?.transactionId;
      malformedIds.push(id && /^\d{1,24}$/.test(id) ? id : "unknown");
    }
  }
  return {
    ...parsed,
    total: parsed.offers.length,
    malformed: malformedIds.length,
    malformedIds,
    offers,
    duplicateIds: new Set(
      [...counts].filter(([, n]) => n > 1).map(([id]) => id),
    ),
  };
}
export function snapshotTimeProblem(
  time: string,
  now: string,
): string | undefined {
  const instant = z.iso.datetime({ offset: true }).safeParse(time);
  if (!instant.success)
    return "Snapshot observation time is unknown. Refresh the reader.";
  const age = Date.parse(now) - Date.parse(time);
  if (age < 0)
    return "Snapshot is future-dated. Check the clock and refresh the reader.";
  if (age > 86_400_000)
    return "Snapshot is stale (over 24 hours old). Refresh the reader before treating this as an open offer.";
  return undefined;
}
export function asAsset(value: z.infer<typeof asset>): Asset {
  return value.kind === "player"
    ? { kind: "player", playerId: value.playerId }
    : {
        kind: "draft_pick",
        season: value.season,
        round: value.round,
        originalRosterId: value.originalRosterId,
      };
}
export function fromOffer(
  offer: ReaderOffer,
  mine: number,
  leagueId: string,
  at: string,
): Trade | string {
  const [a, b, ...rest] = offer.participantRosterIds;
  if (
    a === undefined ||
    b === undefined ||
    rest.length ||
    a === b ||
    ![a, b].includes(mine)
  )
    return "Only two distinct participating rosters including yours can be evaluated.";
  const other = a === mine ? b : a;
  function transfers(
    items: ReaderOffer["sends"],
    sender: number,
    recipient: number,
  ): AssetTransfer[] | undefined {
    if (
      items.some(
        (i) => i.senderRosterId !== sender || i.recipientRosterId !== recipient,
      )
    )
      return undefined;
    return items.map((i) => ({ asset: asAsset(i), toRosterId: recipient }));
  }
  const outgoing = transfers(offer.sends, mine, other),
    incoming = transfers(offer.receives, other, mine);
  if (!outgoing || !incoming)
    return "Transfer direction or participant disagrees with the reader's give/get terms.";
  return {
    id: offer.transactionId,
    leagueId,
    completedAt: at,
    sides: [
      { rosterId: mine, sends: outgoing },
      { rosterId: other, sends: incoming },
    ],
  };
}
export function actionProblem(
  offer: ReaderOffer,
  mine: number,
): string | undefined {
  if (offer.direction !== "incoming")
    return offer.direction === "outgoing"
      ? "Outgoing proposal; the other manager must decide."
      : "All parties have already consented.";
  const other = offer.participantRosterIds.find((id) => id !== mine);
  if (
    !offer.consenterRosterIds ||
    other === undefined ||
    offer.consenterRosterIds.length !== 1 ||
    offer.consenterRosterIds[0] !== other
  )
    return "The snapshot does not confirm the counterparty’s consent. Refresh the reader.";
  if (offer.unresolvedFaab.length)
    return "Unresolved FAAB transfer. Verify its amount and direction before evaluating the full package.";
  if (offer.warnings.length)
    return "The reader flagged a problem with the offer terms. Verify the warning before acting.";
  return undefined;
}
