/**
 * Completed trades and rookie-draft results for a league and every earlier
 * season it links to, read from Sleeper's public API.
 */
import type {
  Asset,
  AssetTransfer,
  DraftPickAsset,
  RosterId,
  Trade,
} from "../domain/types.ts";
import type { PickTier } from "../values/dynastyprocess.ts";
import type {
  SleeperBracketGame,
  SleeperPublic,
  SleeperTrade,
} from "./public.ts";

/** Safe, application-authored messages only. */
export class TradeDataError extends Error {
  override readonly name = "TradeDataError";
}

export interface HistoricalTrade {
  readonly trade: Trade;
  /** FAAB changed hands; the evaluator does not value it. */
  readonly hasFaab: boolean;
}

interface DraftResult {
  /** Draft slot (1-based position within each round) by original roster. */
  readonly slotByRoster: ReadonlyMap<RosterId, number>;
  /** `${round}.${slot}` to the player taken there. */
  readonly playerBySlot: ReadonlyMap<string, string>;
}

/** How a completed season ended, which sets the next rookie draft's order. */
export interface SeasonFinish {
  readonly rosters: number;
  readonly playoffTeams: ReadonlySet<RosterId>;
  /** Final place (1 = champion) for playoff teams that played a placement game. */
  readonly place: ReadonlyMap<RosterId, number>;
}

interface DraftSelection {
  readonly slot?: number;
  readonly playerId: string;
  readonly at?: string;
}

interface AttributionDraft {
  readonly rookie?: boolean;
  readonly start?: string;
  readonly end?: string;
  readonly leagueSize: number;
  /** Round and original roster ID, independent of current holder and snake order. */
  readonly selections: ReadonlyMap<string, DraftSelection>;
}

export interface LeagueHistory {
  readonly attributionDrafts?: ReadonlyMap<number, readonly AttributionDraft[]>;
  readonly seasons: readonly number[];
  readonly trades: readonly HistoricalTrade[];
  /** Completed drafts by season. */
  readonly drafts: ReadonlyMap<number, DraftResult>;
  /** Final results of each completed season. */
  readonly finishes: ReadonlyMap<number, SeasonFinish>;
  /** The season each league ID in the chain belongs to. */
  readonly seasonByLeague: ReadonlyMap<string, number>;
}

export function seasonFinish(
  bracket: readonly SleeperBracketGame[],
  rosters: number,
): SeasonFinish {
  const playoffTeams = new Set<RosterId>();
  const place = new Map<RosterId, number>();
  for (const game of bracket) {
    for (const team of [game.w, game.l]) {
      if (typeof team === "number") playoffTeams.add(team);
    }
    if (typeof game.p === "number") {
      if (typeof game.w === "number") place.set(game.w, game.p);
      if (typeof game.l === "number") place.set(game.l, game.p + 1);
    }
  }
  return { rosters, playoffTeams, place };
}

const TIERS: readonly PickTier[] = ["early", "mid", "late"];

/**
 * The third of each round a roster picks in, given how last season ended.
 * Rookie drafts here go in reverse order of finish: teams that missed the
 * playoffs first, then playoff teams from worst finish to champion. The order
 * among the non-playoff teams is not on record, so they get a tier only when
 * they all share one. `tierRuleCheck` reports how well the rule fits the
 * drafts that happened; it predicts the tier, not the exact slot.
 */
export function tierFromFinish(
  finish: SeasonFinish,
  rosterId: RosterId,
): PickTier | undefined {
  const tierOf = (slot: number) =>
    TIERS[Math.min(2, Math.floor(((slot - 1) * 3) / finish.rosters))];
  if (!finish.playoffTeams.has(rosterId)) {
    const last = finish.rosters - finish.playoffTeams.size;
    return last >= 1 && tierOf(1) === tierOf(last) ? tierOf(1) : undefined;
  }
  const place = finish.place.get(rosterId);
  return place === undefined ? undefined : tierOf(finish.rosters - place + 1);
}

/**
 * How often the finish rule names the tier a roster actually drafted in,
 * across every completed draft whose previous season is on record. This reads
 * the drafts that happened, so it validates the rule; it never feeds a score.
 */
export function tierRuleCheck(
  history: Pick<LeagueHistory, "drafts" | "finishes">,
): { checked: number; matched: number } {
  let checked = 0;
  let matched = 0;
  for (const [season, draft] of history.drafts) {
    const finish = history.finishes.get(season - 1);
    if (finish === undefined) continue;
    for (const [rosterId, slot] of draft.slotByRoster) {
      const predicted = tierFromFinish(finish, rosterId);
      if (predicted === undefined) continue;
      checked++;
      const actual =
        TIERS[Math.min(2, Math.floor(((slot - 1) * 3) / finish.rosters))];
      if (predicted === actual) matched++;
    }
  }
  return { checked, matched };
}

/**
 * A pick's tier, using only what was on record when the trade happened.
 *
 * Known only for a pick in the rookie draft of the season the trade was
 * recorded in: Sleeper creates that season's league after the previous season
 * has ended, so the previous season's final results already existed. Nothing
 * from the trade's own season or later is read: not its standings, and not
 * the draft that eventually happened.
 */
export function tierAtTradeTime(
  history: Pick<LeagueHistory, "finishes" | "seasonByLeague">,
  trade: Trade,
  pick: DraftPickAsset,
): PickTier | undefined {
  const season = history.seasonByLeague.get(trade.leagueId);
  if (season === undefined || pick.season !== season) return undefined;
  const finish = history.finishes.get(season - 1);
  return finish && tierFromFinish(finish, pick.originalRosterId);
}

/**
 * Teams in the league from the finish that settles tiers at trade time (see
 * `tierAtTradeTime`), when it is on record.
 */
export function leagueSizeAtTradeTime(
  history: Pick<LeagueHistory, "finishes" | "seasonByLeague">,
  trade: Trade,
): number | undefined {
  const season = history.seasonByLeague.get(trade.leagueId);
  return season === undefined
    ? undefined
    : history.finishes.get(season - 1)?.rosters;
}

/**
 * Builds a domain Trade from a Sleeper trade row, enforcing the invariants
 * the Trade type cannot express (see the note in domain/types.ts): at least
 * two distinct rosters, and every asset moving between two different sides.
 */
export function tradeFromSleeper(
  row: SleeperTrade,
  leagueId: string,
): HistoricalTrade {
  const sends = new Map<RosterId, AssetTransfer[]>(
    row.roster_ids.map((rosterId) => [rosterId, []]),
  );
  if (sends.size < 2 || sends.size !== row.roster_ids.length) {
    throw new TradeDataError("Sleeper returned invalid trade participants.");
  }
  const place = (asset: Asset, from: RosterId | undefined, to: RosterId) => {
    const side = from === undefined ? undefined : sends.get(from);
    if (side === undefined || !sends.has(to) || from === to) {
      throw new TradeDataError("Sleeper returned an invalid asset movement.");
    }
    side.push({ asset, toRosterId: to });
  };

  const adds = Object.entries(row.adds ?? {});
  const drops = row.drops ?? {};
  if (adds.length !== Object.keys(drops).length) {
    throw new TradeDataError("Sleeper returned incomplete player movements.");
  }
  for (const [playerId, to] of adds) {
    place({ kind: "player", playerId }, drops[playerId], to);
  }
  for (const pick of row.draft_picks ?? []) {
    place(
      {
        kind: "draft_pick",
        season: Number(pick.season),
        round: pick.round,
        originalRosterId: pick.roster_id,
      },
      pick.previous_owner_id,
      pick.owner_id,
    );
  }

  const [first, second, ...rest] = [...sends].map(([rosterId, assets]) => ({
    rosterId,
    sends: assets,
  }));
  if (first === undefined || second === undefined) {
    throw new TradeDataError("Sleeper returned invalid trade participants.");
  }
  return {
    trade: {
      id: row.transaction_id,
      leagueId,
      sides: [first, second, ...rest],
      completedAt: new Date(row.status_updated).toISOString(),
    },
    hasFaab: (row.waiver_budget ?? []).length > 0,
  };
}

const WEEKS = Array.from({ length: 18 }, (_, index) => index + 1);
const MAX_SEASONS = 20;

export async function loadLeagueHistory(
  api: SleeperPublic,
  leagueId: string,
): Promise<LeagueHistory> {
  const seasons: number[] = [];
  const trades: HistoricalTrade[] = [];
  const drafts = new Map<number, DraftResult>();
  const attributionDrafts = new Map<number, AttributionDraft[]>();
  const finishes = new Map<number, SeasonFinish>();
  const seasonByLeague = new Map<string, number>();
  let id: string | undefined = leagueId;
  while (id !== undefined && seasons.length < MAX_SEASONS) {
    const current: string = id;
    const league = await api.league(current);
    seasons.push(Number(league.season));
    seasonByLeague.set(current, Number(league.season));
    if (league.status === "complete") {
      finishes.set(
        Number(league.season),
        seasonFinish(await api.winnersBracket(current), league.total_rosters),
      );
    }
    const weeks = await Promise.all(
      WEEKS.map((week) => api.completedTrades(current, week)),
    );
    for (const row of weeks.flat()) {
      trades.push(tradeFromSleeper(row, current));
    }
    for (const draftId of await api.draftIds(current)) {
      const draft = await api.draft(draftId);
      const season = Number(draft.season);
      const picks =
        draft.status === "complete" && draft.slot_to_roster_id
          ? await api.draftPicks(draftId)
          : [];
      const selections = new Map<string, DraftSelection>();
      const seen = new Set<string>();
      const size = draft.settings?.teams ?? league.total_rosters;
      for (const pick of picks) {
        const origin = draft.slot_to_roster_id?.[String(pick.draft_slot)];
        if (origin == null) continue;
        const key = `${String(pick.round)}.${String(origin)}`;
        if (seen.has(key)) {
          selections.delete(key);
          continue;
        }
        seen.add(key);
        if (!pick.player_id) continue;
        // draft_slot identifies the original drafting position. pick_no is
        // chronological and continues to work in a snake or third-round reversal.
        const slot =
          pick.pick_no === undefined
            ? undefined
            : pick.pick_no - (pick.round - 1) * size;
        selections.set(key, {
          playerId: pick.player_id,
          ...(slot !== undefined && slot >= 1 && slot <= size && { slot }),
          ...(pick.picked_at && { at: new Date(pick.picked_at).toISOString() }),
        });
      }
      const candidates = attributionDrafts.get(season) ?? [];
      candidates.push({
        leagueSize: size,
        selections,
        // Sleeper pool 1 restricts picks to rookies; 2 restricts to veterans.
        // An open pool does not distinguish a startup from a supplemental draft.
        ...((draft.settings?.player_type === 1 ||
          draft.settings?.player_type === 2) && {
          rookie: draft.settings.player_type === 1,
        }),
        ...(draft.start_time && {
          start: new Date(draft.start_time).toISOString(),
        }),
        ...(draft.last_picked &&
          draft.status === "complete" && {
            end: new Date(draft.last_picked).toISOString(),
          }),
      });
      attributionDrafts.set(season, candidates);
      if (draft.status !== "complete" || !draft.slot_to_roster_id) continue;
      const existing = drafts.get(season);
      // A startup and a rookie draft can share a season; keep the shorter one.
      if (existing && existing.playerBySlot.size <= picks.length) continue;
      drafts.set(season, {
        slotByRoster: new Map(
          Object.entries(draft.slot_to_roster_id).flatMap(([slot, roster]) =>
            roster === null ? [] : [[roster, Number(slot)] as const],
          ),
        ),
        playerBySlot: new Map(
          picks.flatMap((pick) =>
            pick.player_id
              ? [
                  [
                    `${String(pick.round)}.${String(pick.draft_slot)}`,
                    pick.player_id,
                  ] as const,
                ]
              : [],
          ),
        ),
      });
    }
    const previous = league.previous_league_id;
    id = previous && /^[1-9]\d*$/.test(previous) ? previous : undefined;
  }
  trades.sort((a, b) => a.trade.completedAt.localeCompare(b.trade.completedAt));
  return {
    seasons: seasons.sort((a, b) => a - b),
    trades,
    attributionDrafts,
    drafts,
    finishes,
    seasonByLeague,
  };
}

/** The pick's slot within its round, once its draft has an order on record. */
function pickSlot(
  history: LeagueHistory,
  pick: DraftPickAsset,
): number | undefined {
  return history.drafts
    .get(pick.season)
    ?.slotByRoster.get(pick.originalRosterId);
}

/** The player a pick became, once its draft is complete. */
export function draftedPlayer(
  history: LeagueHistory,
  pick: DraftPickAsset,
): string | undefined {
  const slot = pickSlot(history, pick);
  return slot === undefined
    ? undefined
    : history.drafts
        .get(pick.season)
        ?.playerBySlot.get(`${String(pick.round)}.${String(slot)}`);
}
