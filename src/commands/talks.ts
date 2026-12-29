import { readTalkLog, type TalkEntry } from "../analysis/talk-log.ts";
import {
  buildTalks,
  viewTalk,
  type PackageView,
  type Round,
  type RoundView,
  type Talk,
  type TalkView,
} from "../analysis/talks.ts";
import { journalIsEmpty } from "../analysis/journal-storage.ts";
import type { LeagueConfig } from "../config.ts";
import { NetworkError } from "../net.ts";
import type {
  LeagueUser,
  SleeperPublic,
  SleeperRoster,
} from "../sleeper/public.ts";
import { ValueDataError } from "../values/csv.ts";
import { formatForLineup, type ValueTable } from "../values/dynastyprocess.ts";
import type { ValueSource } from "../values/source.ts";
import {
  accountRoster,
  CliError,
  journalError,
  localDate,
  parseAssets,
} from "./input.ts";
import { AmbiguousName, findLeaguemate, safeLabel } from "./names.ts";
import type { TalksOptions } from "./options.ts";
import { leagueSeasons } from "./seasons.ts";

export interface TalksDocument {
  readonly version: 1;
  readonly listedAt: string;
  /** False when earlier seasons could not be read or a file is damaged. */
  readonly complete: boolean;
  readonly problems: readonly string[];
  /** Newest last round first. */
  readonly talks: readonly TalkView[];
}

interface Command {
  readonly api: SleeperPublic;
  readonly config: LeagueConfig;
  readonly source: Pick<ValueSource, "asOf" | "table">;
  readonly journal: { readonly now: Date; readonly directory?: string };
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const PLAYER_ID = /^player:([A-Za-z0-9_-]+)$/i;

/**
 * Saved words and names were typed by other people. They stay on their own
 * line and cannot drive the terminal, while emoji keep their joiners.
 */
function printable(line: string): string {
  return line
    .replace(/\r\n|[\t\n\v\f\r\u0085\u2028\u2029]/gu, " ")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, "");
}

/** "12 Nov", read from the text so that no time zone can move it. */
function day(date: string): string {
  const [, month, dayOfMonth] = date.split("-");
  return `${String(Number(dayOfMonth))} ${MONTHS[Number(month) - 1] ?? ""}`;
}
function span(from: string, to: string): string {
  const year = (date: string) => date.slice(0, 4);
  const end = `${day(to)} ${year(to)}`;
  if (from === to) return end;
  const start =
    year(from) === year(to) ? day(from) : `${day(from)} ${year(from)}`;
  return `${start} to ${end}`;
}
function packageText(side: PackageView | null): string {
  const loose = side?.loose ?? null;
  const parts = [
    ...(side?.items ?? []),
    ...(loose === null ? [] : [`"${loose}"`]),
  ];
  return parts.join(" + ") || "not said";
}
function moodText({ temperature, said }: RoundView["you"]): string {
  const parts = [temperature, said === null ? null : `"${said}"`];
  return parts.filter((part) => part !== null).join(", ") || "not said";
}
function stateText({ state, rounds }: TalkView): string {
  if (state === "quiet") return "went quiet";
  if (state === "offer") return "became an offer";
  const ended = rounds.at(-1)?.ended;
  return ended?.as === "died" ? `died: "${ended.reason}"` : state;
}

export function renderTalk(talk: TalkView): string[] {
  const { id, leaguemate, from, to, rounds } = talk;
  const count = `${String(rounds.length)} ${rounds.length === 1 ? "round" : "rounds"}`;
  const header = `${leaguemate}, ${span(from, to)}, ${count}, ${stateText(talk)} [${id.slice(0, 8)}]`;
  const lines = rounds.flatMap((round) => {
    const { give, get, you, them } = round;
    const said =
      give || get
        ? `you give ${packageText(give)}; you get ${packageText(get)}`
        : "no package said";
    const flags = `${round.corrected ? " (corrected)" : ""}${round.carried ? " (package not restated)" : ""}`;
    return [
      `  ${day(round.date).padEnd(6)}  ${said}${flags}`,
      `          you: ${moodText(you)}    them: ${moodText(them)}`,
    ];
  });
  return [header, ...lines].map(printable);
}

/** Every season's talks, and what could not be read. */
async function loadTalks({ api, config, journal }: Command) {
  const { leagueId, userId } = config;
  const { seasons, complete } = await leagueSeasons(api, leagueId, userId);
  const entries: TalkEntry[] = [];
  const problems = complete
    ? []
    : [
        "Earlier seasons could not be read from Sleeper, so some rounds may be missing. Retry later.",
      ];
  for (const season of seasons) {
    let log;
    try {
      log = readTalkLog({ leagueId: season.leagueId, userId }, journal);
    } catch (e) {
      throw journalError(e);
    }
    entries.push(...log.entries);
    problems.push(
      ...log.damaged.map(
        (id) => `A saved round is damaged and was left out: ${id}.`,
      ),
    );
  }
  const leagues = seasons.map((season) => season.leagueId);
  return {
    talks: buildTalks(entries, leagues),
    problems,
    rosters: seasons[0]?.rosters ?? [],
  };
}

type Filter = (talk: Talk) => boolean;
/** Names compare the way findLeaguemate compares them. */
const folded = (name: string) => safeLabel(name).toLowerCase();

/** A leaguemate by a current name, or by any name saved in a talk. */
async function withLeaguemate(
  { api, config }: Command,
  text: string,
  talks: readonly Talk[],
  rosters: readonly SleeperRoster[],
): Promise<Filter> {
  const wanted = folded(text);
  const userIds = new Set(
    talks.flatMap((talk) =>
      talk.rounds
        .map((round) => round.content.leaguemate)
        .filter((mate) => folded(mate.name) === wanted)
        .map((mate) => mate.userId),
    ),
  );
  let users: LeagueUser[] = [];
  let unread: NetworkError | undefined;
  try {
    users = await api.users(config.leagueId);
  } catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    unread = e;
  }
  try {
    const mine = accountRoster(rosters, config.userId);
    const { managerNames } = config;
    userIds.add(
      findLeaguemate(text, rosters, users, managerNames, mine).userId,
    );
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    // Without the users, "no such name" would be a guess.
    if (userIds.size === 0) throw unread ?? e;
    // Only one saved person can settle which of two was meant.
    if (e instanceof AmbiguousName && userIds.size > 1) throw e;
  }
  return (talk) => userIds.has(talk.leaguemate.userId);
}

async function valueTable({
  api,
  config,
  source,
  journal,
}: Command): Promise<ValueTable> {
  const latest = await source.asOf(journal.now.toISOString());
  if (latest === undefined)
    throw new CliError("The value source has no published snapshots.");
  const league = await api.league(config.leagueId);
  return source.table(latest, formatForLineup(league.roster_positions));
}

/** The players named in a talk, under the labels they were saved with. */
function playersIn({ rounds }: Talk) {
  return rounds
    .flatMap(({ content: { give, get } }) => [
      ...(give?.assets ?? []),
      ...(get?.assets ?? []),
    ])
    .flatMap(({ asset, label }) =>
      asset.kind === "player" ? [{ playerId: asset.playerId, label }] : [],
    );
}

/** A player by ID, by a saved label, or by a name the value table knows. */
async function withPlayer(
  command: Command,
  text: string,
  talks: readonly Talk[],
): Promise<Filter> {
  const typedId = PLAYER_ID.exec(text.trim())?.[1];
  const wanted = folded(text);
  const ids = new Set(
    typedId === undefined
      ? talks
          .flatMap(playersIn)
          .filter((player) => folded(player.label) === wanted)
          .map((player) => player.playerId)
      : [typedId],
  );
  const filter: Filter = (talk) =>
    playersIn(talk).some((player) => ids.has(player.playerId));
  if (typedId !== undefined) return filter;
  let values: ValueTable;
  try {
    values = await valueTable(command);
  } catch (e) {
    const unreadable =
      e instanceof NetworkError ||
      e instanceof ValueDataError ||
      e instanceof CliError;
    if (unreadable && ids.size > 0) return filter;
    throw e;
  }
  const [match, ...more] = values.findByName(text.trim());
  if (match !== undefined && more.length === 0) ids.add(match);
  else if (ids.size === 0 || (more.length > 0 && ids.size > 1)) {
    // Throws the usual refusal for an unknown or ambiguous name.
    parseAssets(text, values, 0);
    throw new CliError("--player names one player.");
  }
  return filter;
}

function lastRound({ rounds }: Talk): Round {
  const last = rounds.at(-1);
  if (!last) throw new Error("A talk has no rounds.");
  return last;
}
function newestFirst(a: Talk, b: Talk): number {
  const x = lastRound(a),
    y = lastRound(b);
  return (
    y.content.date.localeCompare(x.content.date) ||
    Date.parse(y.loggedAt) - Date.parse(x.loggedAt) ||
    y.sequence - x.sequence
  );
}

/** Lists the saved trade talks. */
export async function talks(
  api: SleeperPublic,
  config: LeagueConfig,
  options: TalksOptions,
  source: Pick<ValueSource, "asOf" | "table">,
  journal: { readonly now: Date; readonly directory?: string },
  json: boolean,
  out: (line: string) => void,
): Promise<void> {
  const command: Command = { api, config, source, journal };
  let empty;
  try {
    empty = journalIsEmpty(journal.directory);
  } catch (e) {
    throw journalError(e);
  }
  let problems: readonly string[] = [];
  let saved = 0;
  let listed: TalkView[] = [];
  // With nothing saved there is nothing to ask Sleeper about.
  if (!empty) {
    const log = await loadTalks(command);
    problems = log.problems;
    saved = log.talks.length;
    const filters: Filter[] = [];
    if (options.with !== undefined)
      filters.push(
        await withLeaguemate(command, options.with, log.talks, log.rosters),
      );
    if (options.player !== undefined)
      filters.push(await withPlayer(command, options.player, log.talks));
    const today = localDate(journal.now);
    listed = log.talks
      .filter((talk) => filters.every((filter) => filter(talk)))
      .sort(newestFirst)
      .map((talk) => viewTalk(talk, today))
      .filter((talk) => !options.open || talk.state === "open");
  }
  if (json) {
    const document: TalksDocument = {
      version: 1,
      listedAt: journal.now.toISOString(),
      complete: problems.length === 0,
      problems,
      talks: listed,
    };
    out(JSON.stringify(document));
    return;
  }
  problems.map(printable).forEach(out);
  if (listed.length > 0) listed.flatMap(renderTalk).forEach(out);
  else out(saved === 0 ? "No saved talks." : "No saved talks match.");
}
