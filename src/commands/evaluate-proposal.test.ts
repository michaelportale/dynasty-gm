import assert from "node:assert/strict";
import { it } from "node:test";
import type { Trade } from "../domain/types.ts";
import { table } from "../testing/fixtures.ts";
import { proposalEvaluator } from "./evaluate-proposal.ts";

const now = "2026-11-14T00:00:00Z";
const rosters = [
  { roster_id: 1, players: ["107"] },
  { roster_id: 2, players: ["101", "102"] },
];
const trade: Trade = {
  leagueId: "demo_league",
  id: "demo_trade",
  completedAt: now,
  sides: [
    {
      rosterId: 1,
      sends: [{ toRosterId: 2, asset: { kind: "player", playerId: "107" } }],
    },
    {
      rosterId: 2,
      sends: ["101", "102"].map((playerId) => ({
        toRosterId: 1,
        asset: { kind: "player", playerId },
      })),
    },
  ],
};
function evaluate(slots: string[], taxiSlots: number) {
  const values = table();
  const league = {
    league_id: trade.leagueId,
    season: "2026",
    status: "in_season",
    total_rosters: rosters.length,
    roster_positions: slots,
    settings: { reserve_slots: 0, taxi_slots: taxiSlots },
  };
  return proposalEvaluator(rosters, league, values, 1)(
    trade,
    { rosters },
    { rosterId: 1, values, evaluationTime: now },
    [],
  );
}

it("withholds a verdict when missing taxi membership leaves post-trade capacity unverified", () => {
  const report = evaluate(["RB"], 1);
  assert.equal(report.validity.status, "verified");
  assert.equal(report.supported, false);
  assert.match(report.lines.join("\n"), /missing taxi membership/i);
  assert.match(
    report.lines.join("\n"),
    /Verdict withheld until active roster capacity can be verified/,
  );
  assert.doesNotMatch(report.lines.join("\n"), /Verdict: Strong accept/i);
});

it("retains a market verdict when capacity is known and only slot eligibility is unsupported", () => {
  const report = evaluate(["UNKNOWN", "BN"], 0);
  assert.equal(report.supported, true);
  assert.match(report.lines.join("\n"), /Unsupported starting slot UNKNOWN/);
  assert.match(report.lines.join("\n"), /Verdict: Strong accept/i);
});
