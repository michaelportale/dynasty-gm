// SYNTHETIC: invented players and values from the shared test fixtures.
import assert from "node:assert/strict";
import { it } from "node:test";

import { scoreTrade, type EvaluationContext } from "./analysis/evaluator.ts";
import type { Asset, RosterId, Trade } from "./domain/types.ts";
import {
  assessProposal,
  notCountedLines,
  shapeLines,
} from "./proposal-report.ts";
import {
  IDS_CSV,
  kickerTable,
  PLAYERS,
  picksCsv,
  playersCsv,
  table,
} from "./testing/fixtures.ts";
import { LONG_HORIZON_DAYS, MIN_TOTAL_VALUE } from "./analysis/backtest.ts";
import { LEAN_MARGIN, STRONG_MARGIN } from "./analysis/evaluator.ts";
import { trackRecordScope } from "./analysis/track-record.ts";
import { parsePlayerIds, ValueTable } from "./values/dynastyprocess.ts";

const player = (playerId: string): Asset => ({ kind: "player", playerId });
const pick = (season: number, round: number): Asset => ({
  kind: "draft_pick",
  season,
  round,
  originalRosterId: 2,
});

/** Roster 1 gives `gives` to roster 2 and gets `gets` back. */
function trade(gives: readonly Asset[], gets: readonly Asset[]): Trade {
  return {
    id: "t1",
    leagueId: "100000000000000001",
    completedAt: "2026-11-14T00:00:00Z",
    sides: [
      { rosterId: 1, sends: gives.map((asset) => ({ asset, toRosterId: 2 })) },
      { rosterId: 2, sends: gets.map((asset) => ({ asset, toRosterId: 1 })) },
    ],
  };
}
const context = (
  extra: Partial<EvaluationContext> = {},
): EvaluationContext => ({
  values: table(),
  rosterId: 1,
  evaluationTime: "2026-11-14T00:00:00Z",
  ...extra,
});

it("renders the shape of each side", () => {
  const score = scoreTrade(trade([player("103")], [player("105")]), context());
  assert.deepEqual(shapeLines(score.shape), [
    "Shape:",
    "  You give 1 asset: picks 0% of value, average player age 28.5, largest asset 100% of the side.",
    "  You get 1 asset: picks 0% of value, average player age 24.0, largest asset 100% of the side.",
  ]);
});

it("renders an empty side and unknown ages", () => {
  const score = scoreTrade(trade([], [player("107")]), context());
  assert.deepEqual(shapeLines(score.shape), [
    "Shape:",
    "  You give nothing.",
    "  You get 1 asset: picks 0% of value, no player ages known, largest asset 100% of the side.",
  ]);
});

it("counts assets, pick share and the largest asset on a mixed side", () => {
  // Alpha Runner 8,000 and a 2027 mid first 2,027: 10,027 in all.
  const score = scoreTrade(
    trade([player("102")], [player("101"), pick(2027, 1)]),
    context(),
  );
  assert.deepEqual(shapeLines(score.shape), [
    "Shape:",
    "  You give 1 asset: picks 0% of value, average player age 25.0, largest asset 100% of the side.",
    "  You get 2 assets: picks 20% of value, average player age 23.4, largest asset 80% of the side.",
  ]);
});

it("lists uncounted factors and flags a changed direction", () => {
  const score = scoreTrade(trade([player("103")], [player("105")]), context());
  assert.equal(score.direction, "lean_decline");
  assert.deepEqual(notCountedLines(score), [
    "Not counted (unproven):",
    "  - Age: Charlie Veteran (RB, 28.5) is at or past the RB decline age of 26; the age curve would count him 15% lower. Tested: did not beat market value.",
    "  - With these counted the margin would be -2% (Fair / preference-dependent). This differs from the verdict.",
  ]);
});

it("does not flag a would-be margin that keeps the verdict's direction", () => {
  // Roster 6 is short at RB and deep at WR: need would only widen the gap.
  const league = {
    rosterPositions: ["QB", "RB", "WR", "TE", "FLEX", "K", "BN", "BN"],
    rosters: new Map<RosterId, readonly string[]>([
      [1, ["107"]],
      [2, ["101"]],
      [3, ["103"]],
      [4, ["104", "105"]],
      [5, ["106"]],
      [6, ["102"]],
    ]),
  };
  const offer: Trade = {
    ...trade([], []),
    sides: [
      {
        rosterId: 6,
        sends: [{ asset: player("102"), toRosterId: 2 }],
      },
      {
        rosterId: 2,
        sends: [{ asset: player("101"), toRosterId: 6 }],
      },
    ],
  };
  const score = scoreTrade(offer, context({ rosterId: 6, league }));
  const lines = notCountedLines(score);
  assert.equal(lines[0], "Not counted (unproven):");
  assert.match(
    lines.at(-1) ?? "",
    /^ {2}- With these counted the margin would be \+\d+% \(Strong accept\)\.$/,
  );
  assert.equal(score.direction, "strong_accept");
});

it("renders nothing when every factor is neutral", () => {
  const score = scoreTrade(trade([player("102")], [player("101")]), context());
  assert.deepEqual(notCountedLines(score), []);
});

for (const [teams, band, verdict, record] of [
  // A class listed by its 12 slots, in a 14-team league: the league's early
  // third is overall picks 1 to 5. The old verdict took the first 4 listed
  // slots (6,400, +22% against 5,000, strong) while the price scenarios took
  // the league's own 5 (5,903, +15%, lean).
  [14, "lean", "Lean accept (+15% at market value)", "at a 7% to 20% margin"],
  // In a 10-team league the early third is overall picks 1 to 3 (6,959,
  // +28%). The old verdict took 1 to 4 and the old scenarios refused a
  // league smaller than the listed grid.
  [
    10,
    "strong",
    "Strong accept (+28% at market value)",
    "at a 20% or more margin",
  ],
] as const) {
  it(`prices a settled pick the same way in the verdict and the price scenarios (${String(teams)} teams)`, () => {
    const values = new ValueTable({
      playersCsv: playersCsv(
        "2026-11-13",
        PLAYERS.map(([name, position, age, value, id]) => [
          name,
          position,
          age,
          name === "Bravo Catcher" ? 5000 : value,
          id,
        ]),
      ),
      picksCsv: picksCsv(
        "2026-11-13",
        Array.from({ length: 12 }, (_, slot) => [
          `2026 Pick 1.${String(slot + 1).padStart(2, "0")}`,
          10 + slot * 8,
        ]),
      ),
      sleeperIdByFpId: parsePlayerIds(IDS_CSV),
      format: "1qb",
    });

    const rosters = Array.from({ length: teams }, (_, index) => ({
      roster_id: index + 1,
      players: index === 0 ? ["102"] : index === 1 ? ["101"] : [],
    }));
    const cell = { calls: 60, hits: 45 };
    const report = assessProposal(
      trade([player("102")], [pick(2026, 1)]),
      {
        rosters,
        tradedPicks: [],
        season: 2026,
        currentDraftRounds: 4,
        pickSeasons: new Map([[2026, "open"]]),
      },
      context({
        values,
        pickTier: () => "early",
        league: {
          rosterPositions: ["QB", "RB", "WR", "TE"],
          rosters: new Map<RosterId, readonly string[]>(
            rosters.map((roster) => [roster.roster_id, roster.players]),
          ),
        },
      }),
      [],
      undefined,
      {
        status: "ok",
        summary: {
          version: 1,
          producedAt: "2026-11-13T00:00:00.000Z",
          scope: trackRecordScope("100000000000000001"),
          format: "1qb",
          valuesAsOf: "2026-11-13",
          leanMargin: LEAN_MARGIN,
          strongMargin: STRONG_MARGIN,
          longHorizonDays: LONG_HORIZON_DAYS,
          minTotalValue: MIN_TOTAL_VALUE,
          bands: [
            { band: "close", longHorizon: cell, anyAge: cell },
            { band: "lean", longHorizon: cell, anyAge: cell },
            { band: "strong", longHorizon: cell, anyAge: cell },
          ],
        },
      },
    );
    assert.equal(report.validity.status, "verified");
    assert.deepEqual(report.sensitivity.bands, [band]);
    const text = report.lines.join("\n");
    assert.ok(
      text.includes(
        `Verdict: ${verdict}\nTrack record: completed trades in this league ${record}, `,
      ),
      text,
    );
    assert.doesNotMatch(text, /more than one band/);
  });
}

it("keeps the general reason when an unpriced player is not a kicker or defense", () => {
  const inventory = {
    season: 2026,
    rosters: [
      { roster_id: 1, players: ["102"] },
      { roster_id: 2, players: ["101", "108"] },
    ],
  };
  const report = assessProposal(
    trade([player("102")], [player("101"), player("108")]),
    inventory,
    context({ values: kickerTable() }),
  );
  assert.ok(
    report.lines.includes(
      "Verdict withheld: the market evidence does not establish one direction.",
    ),
  );
});

it("withholds the verdict on a trade with a kicker or defense, and says why", () => {
  // Without the extra piece this is a clear accept: 8,000 for 6,000.
  const inventory = {
    season: 2026,
    rosters: [
      { roster_id: 1, players: ["102"] },
      { roster_id: 2, players: ["101", "201", "SEA"] },
    ],
  };
  const values = kickerTable();
  const assess = (gets: readonly Asset[]) =>
    assessProposal(
      trade([player("102")], gets),
      inventory,
      context({ values }),
    );
  assert.match(assess([player("101")]).lines.join("\n"), /Verdict: Strong/);
  for (const [id, label] of [
    ["201", "Kilo Kicker (K)"],
    ["SEA", "SEA defense (DEF)"],
  ] as const) {
    const report = assess([player("101"), player(id)]);
    const text = report.lines.join("\n");
    assert.equal(report.supported, false);
    assert.doesNotMatch(text, /^Verdict: /m);
    assert.ok(report.lines.includes(`  ${label}: unpriced`));
    assert.ok(
      report.lines.includes(
        "Verdict withheld: this trade includes a kicker or team defense, and the value source prices neither.",
      ),
    );
    assert.ok(
      report.lines.includes(
        `  - The value source lists no kickers or team defenses, so ${label} has no price and a report that includes it gives no verdict.`,
      ),
    );
  }
});
