import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pairedComparisonLines, runOffline } from "./offline.ts";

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
test("redraft names a slot nobody can fill instead of giving no lineup", () => {
  const snapshot = JSON.parse(
    readFileSync(
      new URL("../tests/fixtures/redraft-ppr.example.json", import.meta.url),
      "utf8",
    ),
  ) as { slots: unknown[] };
  snapshot.slots.push({ id: "K", positions: ["K"], currentPlayerId: null });
  const dir = mkdtempSync(join(tmpdir(), "redraft-"));
  try {
    const path = join(dir, "lineup.json");
    writeFileSync(path, JSON.stringify(snapshot));
    const lines: string[] = [];
    assert.equal(
      runOffline(["redraft", path], (line) => lines.push(line)),
      0,
    );
    assert.match(lines.join("\n"), /66\.70 → 75\.40/);
    assert.ok(
      lines.includes("K: empty, counts as 0 (no available player left)"),
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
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
test("the paired comparison needs 30 calls", () => {
  // One call the candidate gained must not read as proof.
  assert.deepEqual(pairedComparisonLines(1, 0, 1), [
    "Candidate minus baseline: too few paired calls to say (1 of the 30 needed).",
  ]);
  assert.match(pairedComparisonLines(29, 0, 29).join("\n"), /too few paired/);
});
test("reports the observed difference and, separately, the share of changed calls that helped", () => {
  // 6 of 30 calls changed, all for the better: 20 points observed. The exact
  // lower bound on the share that helped is 0.025^(1/6) = 0.5407.
  assert.deepEqual(pairedComparisonLines(6, 0, 30), [
    "Candidate minus baseline hit rate: +20.0 percentage points observed on 30 paired calls.",
    "Share of the 6 changed calls the candidate got right: 100.0% (95% exact interval 54.1% to 100.0%). The interval is entirely above 50%: the candidate did better on these calls.",
  ]);
  assert.deepEqual(pairedComparisonLines(0, 6, 30), [
    "Candidate minus baseline hit rate: -20.0 percentage points observed on 30 paired calls.",
    "Share of the 6 changed calls the candidate got right: 0.0% (95% exact interval 0.0% to 45.9%). The interval is entirely below 50%: the candidate did worse on these calls.",
  ]);
  // The interval is on the share, not on the difference: it is never
  // presented as bounds on the hit-rate gain.
  assert.doesNotMatch(
    pairedComparisonLines(6, 0, 30)[0] ?? "",
    /interval|to \+/,
  );
});
test("a few changed calls, all in the candidate's favour, are not proof", () => {
  // An exact sign test on 4 of 4 or 5 of 5 is not significant; 6 of 6 is.
  for (const [gained, lost, paired] of [
    [4, 0, 30],
    [5, 0, 30],
    [4, 0, 100],
    [6, 1, 30],
    [5, 5, 40],
  ] as const)
    assert.match(
      pairedComparisonLines(gained, lost, paired)[1] ?? "",
      /The interval includes 50%: these calls do not show a difference\.$/,
    );
  assert.match(
    pairedComparisonLines(1, 0, 30)[1] ?? "",
    /^Share of the 1 changed call the candidate/,
  );
});
test("the conclusion comes from the bounds themselves, not their rounded print", () => {
  // In 1,000 paired calls both differences print as +0.5 or +0.6 points and
  // both differences are tiny, yet only six of six excludes an even split.
  assert.match(pairedComparisonLines(5, 0, 1000)[1] ?? "", /includes 50%/);
  assert.match(pairedComparisonLines(6, 0, 1000)[1] ?? "", /entirely above/);
});
test("the observed difference keeps its sign when it rounds to nothing", () => {
  // One call in 2,000 is 0.05 points either way. Rounding the signed value
  // sends the loss to +0.0 and the gain to +0.1.
  assert.match(pairedComparisonLines(0, 1, 2000)[0] ?? "", /: -0\.1 percent/);
  assert.match(pairedComparisonLines(1, 0, 2000)[0] ?? "", /: \+0\.1 percent/);
  assert.match(pairedComparisonLines(0, 1, 9000)[0] ?? "", /: -0\.0 percent/);
  assert.match(pairedComparisonLines(5, 5, 40)[0] ?? "", /: 0\.0 percent/);
});
test("an exact half rounds up, whatever the division does to it", () => {
  // 203 of 400 is 50.75 points; 203 / 400 * 1000 is 507.49999999999994.
  assert.match(
    pairedComparisonLines(203, 0, 400)[0] ?? "",
    /: \+50\.8 percent/,
  );
  assert.match(pairedComparisonLines(0, 203, 400)[0] ?? "", /: -50\.8 percent/);
  // The same share of changed calls: 203 right of 400 changed.
  assert.match(
    pairedComparisonLines(203, 197, 400)[1] ?? "",
    /got right: 50\.8% \(/,
  );
});
test("a bound that rounds to 50.0% shows which side of 50% it is on", () => {
  // 87 gained, 62 lost: the lower bound is 50.04%, so the conclusion is
  // "above" and the print must not read as touching 50%.
  assert.match(
    pairedComparisonLines(87, 62, 200)[1] ?? "",
    /\(95% exact interval >50\.0% to 66\.4%\)\. The interval is entirely above 50%/,
  );
  assert.match(
    pairedComparisonLines(62, 87, 200)[1] ?? "",
    /\(95% exact interval 33\.6% to <50\.0%\)\. The interval is entirely below 50%/,
  );
  // An even split is exactly 50.0% and stays unmarked.
  assert.match(
    pairedComparisonLines(5, 5, 40)[1] ?? "",
    /got right: 50\.0% \(/,
  );
});
test("no changed call is nothing to compare, not a zero-width interval", () => {
  const lines = pairedComparisonLines(0, 0, 40);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /no call changed/);
  assert.doesNotMatch(lines[0] ?? "", /interval|\+0\.0/);
});
test("rejects a fixture supplied to the wrong mode", () => {
  const r = run("redraft", "decision-review.example.json");
  assert.equal(r.code, 1);
  assert.match(r.output, /Unsupported snapshot/);
});
