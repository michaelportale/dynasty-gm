import {
  renderDecisionReview,
  reviewDecisions,
  type ReviewRow,
  type RookieDraft,
} from "../analysis/journal.ts";
import { NetworkError } from "../net.ts";
import type { SleeperPublic } from "../sleeper/public.ts";
import type { ValueSource } from "../values/source.ts";
import { accountRoster, CliError, journalError } from "./input.ts";

const MAX_SEASONS = 20;

interface LeagueSeason {
  readonly leagueId: string;
  /** Absent when the configured league itself could not be read. */
  readonly season?: number;
  readonly rosterIds: readonly number[];
}

/**
 * The configured league and the ones it was renewed from, newest first.
 * Sleeper issues a new league ID each season and the journal is filed by
 * league, so earlier decisions are only found through this chain.
 */
async function leagueSeasons(
  api: SleeperPublic,
  leagueId: string,
  userId: string,
  given: number | undefined,
): Promise<{ seasons: LeagueSeason[]; complete: boolean }> {
  const seasons: LeagueSeason[] = [];
  const seen = new Set<string>();
  let id: string | undefined = leagueId;
  while (id !== undefined && !seen.has(id) && seasons.length < MAX_SEASONS) {
    const current: string = id;
    seen.add(current);
    const rosterIds = new Set(given === undefined ? [] : [given]);
    // Roster numbers can change between seasons, so each league is asked.
    if (current !== leagueId || given === undefined) {
      try {
        rosterIds.add(accountRoster(await api.rosters(current), userId));
      } catch (e) {
        if (current === leagueId) throw e;
        if (e instanceof NetworkError) return { seasons, complete: false };
        // No single roster of yours that season, so nothing was saved for one.
        if (!(e instanceof CliError)) throw e;
      }
    }
    try {
      const league = await api.league(current);
      seasons.push({
        leagueId: current,
        season: Number(league.season),
        rosterIds: [...rosterIds],
      });
      const previous = league.previous_league_id;
      id = previous && /^[1-9]\d*$/.test(previous) ? previous : undefined;
    } catch (e) {
      if (!(e instanceof NetworkError)) throw e;
      // The rosters are known, so this league's decisions can still be read.
      seasons.push({ leagueId: current, rosterIds: [...rosterIds] });
      return { seasons, complete: false };
    }
  }
  return { seasons, complete: true };
}

/** Whether a season's draft had started, as far as Sleeper shows it. */
async function rookieDraft(
  api: SleeperPublic,
  leagueId: string | undefined,
  season: number,
): Promise<RookieDraft | undefined> {
  if (leagueId === undefined) return undefined;
  try {
    const drafts = (
      await Promise.all(
        (await api.draftIds(leagueId)).map((id) => api.draft(id)),
      )
    ).filter((draft) => Number(draft.season) === season);
    if (drafts.length === 0) return undefined;
    const begun = drafts.filter((draft) => draft.status !== "pre_draft");
    if (begun.length === 0) return { started: false };
    // A scheduled start can be later than the real one, never later than the
    // last pick. With several drafts, the earliest is the cautious choice.
    const times = begun.map((draft) =>
      Math.min(draft.start_time ?? Infinity, draft.last_picked ?? Infinity),
    );
    return times.every(Number.isFinite)
      ? { started: true, at: new Date(Math.min(...times)).toISOString() }
      : { started: true };
  } catch (e) {
    if (e instanceof NetworkError) return undefined;
    throw e;
  }
}

export async function review(
  api: SleeperPublic,
  config: { readonly leagueId: string; readonly userId: string },
  rosterId: number | undefined,
  horizon: number | { until: string },
  source: Pick<ValueSource, "asOf" | "table">,
  journal: { now: Date; directory?: string },
  out: (line: string) => void,
): Promise<void> {
  const { seasons, complete } = await leagueSeasons(
    api,
    config.leagueId,
    config.userId,
    rosterId,
  );
  const drafts = new Map<number, Promise<RookieDraft | undefined>>();
  const options = {
    ...journal,
    rookieDraft: (season: number) => {
      const known =
        drafts.get(season) ??
        rookieDraft(
          api,
          seasons.find((s) => s.season === season)?.leagueId,
          season,
        );
      drafts.set(season, known);
      return known;
    },
  };
  const groups: { league: LeagueSeason; rows: ReviewRow[] }[] = [];
  try {
    for (const league of [...seasons].reverse()) {
      const rows: ReviewRow[] = [];
      for (const id of league.rosterIds)
        rows.push(
          ...(await reviewDecisions(
            { leagueId: league.leagueId, userId: config.userId, rosterId: id },
            horizon,
            source,
            options,
          )),
        );
      if (rows.length) groups.push({ league, rows });
    }
  } catch (e) {
    throw journalError(e);
  }
  const count = groups.reduce((sum, { rows }) => sum + rows.length, 0);
  out(
    `Decision review at ${typeof horizon === "number" ? `${String(horizon)} days` : `the end of ${horizon.until} UTC`} · ${String(count)} recorded decision(s)`,
  );
  if (!complete)
    out(
      "Earlier seasons could not be read from Sleeper, so decisions saved under them may be missing. Retry later.",
    );
  if (!groups.length) renderDecisionReview([]).forEach(out);
  const renewed = groups.some(
    ({ league }) => league.leagueId !== config.leagueId,
  );
  for (const { league, rows } of groups) {
    if (renewed)
      out(
        league.leagueId === config.leagueId
          ? `Season ${String(league.season ?? "unknown")}, the configured league:`
          : `Season ${String(league.season ?? "unknown")}, saved under an earlier league ID:`,
      );
    renderDecisionReview(rows).forEach(out);
  }
}
