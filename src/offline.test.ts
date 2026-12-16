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
  // Calls left out are not graded at all; the line must not call them wins.
  assert.match(r.output, /^Not graded: /m);
  assert.doesNotMatch(r.output, /graded as wins/);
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
  // 6 gained, 0 lost: the gained share of changed calls is at least
  // 0.025^(1/6) = 0.5407, so the difference is at least (2 * 0.5407 - 1) * 6/30.
  assert.equal(
    pairedDifferenceLine(6, 0, 30),
    "Candidate minus baseline hit rate: +1.6 to +20.0 percentage points (95% exact interval from the 6 calls that changed, 30 paired calls). The candidate is better only if this interval is entirely above zero.",
  );
});
test("a few changed calls, all in the candidate's favour, are not proof", () => {
  // An exact sign test on 4 of 4 or 5 of 5 is not significant; 6 of 6 is.
  assert.match(pairedDifferenceLine(4, 0, 30), /: -2\.7 to \+13\.3 percentage/);
  assert.match(
    pairedDifferenceLine(5, 0, 30),
    /: -0\.\d to \+16\.7 percentage/,
  );
  assert.match(pairedDifferenceLine(4, 0, 100), /: -0\.8 to \+4\.0 percentage/);
  assert.match(pairedDifferenceLine(6, 1, 30), /: -\d+\.\d to \+/);
  assert.match(pairedDifferenceLine(0, 6, 30), /: -20\.0 to -1\.6 percentage/);
  assert.match(pairedDifferenceLine(1, 0, 30), /from the 1 call that changed/);
});
test("no changed call is nothing to compare, not a zero-width interval", () => {
  const line = pairedDifferenceLine(0, 0, 40);
  assert.match(line, /no call changed/);
  assert.doesNotMatch(line, /interval|\+0\.0/);
});
test("rejects a fixture supplied to the wrong mode", () => {
  const r = run("redraft", "decision-review.example.json");
  assert.equal(r.code, 1);
  assert.match(r.output, /Unsupported snapshot/);
});
