import type { DecisionNames, SavedDecision } from "../analysis/journal.ts";
import type { DraftPickAsset } from "../domain/types.ts";
import { NetworkError } from "../net.ts";
import type {
  LeagueUser,
  SleeperPublic,
  SleeperRoster,
} from "../sleeper/public.ts";
import type { ValueTable } from "../values/dynastyprocess.ts";
import { CliError } from "./input.ts";
import type { LeagueSeason } from "./seasons.ts";

export const LATER_MANAGERS =
  "Leaguemate names come from each season's roster list, so a team that changed hands shows its later manager.";

export interface Leaguemate {
  readonly userId: string;
  readonly rosterId: number;
  readonly name: string;
}

/** Sleeper names are typed by strangers and printed to a terminal. */
export function safeLabel(text: string | null | undefined): string {
  // Cut by grapheme, so a long name never ends on half an emoji or flag.
  return Array.from(
    new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
      text?.replace(/\p{C}/gu, "") ?? "",
    ),
    ({ segment }) => segment,
  )
    .slice(0, 80)
    .join("")
    .trim();
}

/** Names are typed by hand, so they compare by their cleaned, lowercase form. */
export const folded = (name: string): string => safeLabel(name).toLowerCase();

const ROSTER_SUFFIX = / \(roster \d+\)$/u;
/** A shown name without the roster that told it apart from an equal one. */
export const plainName = (name: string): string =>
  name.replace(ROSTER_SUFFIX, "");

/**
 * Every managed roster with all the names it goes by, preferred first, and
 * the one to show, which tells equal names apart.
 */
function namedRosters(
  rosters: readonly SleeperRoster[],
  users: readonly LeagueUser[],
  managerNames: ReadonlyMap<string, string>,
) {
  const all = rosters.flatMap((roster) => {
    const userId = roster.owner_id;
    if (!userId) return [];
    const user = users.find((u) => u.user_id === userId);
    const names = [
      managerNames.get(user?.display_name?.toLowerCase() ?? ""),
      user?.display_name,
      user?.metadata?.team_name,
    ]
      .map(safeLabel)
      .filter((name) => name !== "");
    const rosterId = roster.roster_id;
    const plain = names[0] ?? `roster ${String(rosterId)}`;
    return [{ userId, rosterId, names, plain }];
  });
  return all.map((person) => {
    const { rosterId, plain } = person;
    const shared = all.some(
      (other) => other !== person && folded(other.plain) === folded(plain),
    );
    if (!shared) return { ...person, name: plain };
    const name = `${plain} (roster ${String(rosterId)})`;
    // A name copied from a list must find the same person.
    return { ...person, name, names: [...person.names, name] };
  });
}

function preferred({
  userId,
  rosterId,
  name,
}: ReturnType<typeof namedRosters>[number]): Leaguemate {
  return { userId, rosterId, name };
}

/** Every roster with a manager. Name: managerNames, then display name, then team name, then "roster <ID>". Equal names get their roster ID. */
export function leaguemates(
  rosters: readonly SleeperRoster[],
  users: readonly LeagueUser[],
  managerNames: ReadonlyMap<string, string>,
): Leaguemate[] {
  return namedRosters(rosters, users, managerNames).map(preferred);
}

/** A name that fits more than one roster. */
export class AmbiguousName extends CliError {}

/** Case-insensitive exact match on config name, display name, team name or shown name; all digits means a roster ID. */
export function findLeaguemate(
  text: string,
  rosters: readonly SleeperRoster[],
  users: readonly LeagueUser[],
  managerNames: ReadonlyMap<string, string>,
  myRosterId: number,
): Leaguemate {
  // Cleaned like the names, so a joiner or a long name still matches.
  const wanted = folded(text);
  const all = namedRosters(rosters, users, managerNames);
  const byId = /^\d+$/.test(wanted);
  const matches = all.filter((p) =>
    byId
      ? p.rosterId === Number(wanted)
      : p.names.some((name) => folded(name) === wanted),
  );
  const [match, ...more] = matches;
  if (more.length > 0)
    throw new AmbiguousName(
      `That name fits rosters ${matches.map((p) => String(p.rosterId)).join(", ")}. Use the roster ID.`,
    );
  if (!match) {
    if (byId && rosters.some((r) => r.roster_id === Number(wanted)))
      throw new CliError("That roster has no manager.");
    const available = all
      .filter((p) => p.rosterId !== myRosterId)
      .map((p) => `${p.plain} (roster ${String(p.rosterId)})`);
    throw new CliError(
      `No leaguemate matches that. Available: ${available.join(", ")}.`,
    );
  }
  if (match.rosterId === myRosterId)
    throw new CliError("That is your own roster. Name a leaguemate.");
  return preferred(match);
}

export function pickLabel(
  pick: DraftPickAsset,
  myRosterId: number,
  people: readonly Leaguemate[],
): string {
  const { season, round, originalRosterId } = pick;
  const ordinal = `${String(round)}${["st", "nd", "rd"][round - 1] ?? "th"}`;
  const name =
    people.find((p) => p.rosterId === originalRosterId)?.name ??
    `roster ${String(originalRosterId)}`;
  const whose = originalRosterId === myRosterId ? "your own" : `${name}'s`;
  return `${String(season)} ${ordinal} (${whose})`;
}

/** The names in a saved decision, seen by the manager on `rosterId`. */
export function decisionNames(
  rosterId: number,
  people: readonly Leaguemate[],
  values: ValueTable | undefined,
): DecisionNames {
  return {
    roster: (id) =>
      id === rosterId
        ? "You"
        : (people.find((p) => p.rosterId === id)?.name ??
          `roster ${String(id)}`),
    asset: (asset) => {
      if (asset.kind === "draft_pick")
        return pickLabel(asset, rosterId, people);
      const { playerId } = asset;
      // Kickers and defenses have a name but no price.
      const listed = values?.player(playerId) ?? values?.unpriced(playerId);
      return safeLabel(listed?.name) || `player:${playerId}`;
    },
  };
}

export function otherSides({ sides, scope }: SavedDecision): number[] {
  return sides.map((s) => s.rosterId).filter((id) => id !== scope.rosterId);
}

/** Who a saved decision was with, and what you would give and get. */
export function decisionTerms(record: SavedDecision, names: DecisionNames) {
  const mine = record.scope.rosterId;
  const sends = record.sides.flatMap((s) =>
    s.sends.map((send) => ({ ...send, fromRosterId: s.rosterId })),
  );
  const labels = (some: typeof sends) => some.map((s) => names.asset(s.asset));
  return {
    leaguemates: otherSides(record).map(names.roster),
    give: labels(sends.filter((s) => s.fromRosterId === mine)),
    get: labels(sends.filter((s) => s.toRosterId === mine)),
  };
}

/** Users, or [] when Sleeper cannot be read. Other errors still throw. */
export async function readUsers(
  api: SleeperPublic,
  leagueId: string,
): Promise<LeagueUser[]> {
  try {
    return await api.users(leagueId);
  } catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    return [];
  }
}

/** Who was on each roster that season. Only names depend on it. */
export async function seasonPeople(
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
