import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SleeperLeague, SleeperRoster } from "../sleeper/public.ts";
import { UNREADABLE_MATCH } from "../sleeper/public.ts";
import { renderRecon } from "./recon.ts";

// SYNTHETIC: an invented eight-team league in its final regular-season week.
const LABELS = new Map([
  [1, "Foxes"],
  [2, "Owls"],
  [3, "Bears"],
  [4, "Lions"],
  [5, "Hounds"],
  [6, "Ravens"],
  [7, "Comets"],
  [8, "Ants"],
]);
const LEAGUE: SleeperLeague = {
  league_id: "100000000000000001",
  season: "2026",
  status: "in_season",
  total_rosters: 8,
  settings: {
    playoff_teams: 8,
    playoff_week_start: 15,
    divisions: 0,
    playoff_type: 0,
    league_average_match: 0,
  },
  roster_positions: ["QB"],
};
// Foxes v Ants, Owls v Ravens, Bears v Comets, Lions v Hounds.
const MATCHUP = [1, 2, 3, 4, 4, 2, 3, 1];
type Row = readonly [wins: number, ties: number, pointsFor: number];
const STANDINGS: readonly Row[] = [
  [10, 0, 1550],
  [9, 0, 1500],
  [7, 0, 1460],
  [6, 0, 1420],
  [6, 0, 1330],
  [5, 0, 1310],
  [5, 0, 1410],
  [4, 0, 1300],
];
const SCORES = [120, 97.2, 115, 110, 105, 100, 90, 101];

/** The "what flips it" line for the Comets (roster 7), who are losing to the Bears. */
function flip(
  scores: readonly number[],
  standings: readonly Row[] = STANDINGS,
): string {
  const rosters: SleeperRoster[] = standings.map(([wins, ties, fpts], i) => ({
    roster_id: i + 1,
    settings: { wins, ties, losses: 13 - wins - ties, fpts, fpts_decimal: 0 },
  }));
  const lines = renderRecon(
    LEAGUE,
    rosters,
    [],
    7,
    1,
    LABELS,
    scores.map((points, i) => ({
      roster_id: i + 1,
      matchup_id: MATCHUP[i],
      points,
    })),
  );
  return lines.find((line) => line.startsWith("What flips it")) ?? "";
}
const withScore = (roster: number, points: number) =>
  SCORES.map((score, i) => (i === roster - 1 ? points : score));

describe("what flips a projected seed", () => {
  it("starts from standings a real season can produce", () => {
    // 13 weeks of four games: as many wins as losses, 52 of each.
    const wins = STANDINGS.reduce(
      (sum, [won, ties]) => sum + won + ties / 2,
      0,
    );
    assert.equal(wins, (13 * STANDINGS.length) / 2);
  });

  it("names the losing side's winning score", () => {
    assert.match(
      flip(SCORES),
      /for roster 2 \(Owls\) rises by 2\.81 points .* you project as No\. 6 vs roster 3 \(Bears\)\.$/,
    );
  });

  it("finds the flip in a game that is tied right now", () => {
    assert.match(
      flip(withScore(2, 100)),
      /for roster 2 \(Owls\) rises by 0\.01 points .* you project as No\. 6 vs roster 3 \(Bears\)\.$/,
    );
  });

  it("finds a flip that needs only points for, not a win", () => {
    // The Owls lead the Ravens by 40, so the Ravens finish level with the
    // Comets on record and 1.00 behind on points for.
    const standings = STANDINGS.map((row, i): Row =>
      i === 5 ? [5, 0, 1399] : row,
    );
    assert.match(
      flip(withScore(2, 140), standings),
      /for roster 6 \(Ravens\) rises by 1\.01 points .* you project as No\. 7 vs roster 2 \(Owls\)\.$/,
    );
  });

  it("finds a flip that needs only a tie", () => {
    // The Ants are 4-8-1 with more points for than the Comets. A tie with the
    // Foxes, 19 away, puts them level on record and ahead.
    const standings = STANDINGS.map((row, i): Row =>
      i === 7 ? [4, 1, 1450] : row,
    );
    assert.match(
      flip(withScore(2, 60), standings),
      /for roster 8 \(Ants\) rises by 19\.00 points .* you project as No\. 8 vs roster 1 \(Foxes\)\.$/,
    );
  });
});

describe("a matchup listed in the winners bracket", () => {
  const played = (games: number, perGame = 1): SleeperRoster[] =>
    STANDINGS.map(([, , fpts], i) => ({
      roster_id: i + 1,
      settings: {
        wins: i < 4 ? games * perGame : 0,
        losses: i < 4 ? 0 : games * perGame,
        ties: 0,
        fpts,
        fpts_decimal: 0,
      },
    }));
  const FIRST_ROUND = [{ r: 1, m: 1, t1: 1, t2: 8 }];
  const first = (league: SleeperLeague, rosters: SleeperRoster[]) =>
    renderRecon(league, rosters, FIRST_ROUND, 1, 1, LABELS)[0];

  it("is confirmed only once the regular season is finished", () => {
    assert.equal(
      first(LEAGUE, played(14)),
      "Confirmed · roster 8 (Ants) · round 1",
    );
    // Week 6 of 14: Sleeper listing a bracket does not make it final.
    assert.match(
      first(LEAGUE, played(5)) ?? "",
      /^Opponent unavailable · .*regular season/,
    );
    assert.match(
      first({ ...LEAGUE, status: "pre_draft" }, played(14)) ?? "",
      /^Opponent unavailable/,
    );
    // A finished league is finished whatever its standings rows say.
    assert.equal(
      first({ ...LEAGUE, status: "complete" }, played(5)),
      "Confirmed · roster 8 (Ants) · round 1",
    );
  });

  it("counts two results a week in a league that also plays the median", () => {
    const median: SleeperLeague = {
      ...LEAGUE,
      settings: { ...LEAGUE.settings, league_average_match: 1 },
    };
    // 14 results is only week 7 of 14 here.
    assert.match(first(median, played(7, 2)) ?? "", /^Opponent unavailable/);
    assert.equal(
      first(median, played(14, 2)),
      "Confirmed · roster 8 (Ants) · round 1",
    );
  });

  it("does not confirm when it cannot tell whether the season is finished", () => {
    const unreadable: SleeperLeague = {
      ...LEAGUE,
      settings: { playoff_teams: 8 },
    };
    assert.match(first(unreadable, played(14)) ?? "", /^Opponent unavailable/);
    const [one, ...rest] = played(14);
    assert.ok(one);
    assert.match(
      first(LEAGUE, [{ roster_id: one.roster_id }, ...rest]) ?? "",
      /^Opponent unavailable/,
    );
  });

  it("shows the championship game, which Sleeper marks as playing for first place", () => {
    const bracket = [
      { r: 3, m: 7, t1: 1, t2: 2, p: 1 },
      { r: 3, m: 8, t1: 3, t2: 4, p: 3 },
    ];
    assert.equal(
      renderRecon(LEAGUE, played(14), bracket, 1, 3, LABELS)[0],
      "Confirmed · roster 2 (Owls) · round 3",
    );
    // The third-place game is never a title-bracket matchup.
    const third = renderRecon(LEAGUE, played(14), bracket, 3, 3, LABELS);
    assert.match(third[0] ?? "", /^Opponent unavailable · .*placement game/);
    assert.doesNotMatch(third.join("\n"), /Confirmed/);
  });

  it("needs every roster in the league, and a readable playoff start", () => {
    // Only the two teams in the matchup came back: six are unaccounted for.
    assert.match(
      first(LEAGUE, played(14).slice(0, 1).concat(played(14).slice(7))) ?? "",
      /^Opponent unavailable/,
    );
    // A playoff start of week 0 or 1 would need no results at all.
    for (const playoff_week_start of [0, 1, 19]) {
      const odd: SleeperLeague = {
        ...LEAGUE,
        settings: { ...LEAGUE.settings, playoff_week_start },
      };
      assert.match(first(odd, played(0)) ?? "", /^Opponent unavailable/);
      assert.match(first(odd, played(18)) ?? "", /^Opponent unavailable/);
      // Nor is there a regular season to project from.
      assert.match(
        renderRecon(
          odd,
          played(Math.max(0, playoff_week_start - 1)),
          [],
          1,
          1,
        )[0] ?? "",
        /^Opponent unavailable/,
      );
    }
  });

  it("does not confirm an opponent the bracket puts in two games this round", () => {
    const bracket = [
      { r: 3, m: 7, t1: 1, t2: 8, p: 1 },
      { r: 3, m: 8, t1: 8, t2: 3, p: 3 },
    ];
    for (const roster of [1, 8, 3])
      assert.match(
        renderRecon(LEAGUE, played(14), bracket, roster, 3, LABELS)[0] ?? "",
        /^Opponent unavailable/,
      );
  });

  it("always shows the roster number, so a team name cannot pass for another roster", () => {
    const misleading = new Map([[8, "roster 4"]]);
    assert.equal(
      renderRecon(LEAGUE, played(14), FIRST_ROUND, 1, 1, misleading)[0],
      "Confirmed · roster 8 (roster 4) · round 1",
    );
    assert.equal(
      renderRecon(LEAGUE, played(14), FIRST_ROUND, 1, 1)[0],
      "Confirmed · roster 8 · round 1",
    );
  });

  it("does not confirm a game against an opponent who has already lost", () => {
    // Round one: 1 beat 8, 4 beat 5. A round-two row then pairs a winner
    // with a loser. Whichever side asks, that is not a matchup to report.
    const bracket = [
      { r: 1, m: 1, t1: 1, t2: 8, w: 1, l: 8 },
      { r: 1, m: 2, t1: 4, t2: 5, w: 4, l: 5 },
      { r: 2, m: 5, t1: 1, t2: 5 },
    ];
    for (const roster of [1, 5]) {
      const lines = renderRecon(LEAGUE, played(14), bracket, roster, 2, LABELS);
      assert.match(lines[0] ?? "", /^Opponent unavailable/);
      assert.doesNotMatch(lines.join("\n"), /Confirmed|Consolation/);
    }
    // Two winners is a bracket game; two losers is a consolation game.
    const winners = [...bracket.slice(0, 2), { r: 2, m: 5, t1: 1, t2: 4 }];
    assert.equal(
      renderRecon(LEAGUE, played(14), winners, 1, 2, LABELS)[0],
      "Confirmed · roster 4 (Lions) · round 2",
    );
    const losers = [...bracket.slice(0, 2), { r: 2, m: 6, t1: 8, t2: 5 }];
    for (const [roster, other] of [
      [8, "roster 5 (Hounds)"],
      [5, "roster 8 (Ants)"],
    ] as const)
      assert.equal(
        renderRecon(LEAGUE, played(14), losers, roster, 2, LABELS)[0],
        `Consolation game · ${other} · round 2`,
      );
  });

  it("does not confirm a game Sleeper fills from an earlier loss", () => {
    // The earlier results are blank, but the row says where its sides come from.
    const blank = [
      { r: 1, m: 1, t1: 1, t2: 8 },
      { r: 1, m: 2, t1: 4, t2: 5 },
    ];
    const bothLost = [
      ...blank,
      { r: 2, m: 6, t1: 8, t2: 5, t1_from: { l: 1 }, t2_from: { l: 2 } },
    ];
    for (const roster of [8, 5]) {
      const lines = renderRecon(LEAGUE, played(14), bothLost, roster, 2);
      assert.match(lines[0] ?? "", /^Consolation game · /);
      assert.match(lines[1] ?? "", /not a title-bracket matchup/);
    }
    // A winner reference is read as an empty source: only a loss is kept.
    const oneLost = [
      ...blank,
      { r: 2, m: 5, t1: 1, t2: 5, t1_from: {}, t2_from: { l: 2 } },
    ];
    for (const roster of [1, 5])
      assert.match(
        renderRecon(LEAGUE, played(14), oneLost, roster, 2)[0] ?? "",
        /^Opponent unavailable/,
      );
  });

  it("remembers a loss when the roster then wins a consolation game", () => {
    // Round-one results are blank. Round two is filled from their losers,
    // and 8 and 7 win those games. An unmarked round-three row pairing them
    // is still not a title game.
    const bracket = [
      { r: 1, m: 1, t1: 1, t2: 8 },
      { r: 1, m: 2, t1: 4, t2: 5 },
      { r: 1, m: 3, t1: 2, t2: 7 },
      { r: 1, m: 4, t1: 3, t2: 6 },
      { r: 2, m: 7, t1: 8, t2: 5, t1_from: { l: 1 }, t2_from: { l: 2 }, w: 8 },
      { r: 2, m: 8, t1: 7, t2: 6, t1_from: { l: 3 }, t2_from: { l: 4 }, w: 7 },
      { r: 3, m: 11, t1: 8, t2: 7 },
    ];
    for (const roster of [8, 7]) {
      const lines = renderRecon(LEAGUE, played(14), bracket, roster, 3);
      assert.match(lines[0] ?? "", /^Consolation game · /);
      assert.doesNotMatch(lines.join("\n"), /Confirmed/);
    }
    // A loser slot in a later round says nothing about this one.
    const early = renderRecon(LEAGUE, played(14), bracket, 8, 1);
    assert.equal(early[0], "Confirmed · roster 1 · round 1");
  });

  it("declines on a slot source it cannot read, and on one it cannot place", () => {
    const winners = [
      { r: 1, m: 1, t1: 1, t2: 8, w: 1, l: 8 },
      { r: 1, m: 2, t1: 4, t2: 5, w: 4, l: 5 },
    ];
    const unreadable = { l: UNREADABLE_MATCH };
    const malformed = [
      ...winners,
      { r: 2, m: 5, t1: 1, t2: 4, t1_from: unreadable, t2_from: unreadable },
    ];
    for (const roster of [1, 4]) {
      const lines = renderRecon(LEAGUE, played(14), malformed, roster, 2);
      assert.match(lines[0] ?? "", /^Opponent unavailable/);
      assert.doesNotMatch(lines.join("\n"), /Confirmed|Consolation/);
    }
    // Entered through a loser slot, in a game whose round cannot be read.
    const unplaced = [
      ...winners,
      { m: 9, t1: 1, t2: 5, t1_from: { l: 1 } },
      { r: 2, m: 5, t1: 1, t2: 4 },
    ];
    assert.match(
      renderRecon(LEAGUE, played(14), unplaced, 1, 2)[0] ?? "",
      /^Opponent unavailable/,
    );
  });
});
