// Guards the CI contract: `npm run lint` (the command CI runs) must fail on
// warnings, not only errors. ESLint exits 0 when every problem is a warning,
// and unused eslint-disable directives are reported as warnings by default.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";

describe("npm run lint", () => {
  it("fails when the only problem is a warning", () => {
    const result = spawnSync(
      "npm",
      [
        "run",
        "--silent",
        "lint",
        "--",
        "--stdin",
        "--stdin-filename",
        "lint-probe.mjs",
      ],
      {
        input: "// eslint-disable-next-line no-console\nexport const x = 1;\n",
        encoding: "utf8",
      },
    );
    assert.equal(result.error, undefined);
    assert.match(result.stdout, /Unused eslint-disable directive/);
    assert.notEqual(result.status, 0);
  });
});
