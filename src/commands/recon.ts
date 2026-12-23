import { UNREADABLE_MATCH } from "../sleeper/public.ts";
import type {
  SleeperLeague,
  SleeperRoster,
  SleeperBracketGame,
  SleeperWeeklyScore,
} from "../sleeper/public.ts";

interface Standing {
  id: number;
  wins: number;
  losses: number;
  ties: number;
  pf: number;
}
type Pair = readonly [Standing, Standing, number, number];

const record = (r: Standing) => 2 * r.wins + r.ties;
function ranks(standings: readonly Standing[], mine: number) {
  const sorted = [...standings].sort(
    (a, b) => record(b) - record(a) || b.pf - a.pf,
  );
  const index = sorted.findIndex((r) => r.id === mine);
  const tied = (row: Standing | undefined) =>
    row !== undefined &&
    sorted.some(
      (r) => r.id !== row.id && record(r) === record(row) && r.pf === row.pf,
    );
  const me = sorted[index];
  const opponent = sorted[7 - index];
  if (!me || tied(me) || (index < 8 && tied(opponent))) return undefined;
  return { index, me, opponent, peer: sorted[index + 1] };
}

function weekPairs(
  standings: readonly Standing[],
  weekly: readonly SleeperWeeklyScore[],
): Pair[] | undefined {
  if (weekly.length !== standings.length) return undefined;
  const seen = new Set<number>();
  const groups = new Map<number, { row: Standing; score: number }[]>();
  for (const score of weekly) {
    const row = standings.find((r) => r.id === score.roster_id);
    const points = score.custom_points ?? score.points;
    if (
      !row ||
      seen.has(row.id) ||
      score.matchup_id == null ||
      points == null ||
      Math.abs(points) > 10000
    )
      return undefined;
    const cents = Math.round(points * 100);
    if (Math.abs(points * 100 - cents) > 0.00001) return undefined;
    seen.add(row.id);
    const group = groups.get(score.matchup_id) ?? [];
    group.push({ row, score: cents });
    groups.set(score.matchup_id, group);
  }
  const pairs: Pair[] = [];
  for (const group of groups.values()) {
    const [a, b] = group;
    if (group.length !== 2 || !a || !b) return undefined;
    pairs.push([a.row, b.row, a.score, b.score]);
  }
  return pairs.some(([, , a, b]) => a !== 0 || b !== 0) ? pairs : undefined;
}

function applyWeek(
  pairs: readonly Pair[],
  swing?: { id: number; delta: number },
): Standing[] {
  const addResult = (row: Standing, points: number, opponent: number) => ({
    id: row.id,
    wins: row.wins + (points > opponent ? 1 : 0),
    losses: row.losses + (points < opponent ? 1 : 0),
    ties: row.ties + (points === opponent ? 1 : 0),
    pf: row.pf + points,
  });
  return pairs.flatMap(([a, b, scoreA, scoreB]) => {
    const pointsA = scoreA + (swing?.id === a.id ? swing.delta : 0);
    const pointsB = scoreB + (swing?.id === b.id ? swing.delta : 0);
    return [addResult(a, pointsA, pointsB), addResult(b, pointsB, pointsA)];
  });
}

/**
 * The smallest rise in one roster's score, every other score held, that
 * changes the projected seed or opponent. A projection can change only where
 * a result changes (a tie, then a win) or where that roster's points for draw
 * level with and then pass another's, so those are the rises tried. A rise
 * that leaves a tie the standings cannot break is not a flip.
 */
function smallestFlip(
  pairs: readonly Pair[],
  mine: number,
  index: number,
  opponentId: number,
) {
  const now = applyWeek(pairs);
  let best:
    | {
        other: Standing;
        delta: number;
        changed: NonNullable<ReturnType<typeof ranks>>;
      }
    | undefined;
  for (const [a, b, scoreA, scoreB] of pairs) {
    for (const [other, behind] of [
      [a, scoreB - scoreA],
      [b, scoreA - scoreB],
    ] as const) {
      const pointsFor = now.find((row) => row.id === other.id)?.pf ?? 0;
      const rises = [
        behind,
        behind + 1,
        ...now.flatMap((row) =>
          row.id === other.id
            ? []
            : [row.pf - pointsFor, row.pf - pointsFor + 1],
        ),
      ]
        .filter((delta) => delta > 0)
        .sort((x, y) => x - y);
      for (const delta of rises) {
        if (best && delta >= best.delta) break;
        const changed = ranks(applyWeek(pairs, { id: other.id, delta }), mine);
        if (
          changed &&
          (changed.index !== index || changed.opponent?.id !== opponentId)
        ) {
          best = { other, delta, changed };
          break;
        }
      }
    }
  }
  return best;
}

export function getLiveWeek(
  league: SleeperLeague,
  rosters: readonly SleeperRoster[],
  bracket: readonly SleeperBracketGame[],
  round: number,
): number | undefined {
  const settings = league.settings;
  const start = settings?.playoff_week_start;
  if (
    round !== 1 ||
    bracket.length ||
    league.status !== "in_season" ||
    !validStart(start) ||
    settings?.playoff_teams !== 8 ||
    (settings.divisions ?? 0) !== 0 ||
    settings.playoff_type !== 0 ||
    settings.league_average_match !== 0 ||
    rosters.length !== league.total_rosters ||
    rosters.length < 8 ||
    new Set(rosters.map((r) => r.roster_id)).size !== rosters.length
  )
    return undefined;
  const complete = rosters.every((r) => {
    const s = r.settings;
    return (
      s?.wins !== undefined &&
      s.losses !== undefined &&
      s.ties !== undefined &&
      s.fpts !== undefined &&
      s.fpts_decimal !== undefined &&
      noDivision(league, s.division) &&
      s.wins + s.losses + s.ties === start - 2
    );
  });
  return complete ? start - 1 : undefined;
}

/**
 * Sleeper can send a division number on every roster of a league that reports
 * 0 divisions, so an explicit league count of 0 settles it. Without that count
 * a roster's division may be real.
 */
const noDivision = (
  league: SleeperLeague,
  division: number | null | undefined,
) => league.settings?.divisions === 0 || (division ?? 0) === 0;

/** Sleeper moves a league from in_season to post_season when its playoffs begin. */
const isPlaying = (league: SleeperLeague) =>
  league.status === "in_season" || league.status === "post_season";

/** A playoff start the regular-season arithmetic can be trusted with. */
const validStart = (start: number | undefined): start is number =>
  start !== undefined && start >= 2 && start <= 18;

/**
 * Whether the regular season is established as finished. Sleeper may list a
 * bracket before then, and a matchup listed early is not final. Every roster
 * in the league must be present with a full set of results. A league that
 * also plays the median records two results a week; when that setting cannot
 * be read, neither can the count, so the answer is no.
 */
function regularSeasonOver(
  league: SleeperLeague,
  rosters: readonly SleeperRoster[],
): boolean {
  if (league.status === "complete") return true;
  const start = league.settings?.playoff_week_start;
  const median = league.settings?.league_average_match;
  if (
    !isPlaying(league) ||
    !validStart(start) ||
    median === undefined ||
    rosters.length !== league.total_rosters
  )
    return false;
  const results = (start - 1) * (median === 0 ? 1 : 2);
  return rosters.every(({ settings: s }) => {
    if (s?.wins === undefined || s.losses === undefined || s.ties === undefined)
      return false;
    return s.wins + s.losses + s.ties >= results;
  });
}

export function renderRecon(
  league: SleeperLeague,
  rosters: readonly SleeperRoster[],
  bracket: readonly SleeperBracketGame[],
  mine: number,
  round: number,
  labels: ReadonlyMap<number, string> = new Map(),
  weekly?: readonly SleeperWeeklyScore[],
): string[] {
  const missing = (reason: string) => [`Opponent unavailable · ${reason}`];
  // The roster number always shows: a team name is free text, and two teams
  // can share one or borrow another's number.
  const label = (id: number) => {
    const name = labels.get(id);
    return `roster ${String(id)}${name === undefined ? "" : ` (${name})`}`;
  };
  const ids = new Set(rosters.map((r) => r.roster_id));
  if (ids.size !== rosters.length || !ids.has(mine))
    return missing("Invalid roster list.");
  const inRound = bracket.filter((g) => g.r === round);
  const plays = (g: SleeperBracketGame) => g.t1 === mine || g.t2 === mine;
  // A game for first place is the championship. Any other placement game
  // (third, fifth) is never a title-bracket matchup.
  if (inRound.some((g) => g.p != null && g.p !== 1 && plays(g)))
    return missing(
      "This roster's game in this round is a placement game, not a title-bracket matchup.",
    );
  const roundGames = inRound.filter((g) => g.p == null || g.p === 1);
  const games = roundGames.filter(plays);
  if (games.length === 1 && games[0]) {
    const game = games[0];
    const opponent = game.t1 === mine ? game.t2 : game.t1;
    if (
      opponent != null &&
      opponent !== mine &&
      ids.has(opponent) &&
      // Counted over the whole round, placement games included: an opponent
      // listed in two games is not a matchup to confirm.
      inRound.filter((g) => g.t1 === opponent || g.t2 === opponent).length ===
        1 &&
      (game.m == null || roundGames.filter((g) => g.m === game.m).length === 1)
    ) {
      if (!regularSeasonOver(league, rosters))
        return missing(
          "Sleeper lists a bracket matchup, but the regular season is not established as finished.",
        );
      const source =
        "Source: Sleeper winners bracket (the matchup row does not report seeds).";
      // The winners bracket also lists the games losers go on to play. A
      // loss counts whether the row names the loser or only another winner.
      const lossesOf = (id: number) =>
        bracket.filter(
          (g) =>
            g.l === id ||
            (g.w != null && g.w !== id && (g.t1 === id || g.t2 === id)),
        );
      const sides = [mine, opponent].map((id) => {
        const losses = lossesOf(id);
        // Every game the roster entered up to this round, with where Sleeper
        // says its slot was filled from. A slot filled from the loser of an
        // earlier game is a loss whether or not that game's result is
        // recorded, and it stays one after the roster wins a later game.
        const entries = bracket.flatMap((g) => {
          const from =
            g.t1 === id ? g.t1_from : g.t2 === id ? g.t2_from : undefined;
          return from?.l == null || (g.r !== undefined && g.r > round)
            ? []
            : [
                {
                  placed: g.r !== undefined,
                  readable: from.l !== UNREADABLE_MATCH,
                },
              ];
        });
        return {
          unreadable:
            losses.some((g) => g.r === undefined) ||
            entries.some((entry) => !entry.placed || !entry.readable),
          lostIn: losses.find((g) => g.r !== undefined && g.r < round)?.r,
          drawn: entries.length > 0,
        };
      });
      // A loss or a slot source that cannot be read or placed in a round
      // may be an earlier elimination: do not guess.
      if (sides.some((side) => side.unreadable))
        return missing(
          "An earlier winners-bracket result for one of these rosters cannot be read.",
        );
      const out = sides.map((side) => side.lostIn !== undefined || side.drawn);
      if (out.every((lost) => !lost))
        return [
          `Confirmed · ${label(opponent)} · round ${String(round)}`,
          source,
        ];
      // One side has lost and the other has not: not a matchup to report
      // from either side.
      if (!out.every((lost) => lost))
        return missing(
          "The bracket pairs a roster that has lost with one that has not.",
        );
      const lostIn = sides[0]?.lostIn;
      return [
        `Consolation game · ${label(opponent)} · round ${String(round)}`,
        lostIn === undefined
          ? "Sleeper filled these slots from earlier losses, so this is not a title-bracket matchup."
          : `You lost in round ${String(lostIn)}, so this is not a title-bracket matchup.`,
        source,
      ];
    }
  }
  if (bracket.length > 0 || round !== 1)
    return missing(
      "No resolved winners-bracket matchup for this roster and round.",
    );
  const config = league.settings;
  if (
    !isPlaying(league) ||
    config?.playoff_teams !== 8 ||
    !validStart(config.playoff_week_start) ||
    (config.divisions ?? 0) !== 0 ||
    config.league_average_match !== 0 ||
    config.playoff_type !== 0 ||
    ids.size !== league.total_rosters ||
    ids.size < 8
  ) {
    return missing(
      "No published bracket and standard eight-team seeding could not be established.",
    );
  }
  const regularWeeks = config.playoff_week_start - 1;
  const isLive =
    weekly !== undefined &&
    getLiveWeek(league, rosters, bracket, round) === regularWeeks;
  const baseline = rosters.flatMap((roster) => {
    const s = roster.settings;
    if (s == null) return [];
    const { wins, losses, ties, fpts, fpts_decimal, division } = s;
    if (
      wins === undefined ||
      losses === undefined ||
      ties === undefined ||
      fpts === undefined ||
      fpts_decimal === undefined ||
      !noDivision(league, division) ||
      wins + losses + ties !== regularWeeks - (isLive ? 1 : 0)
    )
      return [];
    return [
      {
        id: roster.roster_id,
        wins,
        losses,
        ties,
        pf: fpts * 100 + fpts_decimal,
      },
    ];
  });
  if (baseline.length !== rosters.length)
    return missing(
      "Wait for the regular-season standings to finish or for Sleeper to post the bracket.",
    );
  const pairs = isLive ? weekPairs(baseline, weekly) : undefined;
  if (isLive && !pairs)
    return missing("Live regular-season scores are incomplete or ambiguous.");
  const base = ranks(pairs ? applyWeek(pairs) : baseline, mine);
  if (!base)
    return missing(
      "An exact record and points-for tie needs another tiebreaker.",
    );
  const { index, me, opponent, peer } = base;
  if (index >= 8)
    return ["Projected outside the playoffs · not confirmed by Sleeper."];
  if (!opponent) return missing("The relevant seeding rows are missing.");
  const swing = pairs && smallestFlip(pairs, mine, index, opponent.id);
  const rec = `${String(me.wins)}–${String(me.losses)}${me.ties ? `–${String(me.ties)}` : ""}`;
  const rationale =
    peer && record(peer) === record(me)
      ? `${rec}; ${((me.pf - peer.pf) / 100).toFixed(2)} PF ahead of ${label(peer.id)}.`
      : `${rec}; ${(me.pf / 100).toFixed(2)} PF.`;
  return [
    `Projected · No. ${String(index + 1)} vs No. ${String(8 - index)} ${label(opponent.id)}`,
    rationale,
    pairs
      ? "Final regular-season week, as scored now. Based on record, then PF; not yet official."
      : "Based on completed regular-season records, then PF. The official bracket or custom seeding can override this.",
    ...(swing
      ? [
          `What flips it (remaining players not checked): if the score for ${label(swing.other.id)} rises by ${(swing.delta / 100).toFixed(2)} points with all other scores held, ${swing.changed.index < 8 && swing.changed.opponent ? `you project as No. ${String(swing.changed.index + 1)} vs ${label(swing.changed.opponent.id)}.` : "you project outside the playoffs."}`,
        ]
      : []),
  ];
}
