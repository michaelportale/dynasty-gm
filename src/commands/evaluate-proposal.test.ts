import assert from "node:assert/strict";
import { it } from "node:test";
import type { Trade } from "../domain/types.ts";
import { LONG_HORIZON_DAYS, MIN_TOTAL_VALUE } from "../analysis/backtest.ts";
import { LEAN_MARGIN, STRONG_MARGIN } from "../analysis/evaluator.ts";
import {
  trackRecordScope,
  type LoadedTrackRecord,
} from "../analysis/track-record.ts";
import { PLAYERS, table } from "../testing/fixtures.ts";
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
/** A current record for this league with enough trades in every cell. SYNTHETIC. */
const RECORD: LoadedTrackRecord = {
  status: "ok",
  summary: {
    version: 1,
    producedAt: "2026-11-13T00:00:00.000Z",
    scope: trackRecordScope(trade.leagueId),
    format: "1qb",
    valuesAsOf: "2026-11-13",
    leanMargin: LEAN_MARGIN,
    strongMargin: STRONG_MARGIN,
    longHorizonDays: LONG_HORIZON_DAYS,
    minTotalValue: MIN_TOTAL_VALUE,
    bands: (["close", "lean", "strong"] as const).map((band) => ({
      band,
      longHorizon: { calls: 60, hits: 45 },
      anyAge: { calls: 90, hits: 70 },
    })),
  },
};
/** Golf Runner Jr. (roster 1) for Alpha Runner and Bravo Catcher, at these values. */
const priced = (golf: number, alpha: number, bravo: number) =>
  table({
    players: PLAYERS.map(([name, position, age, value, id]) => [
      name,
      position,
      age,
      {
        "Golf Runner Jr.": golf,
        "Alpha Runner": alpha,
        "Bravo Catcher": bravo,
      }[name] ?? value,
      id,
    ]),
  });
function evaluate(
  slots: string[],
  taxiSlots: number,
  values = table(),
  trackRecord: LoadedTrackRecord = { status: "missing" },
) {
  const league = {
    league_id: trade.leagueId,
    season: "2026",
    status: "in_season",
    total_rosters: rosters.length,
    roster_positions: slots,
    settings: { reserve_slots: 0, taxi_slots: taxiSlots },
  };
  return proposalEvaluator(
    rosters,
    league,
    values,
    1,
    trackRecord,
  )(trade, { rosters }, { rosterId: 1, values, evaluationTime: now }, []);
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
  // A withheld verdict still describes the trade, and claims nothing else.
  assert.match(report.lines.join("\n"), /^Shape:$/m);
  assert.doesNotMatch(
    report.lines.join("\n"),
    /Track record|Not counted \(unproven\)|Check the news/,
  );
});

it("retains a market verdict when capacity is known and only slot eligibility is unsupported", () => {
  const report = evaluate(["UNKNOWN", "BN"], 0);
  assert.equal(report.supported, true);
  assert.match(report.lines.join("\n"), /Unsupported starting slot UNKNOWN/);
  assert.match(
    report.lines.join("\n"),
    /^Verdict: Strong accept \(\+\d+% at market value\)\nTrack record: none yet\. Run `npm run backtest` to produce one\.$/m,
  );
});

it("prompts a news check on a strong accept, counting one day as one day", () => {
  // Values dated 13 November, evaluated on the 14th.
  const text = evaluate(["UNKNOWN", "BN"], 0).lines.join("\n");
  assert.match(
    text,
    /^Check the news first: these values are 1 day old and carry no injury or news input\.$/m,
  );
});

it("shows the record for the displayed margin when one is saved", () => {
  const text = evaluate(["UNKNOWN", "BN"], 0, table(), RECORD).lines.join("\n");
  assert.match(
    text,
    /^Verdict: Strong accept \(\+93% at market value\)\nTrack record: completed trades in this league at a 20% or more margin, judged 18 or more months later, matched the later market 75% of the time \(\d+% to \d+%\)\.$/m,
  );
});

it("prints no rate for a trade too small to have been scored", () => {
  // 250 for 100: a strong accept worth 350 in all, under the 500 the backtest scored.
  const report = evaluate(["UNKNOWN", "BN"], 0, priced(100, 150, 100), RECORD);
  assert.equal(report.supported, true);
  const text = report.lines.join("\n");
  assert.match(
    text,
    /^Verdict: Strong accept \(\+60% at market value\)\nTrack record: none\. Trades worth under 500 in total were not scored\.$/m,
  );
  assert.doesNotMatch(text, /matched the later market/);
  // The total is both sides together: 350 for 600 is worth 950 and has a record.
  assert.match(
    evaluate(["UNKNOWN", "BN"], 0, priced(600, 250, 100), RECORD).lines.join(
      "\n",
    ),
    /^Verdict: Strong decline \(-42% at market value\)\nTrack record: completed trades in this league at a 20% or more margin/m,
  );
});

it("prints no rate when neither side is ahead on price", () => {
  // 1,000 for 600 and 400: the backtest left exact ties out.
  const report = evaluate(["UNKNOWN", "BN"], 0, priced(1000, 600, 400), RECORD);
  assert.equal(report.supported, true);
  const text = report.lines.join("\n");
  assert.match(
    text,
    /^Verdict: Fair \/ preference-dependent \(\+0% at market value\)\nTrack record: none\. Neither side is ahead on price, and trades scored as exact ties were not counted\.$/m,
  );
  assert.doesNotMatch(text, /of the time|Check the news/);
});

it("words a near-even trade's record as the side slightly ahead, not as a verdict", () => {
  // 1,000 for 620 and 400: +2%.
  const text = evaluate(
    ["UNKNOWN", "BN"],
    0,
    priced(1000, 620, 400),
    RECORD,
  ).lines.join("\n");
  assert.match(
    text,
    /^Verdict: Fair \/ preference-dependent \(\+2% at market value\)\nTrack record: completed trades in this league this close \(under 7%\), judged 18 or more months later: the side slightly ahead on price was ahead later 75% of the time \(\d+% to \d+%\)\.$/m,
  );
  assert.doesNotMatch(text, /matched the later market|Check the news/);
});

/** Roster 1 holds three players in two active slots and trades 107 for `receive`. */
function evaluateOverLimit(receive: readonly string[], cut?: string) {
  const full = [
    { roster_id: 1, players: ["103", "104", "107"] },
    { roster_id: 2, players: ["101", "102"] },
  ];
  const values = table();
  const swap: Trade = {
    ...trade,
    sides: [
      trade.sides[0],
      {
        rosterId: 2,
        sends: receive.map((playerId) => ({
          toRosterId: 1,
          asset: { kind: "player", playerId },
        })),
      },
    ],
  };
  return proposalEvaluator(
    full,
    {
      league_id: trade.leagueId,
      season: "2026",
      status: "in_season",
      total_rosters: 2,
      roster_positions: ["FLEX", "BN"],
      settings: { reserve_slots: 0, taxi_slots: 0 },
    },
    values,
    1,
    { status: "missing" },
  )(
    swap,
    { rosters: full },
    { rosterId: 1, values, evaluationTime: now },
    [],
    cut,
  );
}

it("gives a verdict when a trade does not add to a roster already over the limit", () => {
  const even = evaluateOverLimit(["101"]);
  assert.equal(even.supported, true);
  assert.match(even.lines.join("\n"), /^Verdict: Strong accept/m);
  // The roster is still over, and the report still says so.
  assert.match(even.lines.join("\n"), /Offer is 1 over the active limit/);
});

it("still withholds when a trade puts a roster further over the limit", () => {
  const worse = evaluateOverLimit(["101", "102"]);
  assert.equal(worse.supported, false);
  assert.match(worse.withheld ?? "", /roster remedy and its cost/);
  assert.equal(evaluateOverLimit(["101", "102"], "player:103").supported, true);
});
