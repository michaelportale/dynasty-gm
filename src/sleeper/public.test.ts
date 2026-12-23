import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { solveRedraftLineup } from "../analysis/redraft-lineup.ts";
import { fakeFetch } from "../testing/fixtures.ts";
import { SleeperPublic, UNREADABLE_MATCH } from "./public.ts";

// SYNTHETIC: an invented league ID and invented rows.
const LEAGUE = "100000000000000001";
const ROOT = `https://api.sleeper.app/v1/league/${LEAGUE}`;
const BASE = {
  league_id: LEAGUE,
  season: "2026",
  status: "in_season",
  total_rosters: 8,
  roster_positions: ["QB"],
};

describe("fields only playoff recon reads never fail a shared read", () => {
  it("reads a bracket whose slot is a reference to an earlier game", async () => {
    const api = new SleeperPublic(
      fakeFetch({
        [`${ROOT}/winners_bracket`]: [
          { r: 2, m: 5, t1: { w: 1 }, t2: 3, w: 3, l: 4 },
          { r: "two", m: null, t1: 1, t2: 2, w: null, l: null, p: 1 },
        ],
      }),
    );
    const [semi, final] = await api.winnersBracket(LEAGUE);
    assert.deepEqual(
      [semi?.t1, semi?.t2, semi?.w, semi?.l],
      [undefined, 3, 3, 4],
    );
    assert.deepEqual([final?.r, final?.m, final?.p], [undefined, undefined, 1]);
  });

  it("reads where a slot is filled from, and marks a source it cannot read", async () => {
    const row = (t1_from: unknown) => ({ r: 2, m: 5, t1: 1, t2: 4, t1_from });
    const api = new SleeperPublic(
      fakeFetch({
        [`${ROOT}/winners_bracket`]: [
          row({ l: 2 }),
          row({ w: 2 }),
          row(null),
          { r: 2, m: 5, t1: 1, t2: 4 },
          row({ l: false }),
          row({ l: 0 }),
          row({ l: "2" }),
          row({ l: {} }),
          row("pending"),
        ],
      }),
    );
    const sources = (await api.winnersBracket(LEAGUE)).map(
      (game) => game.t1_from?.l,
    );
    assert.deepEqual(sources, [
      2,
      undefined,
      undefined,
      undefined,
      UNREADABLE_MATCH,
      UNREADABLE_MATCH,
      UNREADABLE_MATCH,
      UNREADABLE_MATCH,
      UNREADABLE_MATCH,
    ]);
  });

  it("reads rosters whose standings are missing, null, fractional or not an object", async () => {
    const api = new SleeperPublic(
      fakeFetch({
        [`${ROOT}/rosters`]: [
          { roster_id: 1, players: ["101"] },
          { roster_id: 2, settings: null },
          { roster_id: 3, settings: "pending" },
          {
            roster_id: 4,
            settings: { wins: null, fpts: 12.5, fpts_decimal: null },
          },
          {
            roster_id: 5,
            settings: { wins: 7, losses: 7, ties: 0, fpts: 100, division: "A" },
          },
        ],
      }),
    );
    const rosters = await api.rosters(LEAGUE);
    assert.deepEqual(
      rosters.map((roster) => roster.roster_id),
      [1, 2, 3, 4, 5],
    );
    const [, , , nulls, lettered] = rosters.map((roster) => roster.settings);
    assert.deepEqual(
      [nulls?.wins, nulls?.fpts, nulls?.fpts_decimal, lettered?.wins],
      [undefined, undefined, undefined, 7],
    );
    // Present but unreadable is not the same as "no division".
    assert.notEqual(lettered?.division ?? 0, 0);
  });

  it("reads a league whose playoff settings are missing or unreadable", async () => {
    const api = new SleeperPublic(
      fakeFetch({
        [ROOT]: {
          ...BASE,
          settings: {
            type: 2,
            playoff_teams: "eight",
            playoff_week_start: 15.5,
            divisions: "2",
            playoff_type: null,
          },
        },
      }),
    );
    const league = await api.league(LEAGUE);
    const { settings } = league;
    assert.deepEqual(
      [settings?.type, settings?.playoff_teams, settings?.playoff_week_start],
      [2, undefined, undefined],
    );
    assert.notEqual(settings?.divisions ?? 0, 0);
  });
});

describe("roster starters", () => {
  const starters = async (value: unknown) => {
    const api = new SleeperPublic(
      fakeFetch({
        [`${ROOT}/rosters`]: [
          { roster_id: 1, players: ["101", "104"], starters: value },
        ],
      }),
    );
    return (await api.rosters(LEAGUE))[0]?.starters;
  };

  it('reads Sleeper\'s "0" as an empty slot, in place', async () => {
    assert.deepEqual(await starters(["104", "0", "101", "SEA"]), [
      "104",
      null,
      "101",
      "SEA",
    ]);
    assert.deepEqual(await starters(["0", null]), [null, null]);
  });

  it("reads missing or unusable starters as absent, never as a failed read", async () => {
    for (const value of [undefined, null, "104", [104]])
      assert.equal((await starters(value)) ?? undefined, undefined);
  });

  it("carries an empty slot through redraft as a named slot worth zero", async () => {
    const slots = ["QB", "K", "RB"];
    const current = await starters(["104", "0", "101"]);
    const player = (id: string, position: string, points: number) => ({
      id,
      positions: [position],
      availability: "available" as const,
      lock: "open" as const,
      projection: { points, observedAtMs: 1 },
    });
    assert.deepEqual(
      solveRedraftLineup({
        format: "redraft_full_ppr",
        asOfMs: 2,
        slots: slots.map((id, i) => ({
          id,
          positions: [id],
          currentPlayerId: current?.[i] ?? null,
        })),
        players: [player("104", "QB", 20), player("101", "RB", 12)],
      }),
      {
        status: "ok",
        currentPoints: 32,
        optimalPoints: 32,
        delta: 0,
        optimal: [
          { slotId: "QB", playerId: "104" },
          { slotId: "K", playerId: null },
          { slotId: "RB", playerId: "101" },
        ],
      },
    );
  });
});
