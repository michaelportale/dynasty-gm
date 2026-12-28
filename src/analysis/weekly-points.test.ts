/** SYNTHETIC: invented league IDs, player IDs, seasons and points. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { NetworkError } from "../net.ts";
import { SleeperPublic, type SleeperLeague } from "../sleeper/public.ts";
import { fakeFetch } from "../testing/fixtures.ts";
import {
  comparePoints,
  loadSeasonPoints,
  type SeasonPoints,
} from "./weekly-points.ts";

const ROOT = "https://api.sleeper.app/v1";

function league(id: string, season: string, previous?: string): SleeperLeague {
  return {
    league_id: id,
    season,
    previous_league_id: previous,
    status: "in_season",
    total_rosters: 2,
    roster_positions: ["RB", "WR", "BN"],
  };
}

type Week = Readonly<Record<string, number>>;

/** Weeks 1 to 17; a week not listed has nobody scoring. */
function weeks(id: string, scored: readonly Week[]) {
  return Object.fromEntries(
    Array.from({ length: 17 }, (_, i) => [
      `${ROOT}/league/${id}/matchups/${String(i + 1)}`,
      [{ roster_id: 1, matchup_id: 1, players_points: scored[i] ?? {} }],
    ]),
  );
}

function state(season: string, week: number, type = "regular") {
  return {
    [`${ROOT}/state/nfl`]: { season, week, leg: week, season_type: type },
  };
}

function season(averages: Week, games: Week = {}): SeasonPoints {
  return {
    season: 2030,
    weeks: 17,
    byPlayer: new Map(
      Object.entries(averages).map(([id, average]) => [
        id,
        { games: games[id] ?? 8, average },
      ]),
    ),
  };
}

const POSITIONS: Readonly<Record<string, string>> = {
  r1: "RB",
  r2: "RB",
  w1: "WR",
  w2: "WR",
};

function compare(
  input: Partial<Parameters<typeof comparePoints>[0]> & {
    points: SeasonPoints | undefined;
  },
) {
  return comparePoints({
    rosterPositions: ["RB", "WR", "BN"],
    players: ["r1", "w1"],
    give: [],
    receive: [],
    cuts: [],
    position: (id) => POSITIONS[id],
    ...input,
  });
}

describe("loadSeasonPoints", () => {
  it("averages only weeks with points", async () => {
    const api = new SleeperPublic(
      fakeFetch({
        ...state("2031", 0, "off"),
        ...weeks("100", [{ r1: 10 }, { r1: 0 }, { r1: 20 }]),
      }),
    );
    const points = await loadSeasonPoints(api, league("100", "2030"));
    assert.deepEqual(points?.byPlayer.get("r1"), { games: 2, average: 15 });
  });

  it("reads players from every roster and survives odd values", async () => {
    const routes = {
      ...state("2031", 0, "off"),
      ...weeks("100", []),
      [`${ROOT}/league/100/matchups/1`]: [
        { roster_id: 1, players_points: { r1: 10, w1: null } },
        { roster_id: 2, players_points: { r2: -2 } },
        { roster_id: 3, players_points: "odd" },
        { roster_id: 4 },
      ],
    };
    const points = await loadSeasonPoints(
      new SleeperPublic(fakeFetch(routes)),
      league("100", "2030"),
    );
    assert.deepEqual([...(points?.byPlayer.keys() ?? [])], ["r1", "r2"]);
  });

  it("ignores the week in progress", async () => {
    const api = new SleeperPublic(
      fakeFetch({
        ...state("2030", 3),
        ...weeks("100", [{ r1: 10 }, { r1: 20 }, { r1: 99 }]),
      }),
    );
    const points = await loadSeasonPoints(api, league("100", "2030"));
    assert.equal(points?.weeks, 2);
    assert.deepEqual(points.byPlayer.get("r1"), { games: 2, average: 15 });
  });

  it("uses the previous season before any games are played", async () => {
    const api = new SleeperPublic(
      fakeFetch({
        ...state("2031", 1),
        ...weeks("200", []),
        [`${ROOT}/league/100`]: league("100", "2030"),
        ...weeks("100", [{ r1: 12 }]),
      }),
    );
    const points = await loadSeasonPoints(api, league("200", "2031", "100"));
    assert.equal(points?.season, 2030);
    assert.equal(points.byPlayer.get("r1")?.average, 12);
  });

  it("ignores the week in progress in the previous league too", async () => {
    // Next season's league can exist while this season is still being played.
    const points = await loadSeasonPoints(
      new SleeperPublic(
        fakeFetch({
          ...state("2030", 3),
          ...weeks("200", []),
          [`${ROOT}/league/100`]: league("100", "2030"),
          ...weeks("100", [{ r1: 10 }, { r1: 20 }, { r1: 99 }]),
        }),
      ),
      league("200", "2031", "100"),
    );
    assert.equal(points?.season, 2030);
    assert.equal(points.weeks, 2);
    assert.deepEqual(points.byPlayer.get("r1"), { games: 2, average: 15 });
  });

  it("uses the previous season until four weeks are scored", async () => {
    const routes = (scored: number) => ({
      ...state("2031", scored + 1),
      ...weeks(
        "200",
        Array.from({ length: scored }, () => ({ r1: 30 })),
      ),
      [`${ROOT}/league/100`]: league("100", "2030"),
      ...weeks("100", [{ r1: 12 }]),
    });
    const load = (scored: number) =>
      loadSeasonPoints(
        new SleeperPublic(fakeFetch(routes(scored))),
        league("200", "2031", "100"),
      );
    assert.equal((await load(3))?.season, 2030);
    const current = await load(4);
    assert.equal(current?.season, 2031);
    assert.equal(current.byPlayer.get("r1")?.average, 30);
  });

  it("keeps a short current season when there is nothing better", async () => {
    const routes = {
      ...state("2031", 2),
      ...weeks("200", [{ r1: 30 }]),
      [`${ROOT}/league/100`]: league("100", "2030"),
      ...weeks("100", []),
    };
    for (const previous of [undefined, "0", "100"]) {
      const points = await loadSeasonPoints(
        new SleeperPublic(fakeFetch(routes)),
        league("200", "2031", previous),
      );
      assert.equal(points?.season, 2031, String(previous));
      assert.equal(points.weeks, 1);
    }
  });

  it("keeps a row's other points when one value is unreadable", async () => {
    const points = await loadSeasonPoints(
      new SleeperPublic(
        fakeFetch({
          ...state("2031", 0, "off"),
          ...weeks("100", []),
          [`${ROOT}/league/100/matchups/1`]: [
            { roster_id: 1, players_points: { r1: "10", r2: 7, w1: {} } },
          ],
        }),
      ),
      league("100", "2030"),
    );
    assert.deepEqual([...(points?.byPlayer.keys() ?? [])], ["r2"]);
  });

  it("rejects when a week cannot be read", async () => {
    const api = new SleeperPublic(fakeFetch(state("2031", 0, "off")));
    await assert.rejects(
      loadSeasonPoints(api, league("100", "2030")),
      NetworkError,
    );
  });

  it("goes back one season only", async () => {
    const fetch = fakeFetch({
      ...state("2031", 0, "off"),
      ...weeks("200", []),
      [`${ROOT}/league/100`]: league("100", "2030", "50"),
      ...weeks("100", []),
    });
    const api = new SleeperPublic(fetch);
    assert.equal(
      await loadSeasonPoints(api, league("200", "2031", "100")),
      undefined,
    );
    assert.equal(fetch.calls.includes(`${ROOT}/league/50`), false);
  });

  it("treats a previous league of 0 as none", async () => {
    const api = new SleeperPublic(
      fakeFetch({ ...state("2031", 0, "off"), ...weeks("200", []) }),
    );
    assert.equal(
      await loadSeasonPoints(api, league("200", "2031", "0")),
      undefined,
    );
  });
});

describe("comparePoints", () => {
  it("shows a star for two starters losing points", () => {
    assert.deepEqual(
      compare({
        points: season({ r1: 20, w1: 10, r2: 11, w2: 9 }),
        give: ["r1"],
        receive: ["r2", "w2"],
      }),
      {
        status: "ok",
        season: 2030,
        before: 30,
        after: 21,
        change: -9,
        leftOut: [],
      },
    );
  });

  it("lets a player outside the best lineup replace a cut starter", () => {
    const result = compare({
      points: season({ r1: 20, r2: 15, w1: 10 }),
      players: ["r1", "w1", "r2"],
      cuts: ["r1"],
    });
    assert.equal(result.status === "ok" && result.after, 25);
  });

  it("gives no change when a traded player has 3 games", () => {
    const result = compare({
      points: season({ r1: 20, w1: 10, r2: 11 }, { r2: 3 }),
      give: ["r1"],
      receive: ["r2"],
    });
    assert.equal(result.status, "unavailable");
    assert.deepEqual(result.missing, ["r2"]);
    assert.equal(
      result.reason,
      "A traded or cut player has fewer than 4 games in the 2030 season.",
    );
  });

  it("separates an unknown position from too few games", () => {
    const reason = (give: string[], receive: string[]) => {
      const result = compare({
        points: season({ r1: 20, w1: 10, r2: 11, x1: 5 }, { r2: 3 }),
        give,
        receive,
      });
      assert.ok(result.status === "unavailable");
      return result.reason;
    };
    const position =
      "A traded or cut player has no known position, so points from the 2030 season cannot be compared.";
    assert.equal(reason(["r1"], ["x1"]), position);
    assert.equal(
      reason(["r1"], ["x1", "r2"]),
      `${position} A traded or cut player has fewer than 4 games in the 2030 season.`,
    );
  });

  it("counts a traded player with exactly 4 games", () => {
    const result = compare({
      points: season({ r1: 20, w1: 10, r2: 11 }, { r2: 4 }),
      give: ["r1"],
      receive: ["r2"],
    });
    assert.equal(result.status === "ok" && result.after, 21);
  });

  it("ignores IR and taxi slots", () => {
    const result = compare({
      points: season({ r1: 20, w1: 10 }),
      rosterPositions: ["RB", "WR", "BN", "IR", "TAXI"],
    });
    assert.equal(result.status === "ok" && result.before, 30);
  });

  it("says in its own words that no lineup could be set", () => {
    const result = compare({
      points: season({ r1: 20, w1: 10 }),
      rosterPositions: ["QB"],
    });
    assert.deepEqual(result, {
      status: "unavailable",
      reason:
        "Weekly points could not set a starting lineup: no rostered player with enough games fits a starting slot.",
      missing: [],
    });
  });

  it("gives no change when a traded or cut player has no position", () => {
    const result = compare({
      points: season({ r1: 20, w1: 10, x1: 5, x2: 6 }),
      players: ["r1", "w1", "x1"],
      receive: ["x2"],
      cuts: ["x1"],
    });
    assert.deepEqual(result.status === "unavailable" && result.missing, [
      "x2",
      "x1",
    ]);
  });

  it("lists untraded players it left out", () => {
    const result = compare({
      points: season({ r1: 20, w1: 10, r2: 30, x1: 40 }, { r2: 3 }),
      players: ["r1", "w1", "r2", "w2", "x1"],
    });
    assert.equal(result.status === "ok" && result.before, 30);
    assert.deepEqual(result.status === "ok" && result.leftOut, [
      "r2",
      "w2",
      "x1",
    ]);
  });

  it("is unavailable for an unsupported slot", () => {
    const result = compare({
      points: season({ r1: 20, w1: 10 }),
      rosterPositions: ["RB", "IDP_FLEX"],
    });
    assert.match(
      result.status === "unavailable" ? result.reason : "",
      /IDP_FLEX/,
    );
  });

  it("says why a league too large to solve is unavailable", () => {
    const slots = compare({
      points: season({}),
      rosterPositions: Array.from({ length: 13 }, () => "RB"),
    });
    assert.match(slots.status === "unavailable" ? slots.reason : "", /12/);
    const ids = Array.from({ length: 65 }, (_, i) => `p${String(i)}`);
    const roster = compare({
      points: season(Object.fromEntries(ids.map((id) => [id, 1]))),
      players: ids,
      position: () => "RB",
    });
    assert.match(roster.status === "unavailable" ? roster.reason : "", /64/);
  });

  it("is unavailable without season points", () => {
    assert.equal(compare({ points: undefined }).status, "unavailable");
  });
});
