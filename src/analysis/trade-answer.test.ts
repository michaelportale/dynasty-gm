/** SYNTHETIC: invented league, rosters, players and points. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Trade } from "../domain/types.ts";
import { assessProposal } from "../proposal-report.ts";
import type { SleeperLeague, SleeperRoster } from "../sleeper/public.ts";
import { kickerTable } from "../testing/fixtures.ts";
import { buildAnswer } from "./trade-answer.ts";
import type { ProposalInventory } from "./validity.ts";
import type { SeasonPoints } from "./weekly-points.ts";

const values = kickerTable();
const league: SleeperLeague = {
  league_id: "100",
  season: "2026",
  status: "in_season",
  total_rosters: 2,
  roster_positions: ["RB", "WR", "BN"],
};
const rosters: SleeperRoster[] = [
  { roster_id: 1, players: ["102", "105", "999"] },
  { roster_id: 2, players: ["101", "201"] },
];
const inventory: ProposalInventory = { rosters, season: 2026 };
const context = {
  values,
  rosterId: 1,
  evaluationTime: "2026-11-19T12:00:00.000Z",
};

function seasonPoints(games: Readonly<Record<string, number>>): SeasonPoints {
  return {
    season: 2026,
    weeks: 10,
    byPlayer: new Map(
      Object.entries(games).map(([id, played]) => [
        id,
        { games: played, average: 10 },
      ]),
    ),
  };
}

function answer(
  give: string,
  get: string,
  points: SeasonPoints | undefined = seasonPoints({ "101": 8, "102": 8 }),
) {
  const trade: Trade = {
    id: "hand-entered",
    leagueId: "100",
    completedAt: context.evaluationTime,
    sides: [
      {
        rosterId: 1,
        sends: [{ asset: { kind: "player", playerId: give }, toRosterId: 2 }],
      },
      {
        rosterId: 2,
        sends: [{ asset: { kind: "player", playerId: get }, toRosterId: 1 }],
      },
    ],
  };
  const report = assessProposal(trade, inventory, context);
  return buildAnswer({
    trade,
    inventory,
    context,
    report: { ...report, cuts: [] },
    points,
    league,
    roster: rosters[0],
    offer: null,
    holds: [],
    ruleNotes: [],
  });
}

describe("buildAnswer", () => {
  it("names the players weekly points left out or could not weigh", () => {
    const ok = answer("102", "101").weeklyPoints;
    assert.deepEqual(ok.status === "ok" && ok.leftOut, ["Echo Tight", "999"]);
    const short = answer("102", "101", seasonPoints({ "102": 8 }));
    assert.deepEqual(
      short.weeklyPoints.status === "unavailable" && short.weeklyPoints.missing,
      ["Alpha Runner"],
    );
  });

  it("compares no points for a trade that cannot happen", () => {
    const result = answer("101", "102");
    assert.equal(result.ownership.status, "impossible");
    assert.equal(result.weeklyPoints.status, "unavailable");
    assert.equal(result.market.direction, "withheld");
  });

  it("says an unpriced asset counts as nothing in the totals", () => {
    const result = answer("102", "201");
    assert.equal(result.market.direction, "withheld");
    assert.match(result.caveats.join("\n"), /Kilo Kicker.*count as 0/);
    assert.match(result.caveats.join("\n"), /Verdict withheld/);
  });
});
