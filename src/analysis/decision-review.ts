/** Offline evaluation only. Callers own provenance and durable storage; no rule is promoted here. */
export type Direction = "give" | "get";
export type Cohort = "dynasty-market" | "redraft-ppr";
const HORIZON_DAYS: Record<Cohort, number> = {
  "dynasty-market": 90,
  "redraft-ppr": 28,
};
const DAY = 86_400_000;

export interface FrozenDecision {
  readonly decisionId: string;
  /** Related reversals or actions on the same event must use the same event ID. */
  readonly eventId: string;
  readonly cohort: Cohort;
  readonly cutoff: string;
  readonly observedAt: string;
  readonly publishedAt: string;
  readonly frozenAt: string;
  readonly baselineVersion: string;
  readonly candidateVersion: string;
  readonly baseline: Direction | null;
  readonly candidate: Direction | null;
}

export interface BoundedOutcome {
  readonly eventId: string;
  readonly cohort: Cohort;
  /** Evaluation at this fixed horizon, not at the latest available date. */
  readonly horizonEnd: string;
  readonly publishedAt: string;
  readonly evidenceId: string;
  readonly label: Direction | "tie" | null;
}

function instant(value: string): number {
  // Require timezone-qualified seconds; do not accept a local or date-only cutoff.
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    )
  )
    throw new Error("A timezone-qualified timestamp is required.");
  const result = Date.parse(value);
  if (!Number.isFinite(result)) throw new Error("Invalid timestamp.");
  return result;
}

export function reviewDecisions(
  cohort: Cohort,
  decisions: readonly FrozenDecision[],
  outcomes: readonly BoundedOutcome[],
  reviewedAt: string,
) {
  const asOf = instant(reviewedAt);
  const eventIds = new Set<string>();
  const decisionIds = new Set<string>();
  let versions: readonly [string, string] | undefined;
  const byEvent = new Map<string, BoundedOutcome>();
  for (const outcome of outcomes) {
    if (outcome.cohort !== cohort) continue;
    if (
      !outcome.eventId.trim() ||
      !outcome.evidenceId.trim() ||
      byEvent.has(outcome.eventId)
    )
      throw new Error("Each outcome needs unique event identity and evidence.");
    byEvent.set(outcome.eventId, outcome);
  }
  const result = {
    eligible: 0,
    immature: 0,
    unknown: 0,
    ties: 0,
    labeled: 0,
    baselineAbstentions: 0,
    candidateAbstentions: 0,
    paired: 0,
    baselineHits: 0,
    candidateHits: 0,
    gained: 0,
    lost: 0,
  };
  for (const decision of decisions) {
    if (decision.cohort !== cohort) continue;
    const { decisionId, eventId, baseline, candidate } = decision;
    if (
      ![
        decisionId,
        eventId,
        decision.baselineVersion,
        decision.candidateVersion,
      ].every((v) => v.trim()) ||
      decisionIds.has(decisionId) ||
      eventIds.has(eventId)
    )
      throw new Error(
        "Each frozen decision needs unique decision/event identity and model versions.",
      );
    versions ??= [decision.baselineVersion, decision.candidateVersion];
    if (
      versions[0] !== decision.baselineVersion ||
      versions[1] !== decision.candidateVersion
    )
      throw new Error(
        "Review one frozen baseline/candidate version pair at a time.",
      );
    decisionIds.add(decisionId);
    eventIds.add(eventId);
    const cutoff = instant(decision.cutoff);
    const frozen = instant(decision.frozenAt);
    if (
      instant(decision.observedAt) > cutoff ||
      instant(decision.publishedAt) > cutoff ||
      frozen !== cutoff ||
      cutoff > asOf
    )
      throw new Error("Decision evidence or freeze falls outside its cutoff.");
    result.eligible++;
    if (baseline === null) result.baselineAbstentions++;
    if (candidate === null) result.candidateAbstentions++;
    const horizon = cutoff + HORIZON_DAYS[cohort] * DAY;
    if (horizon > asOf) {
      result.immature++;
      continue;
    }
    const outcome = byEvent.get(eventId);
    if (outcome === undefined) {
      result.unknown++;
      continue;
    }
    const published = instant(outcome.publishedAt);
    if (instant(outcome.horizonEnd) !== horizon || published < horizon)
      throw new Error(
        "Outcome must be anchored to the decision's full horizon.",
      );
    if (published > asOf || outcome.label === null) {
      result.unknown++;
      continue;
    }
    if (outcome.label === "tie") {
      result.ties++;
      continue;
    }
    result.labeled++;
    if (baseline === null || candidate === null) continue;
    result.paired++;
    if (baseline === outcome.label) result.baselineHits++;
    if (candidate === outcome.label) result.candidateHits++;
    if (candidate === outcome.label && baseline !== outcome.label)
      result.gained++;
    if (baseline === outcome.label && candidate !== outcome.label)
      result.lost++;
  }
  return result;
}

/** P(X >= k) for X ~ Binomial(n, p), summed in log space. */
function upperTail(k: number, n: number, p: number): number {
  let total = 0;
  let logTerm = n * Math.log1p(-p);
  const step = Math.log(p) - Math.log1p(-p);
  for (let i = 0; i <= n; i++) {
    if (i >= k) total += Math.exp(logTerm);
    logTerm += Math.log((n - i) / (i + 1)) + step;
  }
  return total;
}

/** Exact (Clopper-Pearson) 95% lower bound on a share of `k` in `n`. */
function exactLower(k: number, n: number): number {
  if (k === 0) return 0;
  let low = 0;
  let high = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (low + high) / 2;
    if (upperTail(k, n, mid) < 0.025) low = mid;
    else high = mid;
  }
  return low;
}

/**
 * 95% interval for candidate hit rate minus baseline hit rate on the same
 * `paired` calls. Only calls where the two differ can move the difference,
 * so the interval is the exact binomial one on the candidate's share of
 * those calls, the interval form of an exact sign test. A normal
 * approximation calls four changed calls out of four proof; this does not.
 * Undefined when no call changed: there is then nothing to compare.
 */
export function exactPairedDifference(
  gained: number,
  lost: number,
  paired: number,
): [number, number] | undefined {
  const changed = gained + lost;
  if (changed === 0) return undefined;
  const difference = (share: number) => ((2 * share - 1) * changed) / paired;
  return [
    difference(exactLower(gained, changed)),
    difference(1 - exactLower(lost, changed)),
  ];
}
