import { NetworkError } from "../net.ts";
import type {
  SleeperLeague,
  SleeperPublic,
  SleeperRoster,
} from "../sleeper/public.ts";
import { accountRoster, CliError } from "./input.ts";

const MAX_SEASONS = 20;

export interface LeagueSeason {
  readonly leagueId: string;
  /** Absent when the configured league itself could not be read. */
  readonly season?: number;
  readonly rosterIds: readonly number[];
  /** Absent when that season's rosters were not or could not be read. */
  readonly rosters?: readonly SleeperRoster[];
}

/**
 * The configured league and the ones it was renewed from, newest first.
 * Sleeper issues a new league ID each season and the journal is filed by
 * league, so earlier decisions are only found through this chain.
 */
export async function leagueSeasons(
  api: SleeperPublic,
  leagueId: string,
  userId: string,
  given?: number,
  /** The configured league, when the caller has already read it. */
  known?: {
    readonly league: SleeperLeague;
    readonly rosters: readonly SleeperRoster[];
  },
): Promise<{ seasons: LeagueSeason[]; complete: boolean }> {
  const seasons: LeagueSeason[] = [];
  const seen = new Set<string>();
  let id: string | undefined = leagueId;
  while (id !== undefined && !seen.has(id) && seasons.length < MAX_SEASONS) {
    const current: string = id;
    seen.add(current);
    const read = current === leagueId ? known : undefined;
    const rosterIds = new Set(given === undefined ? [] : [given]);
    let rosters: readonly SleeperRoster[] | undefined;
    // Roster numbers can change between seasons, so each league is asked.
    if (current !== leagueId || given === undefined) {
      try {
        rosters = read?.rosters ?? (await api.rosters(current));
        rosterIds.add(accountRoster(rosters, userId));
      } catch (e) {
        if (current === leagueId) throw e;
        if (e instanceof NetworkError) return { seasons, complete: false };
        // No single roster of yours that season, so nothing was saved for one.
        if (!(e instanceof CliError)) throw e;
      }
    }
    const found = {
      leagueId: current,
      rosterIds: [...rosterIds],
      ...(rosters && { rosters }),
    };
    try {
      const league = read?.league ?? (await api.league(current));
      seasons.push({ ...found, season: Number(league.season) });
      const previous = league.previous_league_id;
      id = previous && /^[1-9]\d*$/.test(previous) ? previous : undefined;
    } catch (e) {
      if (!(e instanceof NetworkError)) throw e;
      // The rosters are known, so this league's decisions can still be read.
      seasons.push(found);
      return { seasons, complete: false };
    }
  }
  return { seasons, complete: true };
}
