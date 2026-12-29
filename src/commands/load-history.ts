/** Loads past talks and decisions for a trade answer, and prints them. */
import {
  NEW_MANAGER,
  type History,
  type HistorySource,
  type Matched,
  type PastDecision,
} from "../analysis/history.ts";
import { journalIsEmpty } from "../analysis/journal-storage.ts";
import {
  readDecisions,
  type ManagerDecision,
  type SavedDecision,
} from "../analysis/journal.ts";
import {
  damagedNote,
  OLD_FORM,
  readTalkLog,
  type TalkEntry,
} from "../analysis/talk-log.ts";
import { buildTalks } from "../analysis/talks.ts";
import { assetKey } from "../analysis/validity.ts";
import type { LeagueConfig } from "../config.ts";
import type {
  SleeperLeague,
  SleeperPublic,
  SleeperRoster,
} from "../sleeper/public.ts";
import type { ValueTable } from "../values/dynastyprocess.ts";
import { accountRoster, fullDay, journalError, localDate } from "./input.ts";
import {
  decisionNames,
  decisionTerms,
  LATER_MANAGERS,
  leaguemates,
  otherSides,
  seasonPeople,
  type Leaguemate,
} from "./names.ts";
import { leagueSeasons, type LeagueSeason } from "./seasons.ts";
import { newestFirst, printable, renderTalk } from "./talks.ts";

const EARLIER_UNREAD =
  "Past talks and decisions from earlier seasons could not be read. Retry later.";

interface HistoryInput {
  readonly api: SleeperPublic;
  readonly config: LeagueConfig;
  /** The configured league and its rosters, already read. */
  readonly league: SleeperLeague;
  readonly rosters: readonly SleeperRoster[];
  readonly values: ValueTable;
  readonly now: Date;
  readonly directory?: string;
}

/** The league chain. Whatever goes wrong, this season can still be read. */
async function readSeasons({
  api,
  config: { leagueId, userId },
  league,
  rosters,
}: HistoryInput): Promise<{ seasons: LeagueSeason[]; complete: boolean }> {
  try {
    return await leagueSeasons(api, leagueId, userId, undefined, {
      league,
      rosters,
    });
  } catch {
    // Not only network errors: closing a failed response can throw its own.
    const rosterIds = [accountRoster(rosters, userId)];
    const season = Number(league.season);
    return {
      seasons: [{ leagueId, season, rosterIds, rosters }],
      complete: false,
    };
  }
}

function pastDecision(
  record: SavedDecision,
  { season, rosters }: LeagueSeason,
  people: readonly Leaguemate[],
  values: ValueTable,
): PastDecision {
  const names = decisionNames(record.scope.rosterId, people, values);
  const ownerOf = (rosterId: number) =>
    rosters?.find((r) => r.roster_id === rosterId)?.owner_id ?? undefined;
  return {
    view: {
      season: season ?? null,
      date: localDate(new Date(record.decidedAt)),
      decision: record.decision,
      reason: record.reason,
      ...decisionTerms(record, names),
    },
    userIds: otherSides(record).flatMap((id) => ownerOf(id) ?? []),
    assets: new Map(
      record.sides.flatMap(({ sends }) =>
        sends.map(({ asset }) => {
          const owner =
            asset.kind === "draft_pick"
              ? ownerOf(asset.originalRosterId)
              : undefined;
          const label = names.asset(asset);
          return [
            assetKey(asset),
            { label, ...(owner !== undefined && { originalUserId: owner }) },
          ] as const;
        }),
      ),
    ),
  };
}

/** One season's decisions, newest first. */
async function seasonDecisions(
  input: HistoryInput,
  season: LeagueSeason,
): Promise<PastDecision[]> {
  const { api, config, values } = input;
  const { userId, managerNames } = config;
  const { leagueId, rosterIds, rosters = [] } = season;
  const records = rosterIds.flatMap((rosterId) =>
    readDecisions({ leagueId, userId, rosterId }, input),
  );
  // Names are the only reason to ask who was in the league.
  if (records.length === 0) return [];
  const people = await seasonPeople(api, season, managerNames).catch(() =>
    leaguemates(rosters, [], managerNames),
  );
  return records
    .reverse()
    .map((record) => pastDecision(record, season, people, values));
}

/**
 * Everything saved that a trade could match. A talk or decision that cannot be
 * read is reported in `reason` and never stops the trade from being evaluated.
 */
export async function loadHistory(input: HistoryInput): Promise<HistorySource> {
  const { config, rosters, now, directory } = input;
  const nothing: HistorySource = {
    status: "ok",
    reason: null,
    today: localDate(now),
    talks: [],
    decisions: [],
    owners: new Map(
      rosters.flatMap(({ roster_id, owner_id }) =>
        owner_id ? [[roster_id, owner_id] as const] : [],
      ),
    ),
  };
  const unavailable = (error: unknown): HistorySource => ({
    ...nothing,
    status: "unavailable",
    reason: `Past talks and decisions could not be read. ${journalError(error).message}`,
  });
  try {
    // With nothing saved there is nothing to ask Sleeper about.
    if (journalIsEmpty(directory)) return nothing;
  } catch (e) {
    return unavailable(e);
  }

  const { seasons, complete } = await readSeasons(input);
  const problems = complete ? [] : [EARLIER_UNREAD];
  const entries: TalkEntry[] = [];
  const decisions: PastDecision[] = [];
  const errors: unknown[] = [];
  for (const season of seasons) {
    const { leagueId } = season;
    const unread = (what: string, error: unknown) => {
      errors.push(error);
      return `Saved ${what} for ${String(season.season ?? "one season")} could not be read, so they are not shown.`;
    };
    try {
      const scope = { leagueId, userId: config.userId };
      const log = readTalkLog(scope, input);
      entries.push(...log.entries);
      problems.push(...log.damaged.map(damagedNote));
    } catch (e) {
      // A later season's log can hold the correction or withdrawal of a round
      // that an earlier one still shows.
      problems.push(`${unread("talks", e)} ${OLD_FORM}`);
    }
    try {
      decisions.push(...(await seasonDecisions(input, season)));
    } catch (e) {
      problems.push(unread("decisions", e));
    }
  }
  // Two reads a season: its talks and its decisions.
  if (errors.length === seasons.length * 2) return unavailable(errors[0]);
  const leagues = seasons.map((season) => season.leagueId);
  return {
    ...nothing,
    ...(problems.length > 0 && {
      status: "partial",
      reason: [...new Set(problems)].join(" "),
    }),
    // Matches of one date keep this order.
    talks: buildTalks(entries, leagues).sort(newestFirst),
    decisions,
  };
}

const DID: Record<ManagerDecision, string> = {
  accept: "accepted",
  pass: "passed",
  hold: "held",
};

function decisionLine(decision: History["decisions"][number]): string {
  const { date, reason, leaguemates: mates, give, get } = decision;
  const side = (items: readonly string[]) => items.join(" + ") || "nothing";
  return `You ${DID[decision.decision]} on ${fullDay(date)} (${mates.join(", ")}): ${side(give)} for ${side(get)}. "${reason}"`;
}

/** The text section for one trade: [] when there is no match and no problem. */
export function renderHistory(history: History): string[] {
  const { reason, talks, decisions, omitted } = history;
  const moved = ({ assets }: Matched) =>
    assets
      .filter((label) => label.endsWith(NEW_MANAGER))
      .map((label) => `  ${label}`);
  const left = (["talks", "decisions"] as const).flatMap((kind) => {
    const count = omitted[kind];
    if (count === 0) return [];
    return [`${String(count)} ${count === 1 ? kind.slice(0, -1) : kind}`];
  });
  const lines = [
    ...(reason === null ? [] : [reason]),
    ...talks.flatMap((talk) => [...renderTalk(talk), ...moved(talk.matched)]),
    ...decisions.flatMap((d) => [decisionLine(d), ...moved(d.matched)]),
    ...(decisions.length > 0 ? [LATER_MANAGERS] : []),
    ...(left.length > 0
      ? [
          `Not shown: ${left.join(" and ")}. \`talks\` and \`review\` list them all.`,
        ]
      : []),
  ];
  if (lines.length === 0) return [];
  return [
    "Past talks and decisions:",
    ...lines.map((line) => `  ${printable(line)}`),
  ];
}
