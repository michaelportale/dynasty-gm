/**
 * Replays `npm run recon` over a league that has no playoff bracket yet.
 *
 * SYNTHETIC: every team, ID and score is invented. The first league follows the
 * shape of Sleeper's responses. The second is generated to hit every points-for
 * tiebreak that decides a playoff seed: see tests/seeding/generate_seeding.py.
 * What only a live run can settle is under "Not yet verified live" in
 * docs/ARCHITECTURE.md.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { main } from "../cli.ts";
import { fakeFetch } from "../testing/fixtures.ts";

interface Season {
  league: { league_id: string; status: string };
  rosters: {
    roster_id: number;
    owner_id: string;
    settings: {
      wins: number;
      losses: number;
      ties: number;
      fpts: number;
      fpts_decimal: number;
    };
  }[];
  state: { week: number; leg: number };
}
type Scores = { roster_id: number; matchup_id: number; points: number }[];
interface Fixture extends Season {
  rosters: (Season["rosters"][number] & {
    starters: string[];
    settings: { division: number };
  })[];
  users: unknown[];
  week14: Scores;
  unfilledBracket: { t1: number | null }[];
}
const read = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../tests/fixtures/${name}`, import.meta.url),
      "utf8",
    ),
  );
const FIXTURE = read("recon-pre-bracket.example.json") as Fixture;
const SEEDING = read("recon-seeding.example.json") as Season & {
  finalWeek: Scores;
  firstRound: { t1: number; t2: number }[];
};
const ROOT = `https://api.sleeper.app/v1/league/${FIXTURE.league.league_id}`;
const STATE = "https://api.sleeper.app/v1/state/nfl";
const WEEK = `${ROOT}/matchups/14`;
/** Roster 5: 7-6 and seventh before week 14, with an empty kicker slot. */
const ME = "700000000000000005";

const dir = mkdtempSync(join(tmpdir(), "recon-replay-"));
after(() => {
  rmSync(dir, { recursive: true, force: true });
});
const config = join(dir, "league.json");
writeFileSync(
  config,
  JSON.stringify({
    leagueId: FIXTURE.league.league_id,
    userId: ME,
    account: "manager_e",
  }),
);

async function replay(over: Record<string, unknown> = {}) {
  const fetch = fakeFetch({
    [ROOT]: FIXTURE.league,
    [`${ROOT}/rosters`]: FIXTURE.rosters,
    [`${ROOT}/users`]: FIXTURE.users,
    [`${ROOT}/winners_bracket`]: [],
    [STATE]: FIXTURE.state,
    [WEEK]: FIXTURE.week14,
    ...over,
  });
  const lines: string[] = [];
  const code = await main(["recon"], {
    env: { DYNASTY_GM_CONFIG: config },
    fetch,
    now: () => new Date("2027-12-13T18:00:00Z"),
    out: (line) => lines.push(line),
  });
  assert.equal(code, 0);
  return { lines, calls: fetch.calls };
}

/** The standings Sleeper would show once the final week is scored. */
const finish = (rosters: Season["rosters"], scores: Scores) =>
  rosters.map((roster) => {
    const mine = scores.find((r) => r.roster_id === roster.roster_id);
    const theirs = scores.find(
      (r) => r.matchup_id === mine?.matchup_id && r !== mine,
    );
    assert.ok(mine && theirs);
    const { settings } = roster;
    const won = mine.points > theirs.points;
    const cents =
      settings.fpts * 100 +
      settings.fpts_decimal +
      Math.round(mine.points * 100);
    return {
      ...roster,
      settings: {
        ...settings,
        wins: settings.wins + (won ? 1 : 0),
        losses: settings.losses + (won ? 0 : 1),
        fpts: Math.floor(cents / 100),
        fpts_decimal: cents % 100,
      },
    };
  });

describe("recon before Sleeper posts a bracket", () => {
  it("replays a season that could have happened", () => {
    const total = (key: "wins" | "losses" | "ties") =>
      FIXTURE.rosters.reduce((sum, { settings }) => sum + settings[key], 0);
    assert.equal(total("wins"), total("losses"));
    assert.equal(total("wins") + total("losses") + total("ties"), 12 * 13);
    // The two live-data shapes that have caught this project out before.
    assert.ok(FIXTURE.rosters.every(({ settings }) => settings.division > 0));
    assert.ok(FIXTURE.rosters.some(({ starters }) => starters.includes("0")));
  });

  it("projects from the final week as it is being scored", async () => {
    const { lines, calls } = await replay();
    // Seventh on 13 weeks alone, which would mean roster 4. This week's
    // win, and roster 3's loss, make it sixth against roster 2.
    assert.equal(
      lines[0],
      "Projected · No. 6 vs No. 3 roster 2 (Team B)",
      lines.join("\n"),
    );
    assert.equal(lines[1], "8–6; 1650.56 PF.");
    assert.match(lines[2] ?? "", /as scored now\. .*not yet official\.$/);
    assert.match(lines[3] ?? "", /^What flips it \(remaining players not/);
    assert.deepEqual(
      calls.toSorted(),
      [
        ROOT,
        `${ROOT}/rosters`,
        `${ROOT}/users`,
        `${ROOT}/winners_bracket`,
        STATE,
        WEEK,
      ].toSorted(),
    );
  });

  it("projects the same matchup from the finished standings, and stops reading scores", async () => {
    for (const status of ["in_season", "post_season"]) {
      const { lines, calls } = await replay({
        [ROOT]: { ...FIXTURE.league, status },
        [`${ROOT}/rosters`]: finish(FIXTURE.rosters, FIXTURE.week14),
      });
      assert.equal(lines[0], "Projected · No. 6 vs No. 3 roster 2 (Team B)");
      assert.match(lines[2] ?? "", /^Based on completed regular-season/);
      assert.ok(!calls.includes(STATE) && !calls.includes(WEEK));
    }
  });

  it("declines while Sleeper's NFL week and the standings disagree", async () => {
    for (const week of [13, 15]) {
      const { lines, calls } = await replay({
        [STATE]: { ...FIXTURE.state, week, leg: week },
      });
      assert.match(lines[0] ?? "", /^Opponent unavailable · Wait for/);
      assert.ok(!calls.includes(WEEK));
    }
  });

  it("declines on a bracket that is listed before its slots are filled", async () => {
    // Whether Sleeper sends this or an empty list before the playoffs is one
    // of the things only a live run can settle. Either way, nothing is guessed.
    assert.ok(FIXTURE.unfilledBracket.every((g) => g.t1 === null));
    const { lines } = await replay({
      [`${ROOT}/winners_bracket`]: FIXTURE.unfilledBracket,
    });
    assert.match(
      lines[0] ?? "",
      /^Opponent unavailable · No resolved winners-bracket matchup/,
    );
  });
});

describe("recon against a season whose first round is known", () => {
  const root = `https://api.sleeper.app/v1/league/${SEEDING.league.league_id}`;
  const pairings = new Map(
    SEEDING.firstRound.flatMap(({ t1, t2 }) => [
      [t1, t2],
      [t2, t1],
    ]),
  );

  /** The opponent recon projects for each roster, or none if it says it is out. */
  async function projections(rosters: Season["rosters"]) {
    const found = new Map<number, number | undefined>();
    for (const { roster_id, owner_id } of SEEDING.rosters) {
      const path = join(dir, `seeding-${String(roster_id)}.json`);
      writeFileSync(
        path,
        JSON.stringify({
          leagueId: SEEDING.league.league_id,
          userId: owner_id,
          account: "manager_e",
        }),
      );
      const lines: string[] = [];
      await main(["recon"], {
        env: { DYNASTY_GM_CONFIG: path },
        fetch: fakeFetch({
          [root]: SEEDING.league,
          [`${root}/rosters`]: rosters,
          [`${root}/users`]: [],
          [`${root}/winners_bracket`]: [],
          [STATE]: SEEDING.state,
          [`${root}/matchups/16`]: SEEDING.finalWeek,
        }),
        out: (line) => lines.push(line),
      });
      const first = lines[0] ?? "";
      const opponent = /^Projected · .* roster (\d+)$/.exec(first)?.[1];
      assert.ok(
        opponent ?? first.startsWith("Projected outside the playoffs"),
        first,
      );
      found.set(roster_id, opponent ? Number(opponent) : undefined);
    }
    return found;
  }
  const expected = new Map(
    SEEDING.rosters.map(({ roster_id }) => [
      roster_id,
      pairings.get(roster_id),
    ]),
  );

  it("names every roster's opponent, or that it missed the playoffs", async () => {
    assert.equal(pairings.size, 8);
    // While the final week is being scored, then from the finished standings.
    assert.deepEqual(await projections(SEEDING.rosters), expected);
    assert.deepEqual(
      await projections(finish(SEEDING.rosters, SEEDING.finalWeek)),
      expected,
    );
  });
});
