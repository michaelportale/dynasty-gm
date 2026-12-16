// The demo page is generated from the real commands and SYNTHETIC inputs.
// This runs the generator so it cannot rot unnoticed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(
  new URL("../scripts/demo/preview.mts", import.meta.url),
);

it("generates a self-contained demo page and refuses to overwrite one", () => {
  const dir = mkdtempSync(join(tmpdir(), "dynasty-gm-demo-"));
  try {
    const target = join(dir, "preview.html");
    const first = spawnSync(process.execPath, [script, target], {
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(first.status, 0, first.stderr);
    const page = readFileSync(target, "utf8");
    assert.doesNotMatch(page, /ENGINE_DATA/);
    assert.doesNotMatch(page, /https?:\/\//);
    assert.match(page, /"Projected · No\. 7 vs No\. 2 roster 2 \(Owls\)"/);
    // The Comets' record comes from the shared standings: 5 wins of 13, then
    // a loss this week. A league with more wins than games would read 7–7.
    assert.match(page, /"5–9; 1500\.00 PF\."/);
    // The official bracket shows the confirmed matchup, not a decline.
    assert.match(
      page,
      /"official":\["Confirmed · roster 2 \(Owls\) · round 1"/,
    );
    // At a tied score the smallest flip is one cent, not the Comets' own game.
    assert.match(page, /for roster 2 \(Owls\) rises by 0\.01 points/);
    assert.match(page, /Full-PPR lineup · 66\.70 → 75\.40/);
    assert.match(page, /Candidate minus baseline: too few paired calls to say/);
    const second = spawnSync(process.execPath, [script, target], {
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.notEqual(second.status, 0);
    assert.equal(readFileSync(target, "utf8"), page);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
