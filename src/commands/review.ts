import {
  renderDecisionReview,
  reviewDecisions,
  type ManagerDecision,
  type ReviewRow,
  type RookieDraft,
} from "../analysis/journal.ts";
import type { Asset } from "../domain/types.ts";
import { NetworkError } from "../net.ts";
import type { SleeperPublic } from "../sleeper/public.ts";
import { ValueDataError } from "../values/csv.ts";
import type { ValueFormat, ValueTable } from "../values/dynastyprocess.ts";
import type { ValueSource } from "../values/source.ts";
import { journalError } from "./input.ts";
import {
  decisionNames,
  leaguemates,
  readUsers,
  type Leaguemate,
} from "./names.ts";
import { leagueSeasons, type LeagueSeason } from "./seasons.ts";

const INCOMPLETE =
  "Earlier seasons could not be read from Sleeper, so decisions saved under them may be missing. Retry later.";
const LATER_MANAGERS =
  "Leaguemate names come from each season's roster list, so a team that changed hands shows its later manager.";

export interface ReviewDocument {
  readonly version: 1;
  readonly reviewedAt: string;
  readonly horizon: { readonly days: number } | { readonly until: string };
  /** False when earlier seasons could not be read. */
  readonly complete: boolean;
  readonly notes: readonly string[];
  readonly rows: readonly {
    readonly season: number | null;
    readonly offerId: string;
    readonly decidedAt: string;
    readonly decision: ManagerDecision;
    readonly reason: string;
    readonly leaguemates: readonly string[];
    readonly give: readonly string[];
    readonly get: readonly string[];
    readonly cuts: readonly string[];
    readonly cutoff: string;
    readonly status: ReviewRow["status"];
    readonly grade: ReviewRow["grade"] | null;
    readonly values: { readonly get: number; readonly give: number } | null;
    readonly detail: string;
  }[];
}

/** Who was on each roster that season. Only names depend on it. */
async function seasonPeople(
  api: SleeperPublic,
  season: LeagueSeason,
  managerNames: ReadonlyMap<string, string>,
): Promise<Leaguemate[]> {
  let { rosters } = season;
  try {
    rosters ??= await api.rosters(season.leagueId);
  } catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    return [];
  }
  return leaguemates(
    rosters,
    await readUsers(api, season.leagueId),
    managerNames,
  );
}

/** Today's player names, or undefined when they cannot be read. */
async function namingValues(
  source: Pick<ValueSource, "asOf" | "table">,
  now: Date,
  format: ValueFormat,
): Promise<ValueTable | undefined> {
  try {
    const snapshot = await source.asOf(now.toISOString());
    return snapshot && (await source.table(snapshot, format));
  } catch (e) {
    if (e instanceof NetworkError || e instanceof ValueDataError)
      return undefined;
    throw e;
  }
}

function otherSides({ record }: ReviewRow): number[] {
  return record.sides
    .map((s) => s.rosterId)
    .filter((id) => id !== record.scope.rosterId);
}

/** Whether a row shows any leaguemate by name rather than by roster number. */
function namesSomeone(row: ReviewRow, people: readonly Leaguemate[]): boolean {
  const mine = row.record.scope.rosterId;
  const shown = new Set(otherSides(row));
  for (const { sends } of row.record.sides)
    for (const { asset } of sends)
      if (asset.kind === "draft_pick") shown.add(asset.originalRosterId);
  return people.some(
    (p) =>
      p.rosterId !== mine &&
      shown.has(p.rosterId) &&
      p.name !== `roster ${String(p.rosterId)}`,
  );
}

function documentRow(
  season: number | undefined,
  row: ReviewRow,
  names: ReturnType<typeof decisionNames>,
): ReviewDocument["rows"][number] {
  const { record } = row;
  const mine = record.scope.rosterId;
  const sends = record.sides.flatMap((s) =>
    s.sends.map((send) => ({ ...send, fromRosterId: s.rosterId })),
  );
  const label = ({ asset }: { asset: Asset }) => names.asset(asset);
  return {
    season: season ?? null,
    offerId: record.offerId,
    decidedAt: record.decidedAt,
    decision: record.decision,
    reason: record.reason,
    leaguemates: otherSides(row).map(names.roster),
    give: sends.filter((s) => s.fromRosterId === mine).map(label),
    get: sends.filter((s) => s.toRosterId === mine).map(label),
    cuts: (record.assessment?.cuts ?? []).map((playerId) =>
      names.asset({ kind: "player", playerId }),
    ),
    cutoff: row.cutoff,
    status: row.status,
    grade: row.grade ?? null,
    values:
      row.get === undefined || row.give === undefined
        ? null
        : { get: row.get, give: row.give },
    detail: row.detail,
  };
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
  config: {
    readonly leagueId: string;
    readonly userId: string;
    readonly managerNames: ReadonlyMap<string, string>;
  },
  rosterId: number | undefined,
  horizon: number | { until: string },
  source: Pick<ValueSource, "asOf" | "table">,
  journal: { now: Date; directory?: string },
  json: boolean,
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
  const tables = new Map<ValueFormat, Promise<ValueTable | undefined>>();
  const seasonsNamed = [];
  let anyNamed = false;
  for (const { league, rows } of groups) {
    const people = await seasonPeople(api, league, config.managerNames);
    const named = [];
    for (const row of rows) {
      const { format } = row.record.market;
      const table =
        tables.get(format) ?? namingValues(source, journal.now, format);
      tables.set(format, table);
      anyNamed ||= namesSomeone(row, people);
      named.push({
        row,
        names: decisionNames(row.record.scope.rosterId, people, await table),
      });
    }
    seasonsNamed.push({ league, named });
  }
  const notes = [
    ...(complete ? [] : [INCOMPLETE]),
    ...(anyNamed ? [LATER_MANAGERS] : []),
  ];
  if (json) {
    const document: ReviewDocument = {
      version: 1,
      reviewedAt: journal.now.toISOString(),
      horizon: typeof horizon === "number" ? { days: horizon } : horizon,
      complete,
      notes,
      rows: seasonsNamed.flatMap(({ league, named }) =>
        named.map(({ row, names }) => documentRow(league.season, row, names)),
      ),
    };
    out(JSON.stringify(document));
    return;
  }
  const count = groups.reduce((sum, { rows }) => sum + rows.length, 0);
  out(
    `Decision review at ${typeof horizon === "number" ? `${String(horizon)} days` : `the end of ${horizon.until} UTC`} · ${String(count)} recorded decision(s)`,
  );
  notes.forEach(out);
  if (!groups.length) renderDecisionReview([]).forEach(out);
  const renewed = groups.some(
    ({ league }) => league.leagueId !== config.leagueId,
  );
  for (const { league, named } of seasonsNamed) {
    if (renewed)
      out(
        league.leagueId === config.leagueId
          ? `Season ${String(league.season ?? "unknown")}, the configured league:`
          : `Season ${String(league.season ?? "unknown")}, saved under an earlier league ID:`,
      );
    for (const { row, names } of named)
      renderDecisionReview([row], names).forEach(out);
  }
}
