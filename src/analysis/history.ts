/** Which past talks and decisions bear on a trade. Pure: the caller loads them. */
import type { Asset, Trade } from "../domain/types.ts";
import type { ManagerDecision } from "./journal.ts";
import { viewTalk } from "./talks.ts";
import type { Talk, TalkView } from "./talks.ts";
import { assetKey } from "./validity.ts";

/** How many of each kind are shown, so an answer about a trade stays short. */
const SHOWN = 5;
/** Ends the label of a matched pick whose team changed hands. */
export const NEW_MANAGER = " (that team has a different manager now)";

export interface Matched {
  readonly leaguemate: boolean;
  readonly assets: readonly string[];
}
export interface DecisionView {
  readonly season: number | null;
  readonly date: string;
  readonly decision: ManagerDecision;
  readonly reason: string;
  readonly leaguemates: readonly string[];
  readonly give: readonly string[];
  readonly get: readonly string[];
}
export interface History {
  readonly status: "ok" | "partial" | "unavailable";
  readonly reason: string | null;
  readonly talks: readonly (TalkView & { readonly matched: Matched })[];
  readonly decisions: readonly (DecisionView & { readonly matched: Matched })[];
  readonly omitted: { readonly talks: number; readonly decisions: number };
}
interface PastAsset {
  readonly label: string;
  readonly originalUserId?: string;
}
export interface PastDecision {
  readonly view: DecisionView;
  readonly userIds: readonly string[];
  readonly assets: ReadonlyMap<string, PastAsset>; // by assetKey
}
export interface HistorySource {
  readonly status: History["status"];
  readonly reason: string | null;
  readonly today: string;
  readonly talks: readonly Talk[];
  readonly decisions: readonly PastDecision[];
  /** Roster ID to user ID now. */
  readonly owners: ReadonlyMap<number, string>;
}

/** The newest round that names an asset says how to show it. */
function talkAssets(talk: Talk): Map<string, PastAsset> {
  return new Map(
    talk.rounds.flatMap(({ content: { give, get } }) =>
      [...(give?.assets ?? []), ...(get?.assets ?? [])].map(
        (a) => [assetKey(a.asset), a] as const,
      ),
    ),
  );
}

/** Double matches first, then newest; ties keep the source's order. */
function ranked<T extends { matched: Matched }>(
  items: readonly T[],
  dateOf: (item: T) => string,
): T[] {
  const both = ({ matched }: T) =>
    Number(matched.leaguemate && matched.assets.length > 0);
  return items
    .filter(({ matched }) => matched.leaguemate || matched.assets.length > 0)
    .sort((a, b) => both(b) - both(a) || dateOf(b).localeCompare(dateOf(a)));
}

export function matchHistory(
  source: HistorySource,
  trade: Trade,
  myRosterId: number,
): History {
  const { owners } = source;
  const leaguemates = new Set(
    trade.sides.flatMap(({ rosterId }) => {
      const owner = owners.get(rosterId);
      return rosterId === myRosterId || owner === undefined ? [] : [owner];
    }),
  );
  const traded = new Map<string, Asset>(
    trade.sides.flatMap((s) =>
      s.sends.map(({ asset }) => [assetKey(asset), asset] as const),
    ),
  );
  const match = (
    userIds: readonly string[],
    past: ReadonlyMap<string, PastAsset>,
  ): Matched => ({
    leaguemate: userIds.some((id) => leaguemates.has(id)),
    assets: [...traded].flatMap(([key, asset]) => {
      const found = past.get(key);
      if (!found) return [];
      if (asset.kind !== "draft_pick") return [found.label];
      const then = found.originalUserId;
      const now = owners.get(asset.originalRosterId);
      // The pick is the same, but "their 1st" may now mislead.
      return then !== undefined && now !== undefined && then !== now
        ? [found.label + NEW_MANAGER]
        : [found.label];
    }),
  });

  const talks = ranked(
    source.talks.map((talk) => ({
      ...viewTalk(talk, source.today),
      matched: match([talk.leaguemate.userId], talkAssets(talk)),
    })),
    (talk) => talk.to,
  );
  const decisions = ranked(
    source.decisions.map(({ view, userIds, assets }) => ({
      ...view,
      matched: match(userIds, assets),
    })),
    (decision) => decision.date,
  );
  return {
    status: source.status,
    reason: source.reason,
    talks: talks.slice(0, SHOWN),
    decisions: decisions.slice(0, SHOWN),
    omitted: {
      talks: Math.max(0, talks.length - SHOWN),
      decisions: Math.max(0, decisions.length - SHOWN),
    },
  };
}
