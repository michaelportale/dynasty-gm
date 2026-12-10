import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Asset, RosterId, Trade } from "../domain/types.ts";
import { table } from "../testing/fixtures.ts";
import { valueFromEcr } from "../values/dynastyprocess.ts";
import {
  ageFactor,
  bandFor,
  createValueEvaluator,
  directionFor,
  positionalNeeds,
  scoreTrade,
  type EvaluationContext,
} from "./evaluator.ts";

const player = (playerId: string): Asset => ({ kind: "player", playerId });
const pick = (season: number, round: number, originalRosterId = 2): Asset => ({
  kind: "draft_pick",
  season,
  round,
  originalRosterId,
});

/** Roster 1 gives `gives` to roster 2 and gets `gets` back. SYNTHETIC. */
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

// Six rosters: thirds of two. Roster 6 has the best WR and no RB.
const LEAGUE = {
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

const veteranForYouth = trade([player("103")], [player("105")]);

describe("directionFor", () => {
  it("maps the margin onto the five V0 directions", () => {
    assert.equal(directionFor(0.2), "strong_accept");
    assert.equal(directionFor(0.199), "lean_accept");
    assert.equal(directionFor(0.07), "lean_accept");
    assert.equal(directionFor(0.069), "fair_preference_dependent");
    assert.equal(directionFor(-0.069), "fair_preference_dependent");
    assert.equal(directionFor(-0.07), "lean_decline");
    assert.equal(directionFor(-0.199), "lean_decline");
    assert.equal(directionFor(-0.2), "strong_decline");
  });
});

describe("bandFor", () => {
  it("uses the same boundaries as directionFor, either sign", () => {
    assert.equal(bandFor(0.2), "strong");
    assert.equal(bandFor(-0.2), "strong");
    assert.equal(bandFor(0.07), "lean");
    assert.equal(bandFor(-0.1999), "lean");
    assert.equal(bandFor(0.0699), "close");
    assert.equal(bandFor(0), "close");
  });
});

describe("ageFactor", () => {
  it("leaves players under their position's decline age alone", () => {
    assert.equal(ageFactor("RB", 25.9), 1);
    assert.equal(ageFactor("WR", 28.9), 1);
    assert.equal(ageFactor("QB", 31.9), 1);
  });

  it("discounts 5% per year from the decline age, capped at 25%", () => {
    assert.equal(ageFactor("RB", 26), 0.95);
    assert.equal(ageFactor("RB", 28.5), 0.85);
    assert.equal(ageFactor("TE", 30.2), 0.95);
    assert.equal(ageFactor("RB", 40), 0.75);
  });

  it("does nothing for an unknown age or position", () => {
    assert.equal(ageFactor("RB", undefined), 1);
    assert.equal(ageFactor("K", 38), 1);
  });
});

describe("scoreTrade value delta", () => {
  it("sums each side at market value and reports the margin", () => {
    const score = scoreTrade(
      trade([player("102")], [player("101")]),
      context(),
    );
    assert.equal(score.marketGive, 6000);
    assert.equal(score.marketGet, 8000);
    assert.equal(score.margin, 0.25);
    assert.equal(score.direction, "strong_accept");
    assert.equal(score.confidence, "high");
    assert.equal(
      score.summary,
      "Strong accept: you get 8,000 for 6,000 at market value (+25%).",
    );
    assert.equal(
      score.reasons[0],
      "Value: you get 8,000 and give 6,000 at market (+2,000).",
    );
    assert.deepEqual(score.gets, [
      {
        label: "Alpha Runner (RB, 23.4)",
        market: 8000,
        adjusted: 8000,
        notes: [],
      },
    ]);
  });

  it("gives the other roster the mirror-image verdict", () => {
    const score = scoreTrade(
      trade([player("102")], [player("101")]),
      context({ rosterId: 2 }),
    );
    assert.equal(score.margin, -0.25);
    assert.equal(score.direction, "strong_decline");
    assert.match(score.reasons[0] ?? "", /\(-2,000\)/);
  });

  it("calls a small gap fair, with medium confidence", () => {
    const score = scoreTrade(
      trade([player("103")], [player("106"), player("107")]),
      context(),
    );
    assert.equal(score.direction, "fair_preference_dependent");
    assert.equal(score.confidence, "medium");
    assert.match(
      score.whatCouldChange[0] ?? "",
      /^A move of about 210 value points/,
    );
  });

  it("counts everything a roster receives in a three-team trade", () => {
    const threeTeam: Trade = {
      ...trade([], []),
      sides: [
        { rosterId: 1, sends: [{ asset: player("105"), toRosterId: 3 }] },
        { rosterId: 2, sends: [{ asset: player("101"), toRosterId: 1 }] },
        { rosterId: 3, sends: [{ asset: player("107"), toRosterId: 1 }] },
      ],
    };
    const score = scoreTrade(threeTeam, context());
    assert.equal(score.marketGet, 9000);
    assert.equal(score.marketGive, 2500);
  });

  it("scores an empty trade as fair and refuses a roster that is not a side", () => {
    assert.equal(scoreTrade(trade([], []), context()).margin, 0);
    assert.throws(
      () => scoreTrade(trade([], []), context({ rosterId: 7 })),
      /not a side of this trade/,
    );
  });
});

describe("scoreTrade age curve", () => {
  it("leaves age out of the verdict and reports what it would have done", () => {
    const score = scoreTrade(veteranForYouth, context());
    assert.equal(score.basis, "market");
    assert.equal(score.give, 3000);
    assert.equal(score.get, 2500);
    assert.equal(score.direction, "lean_decline");
    assert.deepEqual(score.gives, [
      {
        label: "Charlie Veteran (RB, 28.5)",
        market: 3000,
        adjusted: 3000,
        notes: ["age -15% (not counted)"],
      },
    ]);
    assert.deepEqual(score.notCounted?.notes, [
      "Age: Charlie Veteran (RB, 28.5) is at or past the RB decline age of 26; the age curve would count him 15% lower. Tested: did not beat market value.",
    ]);
    assert.equal(score.notCounted.direction, "fair_preference_dependent");
    assert.ok(Math.abs(score.notCounted.margin - -50 / 2550) < 1e-9);
    assert.deepEqual(score.reasons, [
      "Value: you get 2,500 and give 3,000 at market (-500).",
    ]);
  });

  it("counts the age curve only when the backtest asks for it", () => {
    const score = scoreTrade(veteranForYouth, context({ countUnproven: true }));
    assert.equal(score.basis, "market_with_unproven");
    assert.equal(score.give, 2550);
    assert.deepEqual(score.gives[0]?.notes, ["age -15%"]);
    assert.equal("notCounted" in score, false);
  });

  it("omits notCounted when no age or need effect applies", () => {
    const score = scoreTrade(
      trade([player("102")], [player("101")]),
      context(),
    );
    assert.equal("notCounted" in score, false);
  });
});

describe("positional need", () => {
  const values = table();

  it("ranks a roster's starters at each position against the league", () => {
    const needs = positionalNeeds(LEAGUE, values, 6);
    assert.deepEqual(needs.get("RB"), { rank: 4, of: 6, factor: 1.1 });
    assert.deepEqual(needs.get("WR"), { rank: 1, of: 6, factor: 0.9 });
  });

  it("treats a roster tied at both ends as neither a need nor a surplus", () => {
    // Only roster 4 has a QB or TE; the other five tie at zero.
    assert.equal(positionalNeeds(LEAGUE, values, 6).get("QB")?.factor, 1);
    assert.equal(positionalNeeds(LEAGUE, values, 6).get("TE")?.factor, 1);
  });

  it("counts a FLEX slot toward both RB and WR starters", () => {
    const deep = {
      ...LEAGUE,
      rosters: new Map<RosterId, readonly string[]>([
        ...LEAGUE.rosters,
        [3, ["103", "107"]],
        [2, ["101"]],
      ]),
    };
    // Two RB slots: roster 3 (3000 + 1000) is still behind roster 2 (8000).
    assert.equal(positionalNeeds(deep, values, 3).get("RB")?.rank, 2);
  });

  it("is skipped for leagues too small to split into thirds or unknown rosters", () => {
    const tiny = { ...LEAGUE, rosters: new Map([[1, ["107"]]]) };
    assert.equal(positionalNeeds(tiny, values, 1).size, 0);
    assert.equal(positionalNeeds(LEAGUE, values, 9).size, 0);
  });

  it("leaves need out of the verdict and reports what it would have done", () => {
    const score = scoreTrade(
      {
        ...trade([], []),
        sides: [
          { rosterId: 6, sends: [{ asset: player("102"), toRosterId: 2 }] },
          { rosterId: 2, sends: [{ asset: player("101"), toRosterId: 6 }] },
        ],
      },
      context({ rosterId: 6, league: LEAGUE }),
    );
    assert.equal(score.get, 8000);
    assert.equal(score.give, 6000);
    assert.equal(score.direction, "strong_accept");
    assert.deepEqual(score.gets[0]?.notes, ["need +10% (not counted)"]);
    assert.deepEqual(score.gives[0]?.notes, ["surplus -10% (not counted)"]);
    assert.deepEqual(score.notCounted?.notes, [
      "Need: your RB starters rank 4 of 6; a need adjustment would count RB 10% more. Never tested.",
      "Surplus: your WR starters rank 1 of 6; a need adjustment would count WR 10% less. Never tested.",
    ]);
    assert.ok(Math.abs(score.notCounted.margin - 3400 / 8800) < 1e-9);
    assert.equal(
      score.whatCouldChange.some((line) => line.includes("roster's needs")),
      false,
    );
  });

  it("counts need only when the backtest asks for it", () => {
    const score = scoreTrade(
      {
        ...trade([], []),
        sides: [
          { rosterId: 6, sends: [{ asset: player("102"), toRosterId: 2 }] },
          { rosterId: 2, sends: [{ asset: player("101"), toRosterId: 6 }] },
        ],
      },
      context({ rosterId: 6, league: LEAGUE, countUnproven: true }),
    );
    assert.equal(score.get, 8800);
    assert.equal(score.give, 5400);
    assert.deepEqual(score.gets[0]?.notes, ["need +10%"]);
    assert.deepEqual(score.gives[0]?.notes, ["surplus -10%"]);
    assert.equal("notCounted" in score, false);
  });

  it("says when need was not assessed", () => {
    const without = scoreTrade(
      trade([player("102")], [player("101")]),
      context(),
    );
    assert.ok(
      without.assumptions.includes(
        "Positional need was not assessed (no league rosters).",
      ),
    );
  });
});

describe("scoreTrade picks, gaps, and confidence", () => {
  it("values a pick with an unknown slot as mid-round and says so", () => {
    const score = scoreTrade(
      trade([pick(2027, 1)], [player("105")]),
      context(),
    );
    assert.equal(score.marketGive, valueFromEcr(70));
    assert.ok(
      score.assumptions.includes(
        "2027 1st: draft slot unknown, valued as a mid-round pick.",
      ),
    );
    assert.ok(
      score.whatCouldChange.includes(
        "An early or late pick instead of the assumed mid-round one.",
      ),
    );
  });

  it("uses a pick's tier when the caller says it is settled", () => {
    const score = scoreTrade(
      trade([pick(2027, 1)], [player("105")]),
      context({ pickTier: () => "early" }),
    );
    assert.equal(score.gives[0]?.label, "2027 Early 1st");
    assert.equal(score.marketGive, valueFromEcr(35));
    assert.equal(
      score.assumptions.some((text) => text.includes("draft slot unknown")),
      false,
    );
  });

  it("counts assets the source does not list as zero, with low confidence", () => {
    const score = scoreTrade(
      trade([player("999"), pick(2025, 1)], [player("101"), player("998")]),
      context({ labels: new Map([["999", "Juliet Kicker"]]) }),
    );
    assert.deepEqual(
      score.gives.map(({ label, market, notes }) => [label, market, notes]),
      [
        ["Juliet Kicker", 0, ["no value"]],
        ["2025 round 1 pick", 0, ["no value"]],
      ],
    );
    assert.equal(score.gets[1]?.label, "Unlisted player");
    assert.equal(score.confidence, "low");
    assert.ok(
      score.assumptions.includes(
        "Assets marked 'no value' are not in the source and count as 0.",
      ),
    );
  });

  it("drops to low confidence for any caveat, such as unvalued FAAB", () => {
    const score = scoreTrade(
      trade([player("102")], [player("101")]),
      context({ caveats: ["FAAB is not valued and counts as 0."] }),
    );
    assert.equal(score.confidence, "low");
    assert.ok(
      score.assumptions.includes("FAAB is not valued and counts as 0."),
    );
  });

  it("drops to low confidence when values are more than 14 days old", () => {
    const fresh = context({ evaluationTime: "2026-11-27T00:00:00Z" });
    const stale = context({ evaluationTime: "2026-12-10T00:00:00Z" });
    const offer = trade([player("102")], [player("101")]);
    assert.equal(scoreTrade(offer, fresh).confidence, "high");
    assert.equal(scoreTrade(offer, stale).confidence, "low");
    assert.ok(
      scoreTrade(offer, stale).assumptions.includes(
        "Values are 27 days old; refresh before relying on this.",
      ),
    );
  });

  it("always states the source date and that values are not a projection", () => {
    assert.equal(
      scoreTrade(trade([], []), context()).assumptions[0],
      "Values are market consensus as of 2026-11-13 (1QB), not a projection.",
    );
  });
});

describe("scoreTrade shape", () => {
  it("describes each side in plain facts", () => {
    const score = scoreTrade(veteranForYouth, context());
    assert.deepEqual(score.shape.give, {
      assets: 1,
      pickShare: 0,
      averageAge: 28.5,
      largestShare: 1,
    });
  });
  it("handles picks, unknown ages and an empty side without dividing by zero", () => {
    const picks = scoreTrade(
      trade([pick(2027, 1)], [player("107")]),
      context(),
    );
    assert.equal(picks.shape.give.pickShare, 1);
    assert.equal(picks.shape.give.averageAge, null);
    assert.equal(picks.shape.get.averageAge, null); // 107 has no age
    const empty = scoreTrade(trade([], [player("101")]), context());
    assert.deepEqual(empty.shape.give, {
      assets: 0,
      pickShare: 0,
      averageAge: null,
      largestShare: 0,
    });
  });
});

describe("signals tested in the backtest and left off by default", () => {
  it("momentum carries a player's last change forward once", () => {
    // Alpha was 7,000 four weeks ago and is 8,000 now: counted as 9,000.
    const earlier = table({
      players: [["Alpha Runner", "RB", 23.3, 7000, "9001"]],
    });
    const score = scoreTrade(
      trade([player("102")], [player("101")]),
      context({ earlierValues: earlier }),
    );
    assert.equal(score.marketGet, 8000);
    assert.equal(score.get, 9000);
    assert.deepEqual(score.gets[0]?.notes, ["trend +1,000"]);
    // Bravo was not listed four weeks ago, so it has no trend.
    assert.equal(score.give, 6000);
  });

  it("momentum never takes a value below zero", () => {
    const earlier = table({
      players: [["Golf Runner Jr.", "RB", "NA", 5000, "9007"]],
    });
    const score = scoreTrade(
      trade([player("107")], [player("105")]),
      context({ earlierValues: earlier }),
    );
    assert.equal(score.give, 0);
  });

  it("the package discount halves the extra, least valuable pieces", () => {
    // One player for three: the two cheapest of the three count half.
    const score = scoreTrade(
      trade([player("101")], [player("102"), player("105"), player("107")]),
      context({ packageDiscount: true }),
    );
    assert.equal(score.marketGet, 9500);
    assert.equal(score.get, 6000 + 1250 + 500);
    assert.equal(score.give, 8000);
    assert.deepEqual(score.gets[2]?.notes, ["extra piece -50%"]);
  });

  it("the package discount picks the would-be extras by their would-be value", () => {
    // An older Charlie (3,000) and Echo (2,500) for Delta (4,000): the age
    // curve takes Charlie to 2,250, below Echo, so the cheaper piece differs.
    const values = table({
      players: [
        ["Charlie Veteran", "RB", 31.5, 3000, "9003"],
        ["Delta Thrower", "QB", 27, 4000, "9004"],
        ["Echo Tight", "TE", 24, 2500, "9005"],
      ],
    });
    const offer = trade([player("104")], [player("103"), player("105")]);
    const counted = scoreTrade(
      offer,
      context({ values, packageDiscount: true, countUnproven: true }),
    );
    // Charlie counts 25% lower (2,250), so he is the cheaper, halved piece.
    assert.equal(counted.get, 1125 + 2500);
    const market = scoreTrade(
      offer,
      context({ values, packageDiscount: true }),
    );
    // At market the cheaper piece is Echo.
    assert.equal(market.get, 3000 + 1250);
    assert.equal(market.notCounted?.margin, counted.margin);
    assert.equal(market.notCounted.direction, counted.direction);
  });

  it("the package discount does nothing to an even swap or when it is off", () => {
    const even = trade([player("101")], [player("102")]);
    assert.equal(
      scoreTrade(even, context({ packageDiscount: true })).get,
      6000,
    );
    const uneven = trade([player("101")], [player("102"), player("107")]);
    assert.equal(scoreTrade(uneven, context()).get, 7000);
  });
});

describe("createValueEvaluator", () => {
  it("returns a recommendation in the V0 contract", async () => {
    const evaluator = createValueEvaluator({ values: table(), rosterId: 1 });
    const recommendation = await evaluator.evaluate({
      trade: trade([player("102")], [player("101")]),
      assessments: [],
      evidence: [
        {
          id: "values:2026-11-13",
          source: "DynastyProcess",
          claim: "Dynasty trade values",
          observedAt: "2026-11-13T00:00:00Z",
          retrievedAt: "2026-11-14T00:00:00Z",
        },
      ],
      evaluationTime: "2026-11-14T00:00:00Z",
    });
    assert.deepEqual(recommendation, {
      tradeId: "t1",
      direction: "strong_accept",
      confidence: "high",
      summary: "Strong accept: you get 8,000 for 6,000 at market value (+25%).",
      asOf: "2026-11-14T00:00:00Z",
      supportingAssessmentIds: [],
      evidenceIds: ["values:2026-11-13"],
      materialAssumptions: [
        "Values are market consensus as of 2026-11-13 (1QB), not a projection.",
        "Positional need was not assessed (no league rosters).",
      ],
      whatCouldChangeTheConclusion: [
        "This drops to a lean if the 2,000-point gap shrinks below 1,600, and to fair below 560.",
      ],
    });
  });
});
