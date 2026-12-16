import { strict as assert } from "node:assert";
import { test } from "node:test";
import { exactShare, reviewDecisions } from "./decision-review.ts";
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

test("the exact interval on a share matches known binomial bounds", () => {
  const near = (actual: number, expected: number) => {
    assert.ok(Math.abs(actual - expected) < 1e-6, String(actual));
  };
  // Clopper-Pearson 95% bounds for 5 of 10.
  const [low, high] = exactShare(5, 10);
  near(low, 0.187086);
  near(high, 0.812914);
  // All four: lower bound 0.025^(1/4), upper bound 1. None: the mirror.
  near(exactShare(4, 4)[0], 0.025 ** 0.25);
  assert.equal(exactShare(4, 4)[1], 1);
  assert.equal(exactShare(0, 4)[0], 0);
  near(exactShare(0, 4)[1], 1 - 0.025 ** 0.25);
});

test("refuses a timestamp finer than a millisecond, which would be cut to fit", () => {
  // Published a fraction of a millisecond after the review: not yet evidence.
  const late = { ...outcome, publishedAt: "2026-01-29T00:00:00.000999Z" };
  assert.throws(
    () => reviewDecisions("redraft-ppr", [decision], [late], horizon),
    /millisecond/,
  );
  // Frozen a fraction of a millisecond after its cutoff.
  assert.throws(
    () =>
      reviewDecisions(
        "redraft-ppr",
        [{ ...decision, frozenAt: "2026-01-01T00:00:00.0009Z" }],
        [outcome],
        horizon,
      ),
    /millisecond/,
  );
  // Millisecond precision is kept: the same instant grades, the next waits.
  const exact = { ...outcome, publishedAt: "2026-01-29T00:00:00.000Z" };
  assert.equal(
    reviewDecisions("redraft-ppr", [decision], [exact], horizon).paired,
    1,
  );
  const next = { ...outcome, publishedAt: "2026-01-29T00:00:00.001Z" };
  const waiting = reviewDecisions("redraft-ppr", [decision], [next], horizon);
  assert.deepEqual([waiting.paired, waiting.unknown], [0, 1]);
});
