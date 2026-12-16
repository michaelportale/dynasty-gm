import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runOffline } from "./offline.ts";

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
test("learning CLI gives the difference its interval and says what a hit is", () => {
  const r = run("learn", "decision-review.example.json");
  // One gained and one lost on three paired calls: 0 +/- 1.96 * sqrt(2) / 3.
  assert.match(
    r.output,
    /^Candidate minus baseline: -92\.4 to \+92\.4 points \(95% interval, 3 paired calls\)\. The candidate is better only if this interval is entirely above zero\.$/m,
  );
  assert.match(
    r.output,
    /^A hit is agreement with the later market direction, not fantasy points or wins\.$/m,
  );
});
test("rejects a fixture supplied to the wrong mode", () => {
  const r = run("redraft", "decision-review.example.json");
  assert.equal(r.code, 1);
  assert.match(r.output, /Unsupported snapshot/);
});
