/**
 * What a trade does to the points a roster can start in a week, using each
 * player's average in the league's own scoring.
 */
import type { SleeperLeague, SleeperPublic } from "../sleeper/public.ts";
import { SLOT_ELIGIBILITY } from "./lineup.ts";
import { solveRedraftLineup } from "./redraft-lineup.ts";

export const MIN_GAMES = 4;
const LAST_WEEK = 17;
const BENCH = ["BN", "IR", "RES", "TAXI"];

export interface PlayerPoints {
  readonly games: number;
  readonly average: number;
}
export interface SeasonPoints {
  readonly season: number;
  readonly weeks: number;
  readonly byPlayer: ReadonlyMap<string, PlayerPoints>;
}

async function readSeason(
  api: SleeperPublic,
  league: SleeperLeague,
  lastWeek: number,
): Promise<SeasonPoints | undefined> {
  const scores = await Promise.all(
    Array.from({ length: lastWeek }, (_, i) =>
      api.weekScores(league.league_id, i + 1),
    ),
  );
  const totals = new Map<string, { games: number; total: number }>();
  let weeks = 0;
  for (const rows of scores) {
    let scored = false;
    for (const row of rows) {
      for (const [id, points] of Object.entries(row.players_points ?? {})) {
        // Sleeper sends 0 for a bye or an absence too, so it is not a game.
        if (!points) continue;
        const sum = totals.get(id) ?? { games: 0, total: 0 };
        totals.set(id, { games: sum.games + 1, total: sum.total + points });
        scored = true;
      }
    }
    if (scored) weeks += 1;
  }
  if (!weeks) return undefined;
  return {
    season: Number(league.season),
    weeks,
    byPlayer: new Map(
      [...totals].map(([id, { games, total }]) => [
        id,
        { games, average: total / games },
      ]),
    ),
  };
}

/**
 * This season's completed weeks, or last season's until MIN_GAMES are scored:
 * before then no player could have enough games to be compared.
 */
export async function loadSeasonPoints(
  api: SleeperPublic,
  league: SleeperLeague,
): Promise<SeasonPoints | undefined> {
  const state = await api.regularWeekState();
  // A week still being played would count a part score as a whole game. The
  // previous league can be the one in play once next season's league exists.
  const read = (from: SleeperLeague) =>
    readSeason(
      api,
      from,
      state.season_type === "regular" && state.season === from.season
        ? Math.min(LAST_WEEK, Math.max(0, state.week - 1))
        : LAST_WEEK,
    );
  const current = await read(league);
  const previous = league.previous_league_id;
  // Sleeper marks a first-year league with "0" as well as with nothing.
  if ((current?.weeks ?? 0) >= MIN_GAMES || !previous || previous === "0")
    return current;
  const earlier = await read(await api.league(previous));
  return earlier ?? current;
}

export type PointsChange =
  | {
      readonly status: "ok";
      readonly season: number;
      readonly before: number;
      readonly after: number;
      readonly change: number;
      readonly leftOut: readonly string[];
    }
  | {
      readonly status: "unavailable";
      readonly reason: string;
      readonly missing: readonly string[];
    };

function unavailable(
  reason: string,
  missing: readonly string[] = [],
): PointsChange {
  return { status: "unavailable", reason, missing };
}

export function comparePoints({
  points,
  rosterPositions,
  players,
  give,
  receive,
  cuts,
  position,
}: {
  points: SeasonPoints | undefined;
  rosterPositions: readonly string[];
  players: readonly string[];
  give: readonly string[];
  receive: readonly string[];
  cuts: readonly string[];
  position: (id: string) => string | undefined;
}): PointsChange {
  if (!points)
    return unavailable(
      "No weekly points in this league's current or previous season.",
    );
  const starting = rosterPositions.filter((type) => !BENCH.includes(type));
  const unsupported = starting.filter(
    (type) => !Object.hasOwn(SLOT_ELIGIBILITY, type),
  );
  if (unsupported.length)
    return unavailable(
      `Unsupported starting slot ${[...new Set(unsupported)].join(", ")}.`,
    );
  const slots = starting.map((type, i) => ({
    id: String(i),
    positions: SLOT_ELIGIBILITY[type] ?? [],
    currentPlayerId: null,
  }));
  if (!slots.length || slots.length > 12)
    return unavailable("Weekly points need 1 to 12 starting slots.");

  const listed = (id: string) => position(id)?.trim().toUpperCase();
  const usable = (id: string) =>
    Boolean(listed(id)) && (points.byPlayer.get(id)?.games ?? 0) >= MIN_GAMES;
  const moved = [...new Set([...give, ...receive, ...cuts])];
  const missing = moved.filter((id) => !usable(id));
  if (missing.length) {
    const season = String(points.season);
    return unavailable(
      [
        ...(missing.some((id) => !listed(id))
          ? [
              `A traded or cut player has no known position, so points from the ${season} season cannot be compared.`,
            ]
          : []),
        ...(missing.some((id) => listed(id))
          ? [
              `A traded or cut player has fewer than ${String(MIN_GAMES)} games in the ${season} season.`,
            ]
          : []),
      ].join(" "),
      missing,
    );
  }
  const roster = [...new Set(players)];
  const leftOut = roster.filter((id) => !usable(id));
  const outgoing = new Set([...give, ...cuts]);
  const after = new Set([
    ...roster.filter((id) => !outgoing.has(id)),
    ...receive,
  ]);

  function best(ids: readonly string[]) {
    return solveRedraftLineup({
      // The solver's only format name; the averages already carry the
      // league's scoring, and there is no clock or lock to model.
      format: "redraft_full_ppr",
      asOfMs: 0,
      slots,
      players: ids.map((id) => ({
        id,
        positions: [listed(id) ?? ""],
        availability: "available",
        lock: "open",
        projection: {
          points: points?.byPlayer.get(id)?.average ?? 0,
          observedAtMs: 0,
        },
      })),
    });
  }

  const sides = [roster, [...after]].map((ids) => ids.filter(usable));
  if (sides.some((ids) => ids.length > 64))
    return unavailable("Weekly points can weigh at most 64 players.");
  const before = best(sides[0] ?? []);
  const traded = best(sides[1] ?? []);
  // The solver words its reasons for a live lineup call, which this is not.
  if (before.status !== "ok" || traded.status !== "ok")
    return unavailable(
      "Weekly points could not set a starting lineup: no rostered player with enough games fits a starting slot.",
    );
  return {
    status: "ok",
    season: points.season,
    before: before.optimalPoints,
    after: traded.optimalPoints,
    change: Number((traded.optimalPoints - before.optimalPoints).toFixed(6)),
    leftOut,
  };
}
