/** How saved rounds become talks. Pure: reading and saving live in talk-log.ts. */
import type {
  Mood,
  RoundContent,
  TalkEntry,
  TalkSide,
  Temperature,
} from "./talk-log.ts";
import { assetKey } from "./validity.ts";

/** A round joins a talk, and a talk stays open, within this many days. */
const WINDOW_DAYS = 30;

type RoundEntry = Extract<TalkEntry, { kind: "round" }>;

export interface Round {
  /** The current version's ID: the latest correction's, once corrected. */
  readonly id: string;
  readonly sequence: number;
  readonly loggedAt: string;
  readonly corrected: boolean;
  readonly content: RoundContent;
}
export interface Talk {
  readonly id: string;
  /** The name comes from the newest round. */
  readonly leaguemate: RoundContent["leaguemate"];
  /** By date, then loggedAt, then sequence. */
  readonly rounds: readonly Round[];
}
export interface PackageView {
  readonly items: readonly string[];
  readonly loose: string | null;
}
interface MoodView {
  readonly temperature: Temperature | null;
  readonly said: string | null;
}
export interface RoundView {
  readonly id: string;
  readonly date: string;
  readonly give: PackageView | null;
  readonly get: PackageView | null;
  /** True when the package was carried from an earlier round. */
  readonly carried: boolean;
  readonly you: MoodView;
  readonly them: MoodView;
  readonly ended: RoundContent["ended"] | null;
  readonly corrected: boolean;
}
export interface TalkView {
  readonly id: string;
  readonly leaguemate: string;
  readonly from: string;
  readonly to: string;
  readonly state: "open" | "quiet" | "died" | "offer";
  readonly rounds: readonly RoundView[];
}
/** One saved version of a round, found by its ID. */
export interface FoundRound {
  readonly id: string;
  readonly retracted: boolean;
  /** Absent when only its retraction can be read. */
  readonly saved?: {
    readonly version: RoundEntry;
    readonly current: RoundEntry;
    readonly talkId: string;
  };
}

/** A round with every version of it. */
interface Saved {
  readonly first: RoundEntry;
  current: RoundEntry;
  retracted: boolean;
}

const talkIdOf = (entry: RoundEntry): string => entry.talkId ?? entry.id;

const byTimeLogged = (
  a: Pick<TalkEntry, "loggedAt" | "sequence">,
  b: Pick<TalkEntry, "loggedAt" | "sequence">,
): number =>
  Date.parse(a.loggedAt) - Date.parse(b.loggedAt) || a.sequence - b.sequence;

/**
 * League IDs, newest first, as `leagueSeasons` returns them. New entries always
 * go in the newest league's log. A sequence counts only what could be read, so
 * it can start over there, and only the league says which entry came later.
 */
export type LeagueOrder = readonly string[];

/** Orders entries by when they were logged: league, sequence, then time. */
function byLogOrder(leagues: LeagueOrder) {
  const age = ({ scope }: TalkEntry) => {
    const index = leagues.indexOf(scope.leagueId);
    return index === -1 ? leagues.length : index;
  };
  return (a: TalkEntry, b: TalkEntry): number =>
    age(b) - age(a) || a.sequence - b.sequence || byTimeLogged(a, b);
}

function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / 86_400_000;
}

/** Every readable round under the ID of each of its versions. */
function savedRounds(
  entries: readonly TalkEntry[],
  leagues: LeagueOrder,
): Map<string, Saved> {
  const versions = new Map<string, Saved>();
  const order = byLogOrder(leagues);
  // A correction always has a higher sequence than its target, while a clock
  // set back could put its time first.
  const inSequence = [...entries].sort((a, b) => a.sequence - b.sequence);
  for (const entry of inSequence) {
    if (entry.kind !== "round") continue;
    const target =
      entry.corrects === undefined ? undefined : versions.get(entry.corrects);
    if (target && order(target.current, entry) < 0) target.current = entry;
    versions.set(
      entry.id,
      target ?? { first: entry, current: entry, retracted: false },
    );
  }
  for (const entry of entries) {
    if (entry.kind !== "retraction") continue;
    const target = versions.get(entry.retracts);
    if (target) target.retracted = true;
  }
  return versions;
}

/** Needs the entries of every readable season, in any order. */
export function buildTalks(
  entries: readonly TalkEntry[],
  leagues: LeagueOrder,
): Talk[] {
  const groups = new Map<string, Round[]>();
  for (const saved of new Set(savedRounds(entries, leagues).values())) {
    if (saved.retracted) continue;
    const { first, current } = saved;
    const id = talkIdOf(first);
    const rounds = groups.get(id) ?? [];
    groups.set(id, rounds);
    rounds.push({
      id: current.id,
      sequence: first.sequence,
      loggedAt: first.loggedAt,
      // Also true when the version it replaced cannot be read.
      corrected: current.corrects !== undefined,
      content: current.content,
    });
  }
  return [...groups].flatMap(([id, rounds]) => {
    rounds.sort(
      (a, b) =>
        daysBetween(b.content.date, a.content.date) || byTimeLogged(a, b),
    );
    const newest = rounds.at(-1);
    return newest
      ? [{ id, leaguemate: newest.content.leaguemate, rounds }]
      : [];
  });
}

/** Whether a round of that date belongs to this talk. */
export function fits(talk: Talk, date: string): boolean {
  const before = talk.rounds.filter((r) => r.content.date < date).at(-1);
  return (
    before?.content.ended === undefined &&
    talk.rounds.some(
      (r) => Math.abs(daysBetween(r.content.date, date)) <= WINDOW_DAYS,
    )
  );
}

/** Every saved version whose ID starts with `prefix`. */
export function findRound(
  entries: readonly TalkEntry[],
  prefix: string,
  leagues: LeagueOrder,
): FoundRound[] {
  const versions = savedRounds(entries, leagues);
  const found: FoundRound[] = entries.flatMap((version) => {
    const saved = versions.get(version.id);
    return version.kind === "round" && saved && version.id.startsWith(prefix)
      ? [
          {
            id: version.id,
            retracted: saved.retracted,
            saved: {
              version,
              current: saved.current,
              talkId: talkIdOf(saved.first),
            },
          },
        ]
      : [];
  });
  const unread = new Set(
    entries.flatMap((e) =>
      e.kind === "retraction" &&
      e.retracts.startsWith(prefix) &&
      !versions.has(e.retracts)
        ? [e.retracts]
        : [],
    ),
  );
  return [...found, ...[...unread].map((id) => ({ id, retracted: true }))];
}

/** What a round says, without the labels and names that can change later. */
function meaning(content: RoundContent): string {
  const side = (s: TalkSide | undefined) =>
    s && [s.assets.map((a) => assetKey(a.asset)).sort(), s.loose];
  const mood = (m: Mood | undefined) => [m?.temperature, m?.said];
  const { ended } = content;
  return JSON.stringify([
    content.leaguemate.userId,
    content.date,
    side(content.give),
    side(content.get),
    mood(content.me),
    mood(content.them),
    ended && [ended.as, ended.as === "died" ? ended.reason : null],
  ]);
}

/**
 * The last thing logged with that leaguemate, if it says exactly this.
 * The target's IDs may be prefixes, as typed. "Last" goes by league, then
 * sequence, then time, so neither a clock set back nor a season that could not
 * be read misplaces it.
 */
export function repeatOf(
  entries: readonly TalkEntry[],
  content: RoundContent,
  target: {
    readonly talkId?: string | undefined;
    readonly corrects?: string | undefined;
  },
  leagues: LeagueOrder,
): RoundEntry | undefined {
  const versions = savedRounds(entries, leagues);
  const last = [...entries]
    .sort(byLogOrder(leagues))
    .filter((entry) => {
      const round =
        entry.kind === "round" ? entry : versions.get(entry.retracts)?.first;
      return round?.content.leaguemate.userId === content.leaguemate.userId;
    })
    .at(-1);
  if (
    last?.kind !== "round" ||
    // Two runs at once can give a round and its retraction one sequence.
    versions.get(last.id)?.retracted ||
    meaning(last.content) !== meaning(content)
  )
    return undefined;
  const sameTalk =
    target.talkId === undefined || talkIdOf(last).startsWith(target.talkId);
  const sameTarget =
    target.corrects === undefined
      ? last.corrects === undefined
      : last.corrects?.startsWith(target.corrects) === true;
  return sameTalk && sameTarget ? last : undefined;
}

function viewMood(mood: Mood | undefined): MoodView {
  return { temperature: mood?.temperature ?? null, said: mood?.said ?? null };
}
function viewSide(side: TalkSide | undefined): PackageView | null {
  return side
    ? { items: side.assets.map((a) => a.label), loose: side.loose ?? null }
    : null;
}

function stateOf(last: RoundContent | undefined, today: string) {
  if (last?.ended) return last.ended.as;
  return last && daysBetween(last.date, today) > WINDOW_DAYS ? "quiet" : "open";
}

export function viewTalk(talk: Talk, today: string): TalkView {
  let last: Pick<RoundView, "give" | "get"> | undefined;
  const rounds = talk.rounds.map(({ id, corrected, content }): RoundView => {
    // Naming either side restates the package, so the other is not carried.
    const restated = content.give !== undefined || content.get !== undefined;
    const carried = !restated && last !== undefined;
    if (restated)
      last = { give: viewSide(content.give), get: viewSide(content.get) };
    return {
      id,
      date: content.date,
      give: last?.give ?? null,
      get: last?.get ?? null,
      carried,
      you: viewMood(content.me),
      them: viewMood(content.them),
      ended: content.ended ?? null,
      corrected,
    };
  });
  const newest = talk.rounds.at(-1)?.content;
  return {
    id: talk.id,
    leaguemate: talk.leaguemate.name,
    from: rounds[0]?.date ?? today,
    to: newest?.date ?? today,
    state: stateOf(newest, today),
    rounds,
  };
}
