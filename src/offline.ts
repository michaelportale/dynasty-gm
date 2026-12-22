import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { solveRedraftLineup } from "./analysis/redraft-lineup.ts";
import { isEntry } from "./entry.ts";
import { exactShare, reviewDecisions } from "./analysis/decision-review.ts";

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
        `${item.slotId}: ${item.playerId ?? "empty, counts as 0 (no available player left)"}${current.get(item.slotId) === item.playerId ? "" : " (change)"}`,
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
    // Not forEach(out): the default `out` is console.log, which would also
    // print the index and the array it is handed.
    for (const line of pairedComparisonLines(r.gained, r.lost, r.paired))
      out(line);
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
 * The comparison on the same calls, as two separate quantities: the observed
 * difference in hit rate, and the share of changed calls the candidate got
 * right with its exact 95% interval. Only the share carries an interval and
 * the conclusion, which is drawn from the bounds before they are rounded.
 * Withheld below the floor, and when no call changed.
 */
export function pairedComparisonLines(
  gained: number,
  lost: number,
  paired: number,
): string[] {
  if (paired < MIN_PAIRED_CALLS)
    return [
      `Candidate minus baseline: too few paired calls to say (${String(paired)} of the ${String(MIN_PAIRED_CALLS)} needed).`,
    ];
  const changed = gained + lost;
  if (changed === 0)
    return [
      `Candidate minus baseline: no call changed across ${String(paired)} paired calls, so there is nothing to compare.`,
    ];
  const tenths = (fraction: number) => Math.round(fraction * 1000) / 10;
  // The sign comes from the counts and the size is rounded on its own:
  // rounding a signed half goes toward zero, which printed a loss as +0.0.
  // A count over a count is scaled before it is divided, so an exact half
  // rounds up: 203 / 400 * 1000 is a hair under 507.5.
  const share = (count: number, of: number) =>
    (Math.round((count * 1000) / of) / 10).toFixed(1);
  const size = share(Math.abs(gained - lost), paired);
  const sign = gained > lost ? "+" : gained < lost ? "-" : "";
  const percent = (fraction: number) => `${tenths(fraction).toFixed(1)}%`;
  // A bound that is not 50% but prints as 50.0% says which side it is on,
  // so the numbers shown agree with the conclusion drawn from them.
  const bound = (fraction: number) =>
    (fraction !== 0.5 && tenths(fraction) === 50
      ? fraction > 0.5
        ? ">"
        : "<"
      : "") + percent(fraction);
  const [low, high] = exactShare(gained, changed);
  const conclusion =
    low > 0.5
      ? "is entirely above 50%: the candidate did better on these calls."
      : high < 0.5
        ? "is entirely below 50%: the candidate did worse on these calls."
        : "includes 50%: these calls do not show a difference.";
  return [
    `Candidate minus baseline hit rate: ${sign}${size} percentage points observed on ${String(paired)} paired calls.`,
    `Share of the ${String(changed)} changed ${changed === 1 ? "call" : "calls"} the candidate got right: ${share(gained, changed)}% (95% exact interval ${bound(low)} to ${bound(high)}). The interval ${conclusion}`,
  ];
}

if (isEntry(import.meta.url))
  process.exitCode = runOffline(process.argv.slice(2));
