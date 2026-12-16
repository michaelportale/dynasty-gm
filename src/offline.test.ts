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
test("rejects a fixture supplied to the wrong mode", () => {
  const r = run("redraft", "decision-review.example.json");
  assert.equal(r.code, 1);
  assert.match(r.output, /Unsupported snapshot/);
});
