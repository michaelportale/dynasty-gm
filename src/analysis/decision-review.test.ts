import { strict as assert } from "node:assert";
import { test } from "node:test";
import { reviewDecisions } from "./decision-review.ts";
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
