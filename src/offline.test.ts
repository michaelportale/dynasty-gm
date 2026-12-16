import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pairedDifferenceLine, runOffline } from "./offline.ts";

const fixture = (file: string) =>
  fileURLToPath(new URL("../tests/fixtures/" + file, import.meta.url));
function run(command: string, name: string) {
  const lines: string[] = [];
  const code = runOffline([command, fixture(name)], (line) => lines.push(line));
  return { code, output: lines.join("\n") };
}
test("redraft snapshot runs through the CLI without market prices", () => {
  const r = run("redraft", "redraft-ppr.example.json");
  assert.equal(r.code, 0);
  assert.match(r.output, /66\.70 → 75\.40/);
  assert.match(r.output, /FLEX: Target Hog WR/);
  assert.match(r.output, /TE: Locked TE/);
  assert.doesNotMatch(r.output, /Locked Bench TE/);
});
test("learning CLI reports paired comparisons and preserves missing outcomes", () => {
  const r = run("learn", "decision-review.example.json");
  assert.equal(r.code, 0);
  assert.match(r.output, /Paired: 3\/5/);
  assert.match(r.output, /1 improved, 1 worsened/);
  assert.match(r.output, /1 unknown/);
  assert.match(r.output, /No rule revised or promoted/);
});
test("learning CLI will not compare on a handful of calls and says what a hit is", () => {
  const r = run("learn", "decision-review.example.json");
  assert.match(
    r.output,
    /^Candidate minus baseline: too few paired calls to say \(3 of the 30 needed\)\.$/m,
  );
  assert.doesNotMatch(r.output, /interval/);
  assert.match(
    r.output,
    /^A hit is agreement with the later market direction, not fantasy points or wins\.$/m,
  );
});
test("the paired difference needs 30 calls, then carries its interval", () => {
  // One call the candidate gained must not read as proof.
  assert.equal(
    pairedDifferenceLine(1, 0, 1),
    "Candidate minus baseline: too few paired calls to say (1 of the 30 needed).",
  );
  assert.match(pairedDifferenceLine(29, 0, 29), /too few paired calls/);
  // 3 gained, 0 lost of 30: 10 points, +/- 1.96 * sqrt(3 - 9/30) / 30.
  assert.equal(
    pairedDifferenceLine(3, 0, 30),
    "Candidate minus baseline hit rate: -0.7 to +20.7 percentage points (95% interval, 30 paired calls). The candidate is better only if this interval is entirely above zero.",
  );
  assert.match(pairedDifferenceLine(0, 0, 40), /: \+0\.0 to \+0\.0 percentage/);
});
test("rejects a fixture supplied to the wrong mode", () => {
  const r = run("redraft", "decision-review.example.json");
  assert.equal(r.code, 1);
  assert.match(r.output, /Unsupported snapshot/);
});
