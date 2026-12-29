import {
  renderDecisionReview,
  reviewDecisions,
  type ReviewRow,
  type RookieDraft,
} from "../analysis/journal.ts";
import { NetworkError } from "../net.ts";
import type { SleeperPublic } from "../sleeper/public.ts";
import type { ValueSource } from "../values/source.ts";
import { journalError } from "./input.ts";
import { leagueSeasons, type LeagueSeason } from "./seasons.ts";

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
