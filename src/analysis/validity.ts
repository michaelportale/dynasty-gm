import { indexTradeSides } from "../domain/trade-sides.ts";
import type { Asset, DraftPickAsset, Trade } from "../domain/types.ts";
import {
  hasCompleteRosters,
  type SleeperLeague,
  type SleeperPublic,
  type SleeperRoster,
  type SleeperTradedPick,
} from "../sleeper/public.ts";

import { pickTierForSlot, type PickTier } from "../values/dynastyprocess.ts";

export interface ProposalInventory {
  currentOrder?: {
    format: "linear" | "snake";
    slotByOrigin: ReadonlyMap<number, number>;
  };
  rosters?: readonly SleeperRoster[];
  tradedPicks?: readonly SleeperTradedPick[];
  season?: number;
  rounds?: number;
  currentDraftRounds?: number;
  lastTradableSeason?: number;
  pickSeasons?: ReadonlyMap<number, "open" | "complete">;
  exercised?: ReadonlySet<string>;
  pickTradingDisabled?: boolean;
  leagueId?: string;
  /** Set when a Sleeper read failed, so a gap may be only that. */
  unread?: true;
}

export function assetKey(asset: Asset): string {
  return asset.kind === "player"
    ? `player:${asset.playerId}`
    : `pick:${String(asset.season)}:${String(asset.round)}:${String(asset.originalRosterId)}`;
}

interface Ownership {
  status: "owned" | "unverified" | "impossible";
  reason: string;
  owner?: number;
}
const unknown = (reason: string): Ownership => ({
  status: "unverified",
  reason,
});
const impossible = (reason: string): Ownership => ({
  status: "impossible",
  reason,
});
const owned = (owner: number, reason: string): Ownership => ({
  status: "owned",
  owner,
  reason,
});

function pickOwnership(
  pick: DraftPickAsset,
  inv: ProposalInventory,
): Ownership {
  const { season, round, originalRosterId } = pick;
  if (
    ![season, round, originalRosterId].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    )
  )
    return impossible("Invalid pick identifiers.");
  if (inv.pickTradingDisabled)
    return impossible("League pick trading is disabled.");
  if (
    inv.exercised?.has(assetKey(pick)) ||
    inv.pickSeasons?.get(season) === "complete" ||
    (inv.season !== undefined && season < inv.season)
  )
    return impossible("Draft right has expired or been exercised.");
  if (
    (inv.lastTradableSeason !== undefined && season > inv.lastTradableSeason) ||
    (inv.season !== undefined && season > inv.season + 3)
  )
    return impossible("Pick exceeds the league trading horizon.");
  if (inv.rosters && !inv.rosters.some((r) => r.roster_id === originalRosterId))
    return impossible("Pick origin is outside this league.");
  const rounds = season === inv.season ? inv.currentDraftRounds : inv.rounds;
  if (rounds !== undefined && round > rounds)
    return impossible("Pick exceeds the verified draft rounds.");
  const rows = inv.tradedPicks?.filter(
    (row) =>
      Number(row.season) === season &&
      row.round === round &&
      row.roster_id === originalRosterId,
  );
  if (rows && rows.length > 1) return unknown("Ambiguous traded-pick records.");
  const open = inv.pickSeasons?.get(season) === "open";
  if (inv.season === undefined || (season === inv.season && !open))
    return unknown("Draft availability is unverified.");
  const holder = rows?.[0]?.owner_id;
  if (holder !== undefined) {
    if (inv.rosters && !inv.rosters.some((r) => r.roster_id === holder))
      return impossible("Traded-pick holder is outside this league.");
    return owned(holder, "Explicit traded-pick holder.");
  }
  if (
    !rows ||
    !inv.rosters ||
    rounds === undefined ||
    (!open && inv.lastTradableSeason === undefined)
  )
    return unknown(
      "Retained pick has no verified season, round or ownership inventory.",
    );
  return owned(originalRosterId, "Retained original draft right.");
}

export function currentPickTier(
  pick: DraftPickAsset,
  inv: ProposalInventory,
): PickTier | undefined {
  const order = inv.currentOrder;
  if (
    !order ||
    pick.season !== inv.season ||
    inv.pickSeasons?.get(pick.season) !== "open" ||
    (order.format === "snake" && pick.round !== 1) ||
    resolveOwnership(pick, inv).status !== "owned"
  )
    return undefined;
  const slot = order.slotByOrigin.get(pick.originalRosterId);
  return slot === undefined
    ? undefined
    : pickTierForSlot(slot, order.slotByOrigin.size);
}

export function resolveOwnership(
  asset: Asset,
  inv: ProposalInventory,
): Ownership {
  if (asset.kind === "draft_pick") return pickOwnership(asset, inv);
  if (!asset.playerId) return impossible("Missing player identifier.");
  const holders = inv.rosters?.filter((r) =>
    r.players?.includes(asset.playerId),
  );
  if (holders && holders.length > 1)
    return unknown("Player appears on multiple rosters.");
  if (holders?.[0])
    return owned(holders[0].roster_id, "Player listed on current roster.");
  if (!inv.rosters?.length || inv.rosters.some((r) => !r.players))
    return unknown("Player inventory is incomplete.");
  return impossible("Player is unrostered.");
}

export interface ProposalValidity {
  status: "verified" | "hypothetical" | "impossible";
  reasons: string[];
}
export function validateProposal(
  trade: Trade,
  inv: ProposalInventory = {},
): ProposalValidity {
  const errors: string[] = [];
  const gaps: string[] = [];
  if (!inv.rosters)
    gaps.push("League roster participants could not be verified.");
  const participants = indexTradeSides(trade.sides);
  if (inv.leagueId && inv.leagueId !== trade.leagueId)
    errors.push("Inventory belongs to another league.");
  if (!participants.distinct)
    errors.push("Distinct trade participants are required.");
  const seen = new Set<string>();
  for (const side of trade.sides) {
    if (
      !Number.isSafeInteger(side.rosterId) ||
      side.rosterId <= 0 ||
      (inv.rosters && !inv.rosters.some((r) => r.roster_id === side.rosterId))
    )
      errors.push("Unknown roster participant.");
    for (const { asset, toRosterId } of side.sends) {
      const key = assetKey(asset);
      if (seen.has(key)) errors.push(`Duplicate asset ${key}.`);
      seen.add(key);
      if (!participants.senderFor(side.rosterId, toRosterId))
        errors.push(`Invalid recipient for ${key}.`);
      const result = resolveOwnership(asset, inv);
      if (result.status === "impossible")
        errors.push(`${key}: ${result.reason}`);
      if (result.status === "unverified") gaps.push(`${key}: ${result.reason}`);
      if (result.status === "owned" && result.owner !== side.rosterId)
        errors.push(`${key}: sender is not the current owner.`);
    }
  }
  if (!seen.size) errors.push("Proposal has no transfers.");
  return {
    status: errors.length
      ? "impossible"
      : gaps.length
        ? "hypothetical"
        : "verified",
    reasons: [...new Set([...errors, ...gaps])],
  };
}

export async function loadProposalInventory(
  api: SleeperPublic,
  league: SleeperLeague,
  rosters: readonly SleeperRoster[],
): Promise<ProposalInventory> {
  const season = Number(league.season);
  const inv: ProposalInventory = { leagueId: league.league_id, season };
  if (hasCompleteRosters(league, rosters)) inv.rosters = rosters;
  const settings = league.settings;
  if (settings?.draft_rounds !== undefined) inv.rounds = settings.draft_rounds;
  inv.pickTradingDisabled = settings?.pick_trading === 0;
  const unread = () => {
    inv.unread = true;
    return undefined;
  };
  const traded = await api.tradedPicks(league.league_id).catch(unread);
  if (traded) inv.tradedPicks = traded;
  const ids = await api.draftIds(league.league_id).catch(unread);
  if (!ids || ids.length > 16) return inv;
  const drafts = await Promise.all(
    ids.map((id) => api.draft(id).catch(unread)),
  );
  if (drafts.some((d) => !d)) return inv;
  const current = drafts.filter((d) => d?.season === league.season);
  const draft = current.length === 1 ? current[0] : undefined;
  const state = draft?.status;
  if (draft?.settings?.rounds !== undefined)
    inv.currentDraftRounds = draft.settings.rounds;
  const slotMap = draft?.slot_to_roster_id;
  const slots = new Map<number, number>();
  if (
    slotMap &&
    Object.keys(slotMap).length === league.total_rosters &&
    inv.rosters
  ) {
    for (let slot = 1; slot <= league.total_rosters; slot++) {
      const origin = slotMap[String(slot)];
      if (origin && inv.rosters.some((r) => r.roster_id === origin))
        slots.set(origin, slot);
    }
  }
  const completeOrder = slots.size === league.total_rosters;
  if (completeOrder && (draft?.type === "linear" || draft?.type === "snake"))
    inv.currentOrder = { format: draft.type, slotByOrigin: slots };
  const draftId = draft ? ids[drafts.indexOf(draft)] : undefined;
  if (draft && draftId && (state === "drafting" || state === "paused")) {
    const picks = await api.draftPicks(draftId).catch(unread);
    const exercised = new Set<string>();
    if (
      completeOrder &&
      picks?.every((pick) => {
        const origin = draft.slot_to_roster_id?.[String(pick.draft_slot)];
        if (!origin) return false;
        exercised.add(
          assetKey({
            kind: "draft_pick",
            season,
            round: pick.round,
            originalRosterId: origin,
          }),
        );
        return true;
      })
    ) {
      inv.exercised = exercised;
      inv.pickSeasons = new Map([[season, "open"]]);
    }
  }
  if (state === "complete" || state === "pre_draft")
    inv.pickSeasons = new Map([
      [season, state === "complete" ? "complete" : "open"],
    ]);
  // Sleeper makes the third future draft available once this season's draft finishes.
  if (settings?.type === 2 || settings?.type === 1) {
    if (state === "complete") inv.lastTradableSeason = season + 3;
    else if (
      state === "pre_draft" ||
      state === "drafting" ||
      state === "paused"
    )
      inv.lastTradableSeason = season + 2;
  } else if (settings?.type === 0) inv.lastTradableSeason = season;
  return inv;
}
