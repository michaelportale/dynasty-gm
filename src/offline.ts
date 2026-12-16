import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { solveRedraftLineup } from "./analysis/redraft-lineup.ts";
import {
  exactPairedDifference,
  reviewDecisions,
} from "./analysis/decision-review.ts";

const safeId = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N} ._:#/-]+$/u);
const positions = z.array(safeId).min(1).max(16);
const millis = z.number().int().nonnegative();
const redraft = z.strictObject({
  format: z.literal("redraft_full_ppr"),
  asOfMs: millis,
  slots: z
    .array(
      z.strictObject({
        id: safeId,
        positions,
        currentPlayerId: safeId.nullable(),
      }),
    )
    .min(1)
    .max(12),
  players: z
    .array(
      z.strictObject({
        id: safeId,
        positions,
        availability: z.enum(["available", "unavailable", "unknown"]),
        lock: z.enum(["open", "locked", "unknown"]),
        projection: z
          .strictObject({
            points: z.number().min(-1000).max(1000),
            observedAtMs: millis,
          })
          .optional(),
      }),
    )
    .max(64),
});
const timestamp = z.iso.datetime({ offset: true });
const cohort = z.enum(["dynasty-market", "redraft-ppr"]);
const direction = z.enum(["give", "get"]);
const review = z.strictObject({
  cohort,
  reviewedAt: timestamp,
  decisions: z
    .array(
      z.strictObject({
        decisionId: safeId,
        eventId: safeId,
        cohort,
        cutoff: timestamp,
        observedAt: timestamp,
        publishedAt: timestamp,
        frozenAt: timestamp,
        baselineVersion: safeId,
        candidateVersion: safeId,
        baseline: direction.nullable(),
        candidate: direction.nullable(),
      }),
    )
    .max(2000),
  outcomes: z
    .array(
      z.strictObject({
        eventId: safeId,
        cohort,
        horizonEnd: timestamp,
        publishedAt: timestamp,
        evidenceId: safeId,
        label: z.enum(["give", "get", "tie"]).nullable(),
      }),
    )
    .max(2000),
});

function readSnapshot(path: string): unknown {
  const maxBytes = 2_000_000;
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size > maxBytes)
      throw new Error("Expected a JSON file under 2 MB.");
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(file, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used !== stat.size) throw new Error("Snapshot changed while reading.");
    return JSON.parse(bytes.toString("utf8", 0, used)) as unknown;
  } finally {
    closeSync(file);
  }
}

export function runOffline(
  argv: readonly string[],
  out: (line: string) => void = console.log,
): number {
  const [command, path] = argv;
  const usage =
    "Usage: npm run redraft -- <lineup.json> | npm run learn -- <decision-review.json>";
  if (path === "--help" || path === "-h") {
    out(usage);
    return 0;
  }
  if (
    (command !== "redraft" && command !== "learn") ||
    !path ||
    argv.length !== 2
  ) {
    out(usage);
    return 1;
  }
  let input: unknown;
  try {
    input = readSnapshot(path);
  } catch {
    out("Could not read a stable JSON snapshot under 2 MB.");
    return 1;
  }
  if (command === "redraft") {
    const parsed = redraft.safeParse(input);
    if (!parsed.success) {
      out(
        "Unsupported snapshot. Supply weekly league-scored full-PPR projections, eligible slots and lock status.",
      );
      return 1;
    }
    const result = solveRedraftLineup(parsed.data);
    if (result.status !== "ok") {
      out("Lineup unavailable: " + result.reason);
      return 2;
    }
    out(
      `Full-PPR lineup · ${result.currentPoints.toFixed(2)} → ${result.optimalPoints.toFixed(2)} projected points (${result.delta >= 0 ? "+" : ""}${result.delta.toFixed(2)}).`,
    );
    const current = new Map(
      parsed.data.slots.map((slot) => [slot.id, slot.currentPlayerId]),
    );
    for (const item of result.optimal)
      out(
        `${item.slotId}: ${item.playerId}${current.get(item.slotId) === item.playerId ? "" : " (change)"}`,
      );
    out("Snapshot projections only. No lineup changes made.");
    return 0;
  }
  const parsed = review.safeParse(input);
  if (!parsed.success) {
    out(
      "Unsupported review snapshot. Supply one cohort, frozen decisions and separately timestamped outcomes.",
    );
    return 1;
  }
  try {
    const data = parsed.data;
    const r = reviewDecisions(
      data.cohort,
      data.decisions,
      data.outcomes,
      data.reviewedAt,
    );
    out(`Decision review · ${data.cohort}`);
    out(
      `Paired: ${String(r.paired)}/${String(r.eligible)} · baseline hits: ${String(r.baselineHits)} · candidate hits: ${String(r.candidateHits)}`,
    );
    out(
      `Changed calls: ${String(r.gained)} improved, ${String(r.lost)} worsened.`,
    );
    out(pairedDifferenceLine(r.gained, r.lost, r.paired));
    out(
      data.cohort === "dynasty-market"
        ? "A hit is agreement with the later market direction, not fantasy points or wins."
        : "A hit is agreement with the outcome label supplied in the snapshot.",
    );
    out(
      `Not graded: ${String(r.immature)} immature, ${String(r.unknown)} unknown, ${String(r.ties)} tied. Abstentions among all ${String(r.eligible)} eligible calls: baseline ${String(r.baselineAbstentions)}, candidate ${String(r.candidateAbstentions)}.`,
    );
    out("Review only. No rule revised or promoted.");
    return 0;
  } catch (e) {
    out(e instanceof Error ? e.message : "Decision review failed.");
    return 1;
  }
}

/** Fewer paired calls than this cannot support a comparison. Fixed, not tuned. */
const MIN_PAIRED_CALLS = 30;

/**
 * Candidate hit rate minus baseline hit rate on the same calls, as an exact
 * 95% interval. Withheld below the floor, and when no call changed.
 */
export function pairedDifferenceLine(
  gained: number,
  lost: number,
  paired: number,
): string {
  if (paired < MIN_PAIRED_CALLS)
    return `Candidate minus baseline: too few paired calls to say (${String(paired)} of the ${String(MIN_PAIRED_CALLS)} needed).`;
  const interval = exactPairedDifference(gained, lost, paired);
  if (!interval)
    return `Candidate minus baseline: no call changed across ${String(paired)} paired calls, so there is nothing to compare.`;
  const points = (fraction: number) => {
    const value = Math.round(fraction * 1000) / 10;
    return `${value < 0 ? "-" : "+"}${Math.abs(value).toFixed(1)}`;
  };
  const [low, high] = interval;
  return `Candidate minus baseline hit rate: ${points(low)} to ${points(high)} percentage points (95% exact interval from the ${String(gained + lost)} ${gained + lost === 1 ? "call" : "calls"} that changed, ${String(paired)} paired calls). The candidate is better only if this interval is entirely above zero.`;
}

if (import.meta.main) process.exitCode = runOffline(process.argv.slice(2));
