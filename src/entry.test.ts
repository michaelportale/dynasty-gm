// Each command must do its work when run as a script. An entry check that
// silently evaluates to false exits 0 with no output, and tests that import
// the functions directly cannot see that.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { runOffline } from "./offline.ts";

const path = (file: string) =>
  fileURLToPath(new URL("../" + file, import.meta.url));
const run = (...args: string[]) =>
  spawnSync(process.execPath, args, { encoding: "utf8", timeout: 60_000 });

it("prints a lineup and a review when the offline commands are run as scripts", () => {
  const redraft = run(
    path("src/offline.ts"),
    "redraft",
    path("tests/fixtures/redraft-ppr.example.json"),
  );
  assert.equal(redraft.status, 0, redraft.stderr);
  assert.match(redraft.stdout, /^Full-PPR lineup · /);
  const learn = run(
    path("src/offline.ts"),
    "learn",
    path("tests/fixtures/decision-review.example.json"),
  );
  assert.equal(learn.status, 0, learn.stderr);
  // Exactly the lines the command produces, one per line and nothing else.
  const lines: string[] = [];
  runOffline(
    ["learn", path("tests/fixtures/decision-review.example.json")],
    (line) => lines.push(line),
  );
  assert.match(lines[0] ?? "", /^Decision review · /);
  assert.equal(learn.stdout, lines.join("\n") + "\n");
});

it("prints help when the league commands are run as a script", () => {
  const help = run(path("src/cli.ts"), "recon", "--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /recon/);
});

it("does nothing when a command module is only imported", () => {
  const imported = run(
    "--input-type=module",
    "--eval",
    // A module specifier is a URL: a native path breaks on "#" and on a
    // Windows drive letter.
    `await import(${JSON.stringify(new URL("./offline.ts", import.meta.url).href)}); await import(${JSON.stringify(new URL("./cli.ts", import.meta.url).href)});`,
    "redraft",
  );
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, "");
});
