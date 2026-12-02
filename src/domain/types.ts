/** Stable IDs are opaque at the domain boundary. */
export type Id = string;
export type ISODateTime = string;

/**
 * Sleeper's roster slot number within a league. Draft picks belong to a
 * roster slot, not to whoever manages it, so pick origin survives manager
 * changes.
 */
export type RosterId = number;

export interface League {
  id: Id;
  name: string;
  platform: "sleeper";
  settings: LeagueSettings;
}

export interface LeagueSettings {
  season: number;
  scoringFormat: "standard" | "half_ppr" | "ppr" | "custom";
  rosterPositions: readonly string[];
  isTightEndPremium: boolean;
}

export interface Manager {
  id: Id;
  leagueId: Id;
  displayName: string;
}

export type Asset = PlayerAsset | DraftPickAsset;

export interface PlayerAsset {
  kind: "player";
  playerId: Id;
}

export interface DraftPickAsset {
  kind: "draft_pick";
  season: number;
  round: number;
  /** The roster that held this pick before any trade. */
  originalRosterId: RosterId;
}

export interface RosterSnapshot {
  id: Id;
  leagueId: Id;
  rosterId: RosterId;
  /** The manager of `rosterId` when this snapshot was observed. */
  managerId: Id;
  assets: readonly Asset[];
  observedAt: ISODateTime;
  retrievedAt: ISODateTime;
}

/**
 * One roster's side of a trade. Sides are rosters, not managers, matching
 * Sleeper's `roster_ids` and the Python reader's sender/recipient roster IDs.
 */
export interface TradeSide {
  rosterId: RosterId;
  sends: readonly AssetTransfer[];
}

/**
 * An asset leaving a side. The recipient is explicit because a trade with
 * three or more rosters does not imply where each asset goes.
 */
export interface AssetTransfer {
  asset: Asset;
  /** Another side of the same trade. */
  toRosterId: RosterId;
}

// TODO(port phase 3): these types cannot express the trade invariants, so a
// Trade that compiles may still have duplicate side roster IDs, an asset sent
// to its own roster, or a toRosterId that is not one of the sides. Phase 3
// must add runtime checks when building a Trade, mirroring offers.py
// normalize_offers: the participants check (roster_ids is a list of at least
// two distinct positive ints, ~lines 81-83) and place() (sender and recipient
// are both participants and differ, ~lines 105-107).
export interface Trade {
  id: Id;
  leagueId: Id;
  /** Two or more rosters; Sleeper allows multi-team trades. */
  sides: readonly [TradeSide, TradeSide, ...TradeSide[]];
  completedAt: ISODateTime;
}

export interface Evidence {
  id: Id;
  source: string;
  url?: string;
  claim: string;
  observedAt: ISODateTime;
  retrievedAt: ISODateTime;
}

export type Confidence = "high" | "medium" | "low";

export interface Assessment {
  id: Id;
  subject: string;
  claim: string;
  confidence: Confidence;
  asOf: ISODateTime;
  evidenceIds: readonly Id[];
  assumptions: readonly string[];
}
