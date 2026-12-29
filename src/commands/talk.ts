import {
  damagedNote,
  readTalkLog,
  saveTalkEntry,
  type NewTalkEntry,
  type RoundContent,
  type TalkEntry,
  type TalkSide,
} from "../analysis/talk-log.ts";
import {
  buildTalks,
  findRound,
  fits,
  repeatOf,
  viewTalk,
  type FoundRound,
  type LeagueOrder,
  type Talk,
  type TalkView,
} from "../analysis/talks.ts";
import {
  assetKey,
  loadProposalInventory,
  resolveOwnership,
  type ProposalInventory,
} from "../analysis/validity.ts";
import type { LeagueConfig } from "../config.ts";
import type { DraftPickAsset } from "../domain/types.ts";
import type { SleeperPublic, SleeperRoster } from "../sleeper/public.ts";
import { formatForLineup } from "../values/dynastyprocess.ts";
import type { ValueSource } from "../values/source.ts";
import {
  accountRoster,
  CliError,
  fullDay,
  journalError,
  localDate,
  parsePackage,
} from "./input.ts";
import {
  decisionNames,
  findLeaguemate,
  leaguemates,
  plainName,
  type Leaguemate,
} from "./names.ts";
import type { TalkOptions } from "./options.ts";
import { leagueSeasons } from "./seasons.ts";

export type TalkResult =
  | {
      readonly version: 1;
      readonly status: "saved" | "already";
      readonly started: boolean;
      readonly roundId: string;
      readonly talk: TalkView | null;
      readonly notes: readonly string[];
    }
  | {
      readonly version: 1;
      readonly status: "failed";
      readonly reason: string;
      readonly candidates: readonly {
        readonly id: string;
        readonly leaguemate: string;
        readonly from: string;
        readonly to: string;
      }[];
    };
type RoundOptions = Exclude<TalkOptions, { retract: string }>;
type Done = Extract<TalkResult, { status: "saved" | "already" }>;

const UNREAD =
  "Earlier seasons could not be read from Sleeper, so this may belong to an older talk. Retry later";
const short = (id: string) => id.slice(0, 8);

/** Nothing was saved, for a reason the manager can act on. */
class Refusal extends Error {
  readonly candidates: readonly Talk[];
  constructor(reason: string, candidates: readonly Talk[] = []) {
    super(reason);
    this.candidates = candidates;
  }
}

/** Every readable entry, and what is damaged where. */
interface Log {
  readonly entries: readonly TalkEntry[];
  readonly leagues: LeagueOrder;
  /** In the configured season's log, where new entries go. */
  readonly damaged: readonly string[];
  readonly notes: readonly string[];
  /** False when earlier seasons could not be read. */
  readonly complete: boolean;
}

interface Command {
  readonly api: SleeperPublic;
  readonly config: LeagueConfig;
  readonly source: Pick<ValueSource, "asOf" | "table">;
  readonly journal: { readonly now: Date; readonly directory?: string };
  readonly today: string;
}

/** Runs one journal step, whose errors must not reveal words or names. */
function stored<T>(step: () => T): T {
  try {
    return step();
  } catch (e) {
    throw new Refusal(journalError(e).message);
  }
}

async function loadLog({ api, config, journal }: Command) {
  const { leagueId, userId } = config;
  const { seasons, complete } = await leagueSeasons(api, leagueId, userId);
  const entries: TalkEntry[] = [];
  const damaged: string[] = [];
  const notes: string[] = [];
  for (const season of seasons) {
    const scope = { leagueId: season.leagueId, userId };
    const log = stored(() => readTalkLog(scope, journal));
    entries.push(...log.entries);
    if (season.leagueId === leagueId) damaged.push(...log.damaged);
    else notes.push(...log.damaged.map(damagedNote));
  }
  const leagues = seasons.map((season) => season.leagueId);
  const log: Log = { entries, leagues, damaged, notes, complete };
  return { log, rosters: seasons[0]?.rosters ?? [] };
}

/** Files one entry under the configured league, unless that log is damaged. */
function append(
  { config, journal }: Command,
  log: Log,
  entry:
    | Pick<
        Extract<NewTalkEntry, { kind: "round" }>,
        "kind" | "content" | "talkId" | "corrects"
      >
    | Pick<
        Extract<NewTalkEntry, { kind: "retraction" }>,
        "kind" | "retracts" | "reason"
      >,
) {
  const { leagueId, userId } = config;
  return stored(() =>
    saveTalkEntry(
      {
        ...entry,
        scope: { leagueId, userId },
        sequence: Math.max(0, ...log.entries.map((e) => e.sequence)) + 1,
        loggedAt: journal.now.toISOString(),
      },
      journal,
    ),
  );
}
function requireSound({ damaged }: Log): void {
  if (damaged.length > 0)
    throw new Refusal(
      `Nothing was saved, because this season's talk log has a damaged file: ${damaged.join(", ")}. New rounds wait until that is fixed.`,
    );
}

/** The one match for an ID the manager gave. */
function only<T>(matches: readonly T[], missing: string): T {
  const [match, ...more] = matches;
  if (match === undefined) throw new Refusal(missing);
  if (more.length > 0)
    throw new Refusal("That ID fits more than one. Give more of it.");
  return match;
}
/** The round an ID names, if it can still be corrected or retracted. */
function currentRound(matches: readonly FoundRound[], log: Log) {
  const { retracted, saved } = only(
    matches,
    log.complete ? "No saved round has that ID." : `${UNREAD}.`,
  );
  if (retracted || !saved)
    throw new Refusal("That round was retracted. Log it as a new round.");
  if (saved.current.id !== saved.version.id)
    throw new Refusal(
      `That round was corrected. Its current ID is ${short(saved.current.id)}.`,
    );
  return saved;
}

/** Names the round by date, so that a wrong ID is noticed. */
function changed(
  status: Done["status"],
  verb: "corrected" | "retracted",
  from: string | undefined,
  to = from,
): string[] {
  // Its own file may be unreadable, and then no date is known.
  if (from === undefined) return [];
  const did =
    status === "already"
      ? `Already ${verb}`
      : verb === "corrected"
        ? "Corrected"
        : "Retracted";
  const moved =
    to === undefined || to === from ? "" : `, now dated ${fullDay(to)}`;
  return [`${did} the round of ${fullDay(from)}${moved}.`];
}

function result(
  { today }: Command,
  status: Done["status"],
  roundId: string,
  talkId: string | undefined,
  { entries, leagues }: Pick<Log, "entries" | "leagues">,
  notes: readonly string[],
  started = false,
): Done {
  const talk = buildTalks(entries, leagues).find((t) => t.id === talkId);
  return {
    version: 1,
    status,
    started,
    roundId,
    talk: talk ? viewTalk(talk, today) : null,
    notes,
  };
}

async function retractRound(
  command: Command,
  { retract, reason }: Extract<TalkOptions, { retract: string }>,
): Promise<Done> {
  const { log } = await loadLog(command);
  const found = findRound(log.entries, retract, log.leagues);
  const [first] = found;
  if (first?.retracted && found.length === 1)
    return result(command, "already", first.id, first.saved?.talkId, log, [
      ...changed("already", "retracted", first.saved?.current.content.date),
      ...log.notes,
    ]);
  requireSound(log);
  const { version, talkId } = currentRound(found, log);
  const { entry, created } = append(command, log, {
    kind: "retraction",
    retracts: version.id,
    reason,
  });
  const status = created ? "saved" : "already";
  return result(
    command,
    status,
    version.id,
    talkId,
    { ...log, entries: [...log.entries, entry] },
    [...changed(status, "retracted", version.content.date), ...log.notes],
  );
}

/** Both sides of the package as saved, and what the manager should check. */
async function readPackage(
  { api, config, source, journal, today }: Command,
  options: RoundOptions,
  date: string,
  rosters: readonly SleeperRoster[],
  people: readonly Leaguemate[],
  mate: Leaguemate,
): Promise<{ sides: Pick<RoundContent, "give" | "get">; notes: string[] }> {
  const { give, get, giveLoose, getLoose } = options;
  if (give === undefined && get === undefined)
    return {
      sides: {
        ...(giveLoose !== undefined && {
          give: { assets: [], loose: giveLoose },
        }),
        ...(getLoose !== undefined && { get: { assets: [], loose: getLoose } }),
      },
      notes: [],
    };
  const league = await api.league(config.leagueId);
  const latest = await source.asOf(journal.now.toISOString());
  if (latest === undefined)
    throw new CliError("The value source has no published snapshots.");
  const values = await source.table(
    latest,
    formatForLineup(league.roster_positions),
  );
  const me = accountRoster(rosters, config.userId);
  const names = decisionNames(me, people, values);
  // Today's rosters say nothing about who held what on an earlier day.
  const inventory: ProposalInventory | undefined =
    date === today
      ? await loadProposalInventory(api, league, rosters)
      : undefined;
  const everyRoster = rosters
    .map(
      ({ roster_id: id }) => `${String(id)} (${plainName(names.roster(id))})`,
    )
    .join(", ");
  const notes: string[] = [];
  const named = new Set<string>();
  /** A pick as typed without its team, such as "2027 2nd". */
  const bareLabel = (pick: DraftPickAsset) =>
    names.asset(pick).replace(/ \(.*$/u, "");

  const heldBy = (sender: number) => (season: number, round: number) => {
    if (!inventory) return undefined;
    const picks = rosters.map((r): DraftPickAsset => ({
      kind: "draft_pick",
      season,
      round,
      originalRosterId: r.roster_id,
    }));
    const owners = picks.map((pick) => resolveOwnership(pick, inventory));
    if (!owners.some((o) => o.status === "unverified"))
      return picks.filter((_, i) => owners[i]?.owner === sender);
    // Saved as loose now, the same command would be a second round once
    // Sleeper answers again.
    if (inventory.unread && picks[0])
      throw new CliError(
        `Could not check who holds "${bareLabel(picks[0])}", because Sleeper's pick data could not be read. Retry later, or name the pick's original team.`,
      );
    return undefined;
  };
  const side = (
    text: string | undefined,
    loose: string | undefined,
    sender: number,
  ): TalkSide | undefined => {
    if (text === undefined)
      return loose === undefined ? undefined : { assets: [], loose };
    const { assets, vague, assumed } = parsePackage(
      text,
      values,
      sender,
      heldBy(sender),
    );
    for (const asset of assets) {
      if (
        asset.kind === "draft_pick" &&
        !rosters.some((r) => r.roster_id === asset.originalRosterId)
      )
        throw new CliError(
          `No roster ${String(asset.originalRosterId)} is in this league, so no pick comes from it. The rosters are ${everyRoster}.`,
        );
      const key = assetKey(asset);
      if (named.has(key))
        throw new CliError(
          `${names.asset(asset)} is named twice. Name each player and pick once.`,
        );
      named.add(key);
      // The label is the ID when the source has no name. That is normal for an
      // unranked player, and a roster shows that the ID is real.
      if (
        asset.kind === "player" &&
        names.asset(asset) === key &&
        !rosters.some((r) => r.players?.includes(asset.playerId))
      )
        notes.push(
          `The value source has no name for ${key}, so it was saved by ID. Check the ID.`,
        );
    }
    for (const pick of assumed)
      notes.push(
        `Took "${bareLabel(pick)}" as ${names.asset(pick)}, from roster ${String(pick.originalRosterId)}.`,
      );
    for (const typed of new Set(vague))
      notes.push(
        `Saved "${typed}" as said, because it is not clear which pick it is. To save it exactly, correct this round with "${typed} from roster <ID>": yours is roster ${String(me)}, ${plainName(mate.name)}'s is roster ${String(mate.rosterId)}.`,
      );
    for (const asset of inventory ? assets : []) {
      const { status, owner } = resolveOwnership(asset, inventory ?? {});
      if (status === "unverified")
        notes.push(`Could not check who holds ${names.asset(asset)} now.`);
      else if (owner !== sender)
        notes.push(
          `${names.asset(asset)} is not on that side's roster now. Check the name.`,
        );
    }
    const words = [...vague, ...(loose === undefined ? [] : [loose])];
    return {
      assets: assets.map((asset) => {
        const origin =
          asset.kind === "draft_pick"
            ? rosters.find((r) => r.roster_id === asset.originalRosterId)
                ?.owner_id
            : undefined;
        return {
          asset,
          label: names.asset(asset),
          ...(origin && { originalUserId: origin }),
        };
      }),
      ...(words.length > 0 && { loose: words.join("; ") }),
    };
  };
  const gives = side(give, giveLoose, me);
  const gets = side(get, getLoose, mate.rosterId);
  return {
    sides: { ...(gives && { give: gives }), ...(gets && { get: gets }) },
    notes,
  };
}

/** Which saved talk a round belongs to, or null to start one. */
function placeRound(
  { talk, corrects, fresh }: RoundOptions,
  content: RoundContent,
  log: Log,
): { talkId: string | null; corrects?: string } {
  const { userId } = content.leaguemate;
  if (corrects !== undefined) {
    const { version, talkId } = currentRound(
      findRound(log.entries, corrects, log.leagues),
      log,
    );
    if (version.content.leaguemate.userId !== userId)
      throw new Refusal(
        "That round is with another leaguemate. Retract it and log it again.",
      );
    return { talkId, corrects: version.id };
  }
  const talks = buildTalks(log.entries, log.leagues);
  if (talk !== undefined) {
    const named = only(
      talks.filter((t) => t.id.startsWith(talk)),
      log.complete ? "No saved talk has that ID." : `${UNREAD}, or use --new.`,
    );
    if (named.leaguemate.userId !== userId)
      throw new Refusal("That talk is with another leaguemate.");
    return { talkId: named.id };
  }
  if (fresh) return { talkId: null };
  const fitting = talks.filter(
    (t) => t.leaguemate.userId === userId && fits(t, content.date),
  );
  if (fitting.length > 1)
    throw new Refusal(
      "Several talks fit that date. Name one with --talk <ID>, or use --new.",
      fitting,
    );
  const [match] = fitting;
  // Starting one now could split a talk that began in an unread season.
  if (!match && !log.complete) throw new Refusal(`${UNREAD}, or use --new.`);
  return { talkId: match?.id ?? null };
}

async function logRound(
  command: Command,
  options: RoundOptions,
): Promise<Done> {
  const { api, config, today } = command;
  if (options.on !== undefined && options.on > today)
    throw new CliError("--on cannot be after today.");
  const { log, rosters } = await loadLog(command);
  // Unlike review, a round is kept under the name read here, so it must be real.
  const users = await api.users(config.leagueId);
  const { managerNames } = config;
  const mate = findLeaguemate(
    options.with,
    rosters,
    users,
    managerNames,
    accountRoster(rosters, config.userId),
  );
  // A correction keeps the date of the round it replaces.
  const [target] =
    options.corrects === undefined
      ? []
      : findRound(log.entries, options.corrects, log.leagues);
  const date = options.on ?? target?.saved?.version.content.date ?? today;
  const { sides, notes: checks } = await readPackage(
    command,
    options,
    date,
    rosters,
    leaguemates(rosters, users, managerNames),
    mate,
  );
  const content: RoundContent = {
    leaguemate: { userId: mate.userId, name: mate.name },
    date,
    ...sides,
    ...(options.me && { me: options.me }),
    ...(options.them && { them: options.them }),
    ...(options.ended && { ended: options.ended }),
  };
  const notes = [...checks, ...log.notes];
  /** Says first which round was corrected, by the date it had until then. */
  const withChange = (status: Done["status"], corrects: string | undefined) => {
    const old = log.entries.find((e) => e.id === corrects);
    return old?.kind === "round"
      ? [...changed(status, "corrected", old.content.date, date), ...notes]
      : notes;
  };
  const repeat = repeatOf(
    log.entries,
    content,
    {
      talkId: options.talk,
      corrects: options.corrects,
    },
    log.leagues,
  );
  if (repeat)
    return result(
      command,
      "already",
      repeat.id,
      repeat.talkId ?? repeat.id,
      log,
      withChange("already", repeat.corrects),
    );
  requireSound(log);
  const place = placeRound(options, content, log);
  const { entry, created } = append(command, log, {
    kind: "round",
    content,
    ...place,
  });
  const status = created ? "saved" : "already";
  return result(
    command,
    status,
    entry.id,
    place.talkId ?? entry.id,
    { ...log, entries: [...log.entries, entry] },
    withChange(status, place.corrects),
    created && place.talkId === null,
  );
}

function summary(done: Done, options: TalkOptions): string {
  const { status, started, talk } = done;
  const count = talk?.rounds.length ?? 0;
  const rounds = `${String(count)} ${count === 1 ? "round" : "rounds"}`;
  const named = talk ? `talk with ${talk.leaguemate} (${short(talk.id)})` : "";
  if (options.retract !== undefined) {
    const left = talk
      ? `Your ${named} has ${rounds}.`
      : "No rounds are left in that talk.";
    return `${status === "saved" ? "Saved. Retracted the round" : "Already retracted"}. ${left}`;
  }
  if (status === "already") return `Already saved in your ${named}, ${rounds}.`;
  if (started) return `Saved. Started a ${named}.`;
  return options.corrects === undefined
    ? `Saved. Added to your ${named}, ${rounds}.`
    : `Saved. Corrected your ${named}, ${rounds}.`;
}

/** Saves one round of a trade talk, or withdraws one. Returns the exit code. */
export async function talk(
  api: SleeperPublic,
  config: LeagueConfig,
  options: TalkOptions,
  source: Pick<ValueSource, "asOf" | "table">,
  journal: { readonly now: Date; readonly directory?: string },
  json: boolean,
  out: (line: string) => void,
): Promise<number> {
  const today = localDate(journal.now);
  const command: Command = { api, config, source, journal, today };
  try {
    const done = await (options.retract === undefined
      ? logRound(command, options)
      : retractRound(command, options));
    if (json) out(JSON.stringify(done satisfies TalkResult));
    else [summary(done, options), ...done.notes].forEach(out);
    return 0;
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    const candidates = e.candidates.map((t) => {
      const { id, leaguemate, from, to } = viewTalk(t, today);
      return { id, leaguemate, from, to };
    });
    const failed: TalkResult = {
      version: 1,
      status: "failed",
      reason: e.message,
      candidates,
    };
    if (json) out(JSON.stringify(failed));
    else
      [
        failed.reason,
        ...candidates.map(
          (c) => `  ${short(c.id)}  ${c.leaguemate}, ${c.from} to ${c.to}`,
        ),
      ].forEach(out);
    return 1;
  }
}
