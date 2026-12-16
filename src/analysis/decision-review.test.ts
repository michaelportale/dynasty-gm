import { strict as assert } from "node:assert";
import { test } from "node:test";
import { exactPairedDifference, reviewDecisions } from "./decision-review.ts";
import type { FrozenDecision, BoundedOutcome } from "./decision-review.ts";

const cutoff = "2026-01-01T00:00:00Z";
const horizon = "2026-01-29T00:00:00Z";
const decision: FrozenDecision = {
  decisionId: "decision-a",
  eventId: "event-a",
  cohort: "redraft-ppr",
  cutoff,
  observedAt: cutoff,
  publishedAt: cutoff,
  frozenAt: cutoff,
  baselineVersion: "base-1",
  candidateVersion: "candidate-2",
  baseline: "give",
  candidate: "get",
};
const outcome: BoundedOutcome = {
  eventId: decision.eventId,
  cohort: decision.cohort,
  horizonEnd: horizon,
  publishedAt: horizon,
  evidenceId: "synthetic-result",
  label: "get",
};

test("compares paired calls against the same matured label", () => {
  const r = reviewDecisions("redraft-ppr", [decision], [outcome], horizon);
  assert.equal(r.paired, 1);
  assert.equal(r.gained, 1);
  assert.equal(r.lost, 0);
});

test("keeps immature, unreported and abstained cases visible, never as wins", () => {
  assert.equal(
    reviewDecisions("redraft-ppr", [decision], [outcome], cutoff).immature,
    1,
  );
  assert.equal(
    reviewDecisions("redraft-ppr", [decision], [], horizon).unknown,
    1,
  );
  assert.equal(
    reviewDecisions(
      "redraft-ppr",
      [decision],
      [{ ...outcome, publishedAt: "2026-01-30T00:00:00Z" }],
      horizon,
    ).unknown,
    1,
  );
  assert.equal(
    reviewDecisions(
      "redraft-ppr",
      [decision],
      [{ ...outcome, label: "tie" }],
      horizon,
    ).ties,
    1,
  );
  const r = reviewDecisions(
    "redraft-ppr",
    [{ ...decision, candidate: null }],
    [outcome],
    horizon,
  );
  assert.equal(r.candidateAbstentions, 1);
  assert.equal(r.labeled, 1);
  assert.equal(r.paired, 0);
  assert.equal(r.gained, 0);
});

test("rejects late decision evidence, late freezes, early outcomes and duplicate events", () => {
  assert.throws(
    () =>
      reviewDecisions(
        "redraft-ppr",
        [{ ...decision, publishedAt: horizon }],
        [],
        horizon,
      ),
    /cutoff/,
  );
  assert.throws(
    () =>
      reviewDecisions(
        "redraft-ppr",
        [{ ...decision, frozenAt: horizon }],
        [],
        horizon,
      ),
    /cutoff/,
  );
  assert.throws(
    () =>
      reviewDecisions(
        "redraft-ppr",
        [decision],
        [{ ...outcome, publishedAt: cutoff }],
        horizon,
      ),
    /horizon/,
  );
  assert.throws(
    () =>
      reviewDecisions(
        "redraft-ppr",
        [decision, { ...decision, decisionId: "inverse" }],
        [],
        horizon,
      ),
    /unique/,
  );
});

test("separates dynasty-market and redraft-PPR review", () => {
  const dynasty = { ...decision, cohort: "dynasty-market" as const };
  assert.equal(
    reviewDecisions("redraft-ppr", [dynasty, decision], [outcome], horizon)
      .eligible,
    1,
  );
  const r = reviewDecisions(
    "dynasty-market",
    [decision, dynasty],
    [outcome],
    horizon,
  );
  assert.equal(r.eligible, 1);
  assert.equal(r.immature, 1);
});

test("does not pool a tuned candidate with an older frozen version", () => {
  const later = {
    ...decision,
    decisionId: "decision-b",
    eventId: "event-b",
    candidateVersion: "candidate-3",
  };
  assert.throws(
    () => reviewDecisions("redraft-ppr", [decision, later], [], horizon),
    /version pair/,
  );
});

test("the exact paired interval matches the binomial bounds it is built from", () => {
  const near = (actual: number | undefined, expected: number) => {
    assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-6);
  };
  // 5 of 10 changed calls gained: the exact 95% bounds on that share are
  // 0.187086 and 0.812914, so the difference is (2 * share - 1) * 10 / 40.
  const even = exactPairedDifference(5, 5, 40);
  near(even?.[0], (2 * 0.187086 - 1) * 0.25);
  near(even?.[1], (2 * 0.812914 - 1) * 0.25);
  // All four changed calls gained: lower share 0.025^(1/4), upper share 1.
  const four = exactPairedDifference(4, 0, 30);
  near(four?.[0], ((2 * 0.025 ** 0.25 - 1) * 4) / 30);
  near(four?.[1], 4 / 30);
  // The mirror image is the same interval with its sign turned.
  const mirror = exactPairedDifference(0, 4, 30);
  near(mirror?.[0], -4 / 30);
  near(mirror?.[1], -((2 * 0.025 ** 0.25 - 1) * 4) / 30);
  assert.equal(exactPairedDifference(0, 0, 30), undefined);
});
