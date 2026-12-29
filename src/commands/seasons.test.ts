/** SYNTHETIC: invented league, account and rosters. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { SleeperPublic } from "../sleeper/public.ts";
import { fakeFetch } from "../testing/fixtures.ts";
import { leagueSeasons } from "./seasons.ts";

const url = (id: string) => `https://api.sleeper.app/v1/league/${id}`;
const league = (id: string, season: string, previous: string | null) => ({
  league_id: id,
  season,
  previous_league_id: previous,
  status: "in_season",
  total_rosters: 6,
  settings: {},
  roster_positions: [],
});
const api = () =>
  new SleeperPublic(
    fakeFetch({
      [url("200")]: league("200", "2027", "100"),
      [url("100")]: league("100", "2026", null),
      [`${url("200")}/rosters`]: [{ roster_id: 3, owner_id: "7" }],
      [`${url("100")}/rosters`]: [{ roster_id: 6, owner_id: "7" }],
    }),
  );

test("returns the rosters it read", async () => {
  const { seasons } = await leagueSeasons(api(), "200", "7");
  assert.deepEqual(
    seasons.map((s) => s.rosters?.map((r) => r.roster_id)),
    [[3], [6]],
  );
});

test("does not read again what the caller already has", async () => {
  const fetch = fakeFetch({
    [url("100")]: league("100", "2026", null),
    [`${url("100")}/rosters`]: [{ roster_id: 6, owner_id: "7" }],
  });
  const { seasons, complete } = await leagueSeasons(
    new SleeperPublic(fetch),
    "200",
    "7",
    undefined,
    {
      league: league("200", "2027", "100"),
      rosters: [{ roster_id: 3, owner_id: "7" }],
    },
  );
  assert.equal(complete, true);
  assert.deepEqual(
    seasons.map((s) => [s.season, s.rosterIds]),
    [
      [2027, [3]],
      [2026, [6]],
    ],
  );
  assert.deepEqual(fetch.calls, [`${url("100")}/rosters`, url("100")]);
});

test("leaves the configured league's rosters unread when a roster is given", async () => {
  const { seasons } = await leagueSeasons(api(), "200", "7", 3);
  assert.deepEqual(
    seasons.map((s) => s.rosters?.map((r) => r.roster_id)),
    [undefined, [6]],
  );
});
