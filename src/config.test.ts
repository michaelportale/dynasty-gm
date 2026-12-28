import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { z } from "zod";

import {
  ConfigError,
  DEFAULT_CONFIG_PATH,
  configDirectory,
  configPath,
  isPythonBlank,
  loadLeagueConfig,
  requireLeagueConfig,
} from "./config.ts";

// SYNTHETIC values only, matching tests/sleeper/league.test.json.
const VALID = {
  leagueId: "100000000000000001",
  userId: "700000000000000003",
  account: "manager_l",
  managerNames: { Manager_A: "Manager A", manager_b: "Manager B" },
};

const dir = mkdtempSync(join(tmpdir(), "dynasty-gm-config-"));
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

let count = 0;
function writeConfig(contents: unknown): string {
  const path = join(dir, `league-${String(count++)}.json`);
  writeFileSync(
    path,
    typeof contents === "string" || contents instanceof Uint8Array
      ? contents
      : JSON.stringify(contents),
  );
  return path;
}

describe("configPath", () => {
  it("defaults to .local/league.json at the repository root", () => {
    assert.equal(configPath({}), DEFAULT_CONFIG_PATH);
    assert.equal(
      DEFAULT_CONFIG_PATH,
      resolve(import.meta.dirname, "..", ".local", "league.json"),
    );
  });

  it("uses DYNASTY_GM_CONFIG when set", () => {
    assert.equal(
      configPath({ DYNASTY_GM_CONFIG: "/tmp/x.json" }),
      "/tmp/x.json",
    );
  });

  it("ignores an empty DYNASTY_GM_CONFIG", () => {
    assert.equal(configPath({ DYNASTY_GM_CONFIG: "" }), DEFAULT_CONFIG_PATH);
  });

  it("does not expose filesystem details if the selected directory disappears", () => {
    assert.throws(() => configDirectory(join(dir, "missing", "league.json")), {
      name: "ConfigError",
      message: "Could not resolve the league config directory.",
    });
  });
});

describe("loadLeagueConfig", () => {
  it("returns undefined when no config file exists", () => {
    assert.equal(loadLeagueConfig(join(dir, "missing.json")), undefined);
  });

  it("loads identity and lowercases manager handles", () => {
    const config = loadLeagueConfig(writeConfig(VALID));
    assert.deepEqual(config, {
      leagueId: "100000000000000001",
      userId: "700000000000000003",
      account: "manager_l",
      managerNames: new Map([
        ["manager_a", "Manager A"],
        ["manager_b", "Manager B"],
      ]),
    });
  });

  it("defaults managerNames to empty and drops unknown keys", () => {
    const identity = {
      leagueId: VALID.leagueId,
      userId: VALID.userId,
      account: VALID.account,
    };
    const config = loadLeagueConfig(
      writeConfig({ ...identity, _comment: "x", extraPrivateTerms: ["y"] }),
    );
    assert.deepEqual(config, { ...identity, managerNames: new Map() });
  });

  it("accepts the committed league.example.json template", () => {
    const example = resolve(import.meta.dirname, "..", "league.example.json");
    assert.equal(loadLeagueConfig(example)?.leagueId, "YOUR_SLEEPER_LEAGUE_ID");
  });

  it("rejects invalid JSON", () => {
    const path = writeConfig("{ not json");
    assert.throws(() => loadLeagueConfig(path), {
      name: "ConfigError",
      message: `League config at ${path} is unreadable or not valid JSON.`,
    });
  });

  it("rejects NaN and Infinity, which Python's json accepts (documented divergence)", () => {
    for (const literal of ["NaN", "Infinity", "-Infinity"]) {
      const path = writeConfig(
        `{"leagueId":"1","userId":"2","account":"3","x":${literal}}`,
      );
      assert.throws(() => loadLeagueConfig(path), {
        message: `League config at ${path} is unreadable or not valid JSON.`,
      });
    }
  });

  it("rejects a path that cannot be read as a file", () => {
    assert.throws(() => loadLeagueConfig(dir), {
      name: "ConfigError",
      message: `League config at ${dir} is unreadable or not valid JSON.`,
    });
  });

  it("rejects a file with a UTF-8 byte order mark, like config.py", () => {
    const path = writeConfig(`\uFEFF${JSON.stringify(VALID)}`);
    assert.throws(() => loadLeagueConfig(path), {
      message: `League config at ${path} is unreadable or not valid JSON.`,
    });
  });

  it("rejects bytes that are not valid UTF-8 instead of replacing them", () => {
    const json = Buffer.from(
      JSON.stringify({ ...VALID, managerNames: { a: "X" } }),
    );
    const path = writeConfig(json.map((byte) => (byte === 0x58 ? 0xff : byte)));
    assert.throws(() => loadLeagueConfig(path), {
      message: `League config at ${path} is unreadable or not valid JSON.`,
    });
  });

  for (const key of ["leagueId", "userId", "account"] as const) {
    for (const [label, value] of [
      ["missing", undefined],
      ["blank", "  "],
      ["not a string", 12345],
    ] as const) {
      it(`rejects ${key} that is ${label}`, () => {
        const path = writeConfig({ ...VALID, [key]: value });
        assert.throws(() => loadLeagueConfig(path), {
          name: "ConfigError",
          message: `League config at ${path} is missing '${key}'.`,
        });
      });
    }
  }

  // Blank means what Python's str.strip() removes, which differs from
  // String.prototype.trim(): U+001C-U+001F and U+0085 are whitespace in
  // Python, and U+FEFF is not.
  for (const [label, value] of [
    ["U+001F", "\u001F"],
    ["U+0085", "\u0085"],
    ["Python-only and shared whitespace", " \u001C\u3000\t"],
  ] as const) {
    it(`treats ${label} alone as blank, like config.py`, () => {
      const path = writeConfig({ ...VALID, account: value });
      assert.throws(() => loadLeagueConfig(path), {
        message: `League config at ${path} is missing 'account'.`,
      });
    });
  }

  it("does not treat U+FEFF as whitespace, like config.py", () => {
    const config = loadLeagueConfig(
      writeConfig({ ...VALID, account: "\uFEFF" }),
    );
    assert.equal(config?.account, "\uFEFF");
  });

  it("reports the first missing key in leagueId, userId, account order", () => {
    const path = writeConfig({ account: "manager_l" });
    assert.throws(() => loadLeagueConfig(path), {
      message: `League config at ${path} is missing 'leagueId'.`,
    });
  });

  it("treats a non-object document as missing leagueId", () => {
    const path = writeConfig([]);
    assert.throws(() => loadLeagueConfig(path), {
      message: `League config at ${path} is missing 'leagueId'.`,
    });
  });

  for (const [label, value] of [
    ["an array", ["Manager A"]],
    ["a string", "Manager A"],
    ["a map with a non-string name", { manager_a: 7 }],
  ] as const) {
    it(`rejects managerNames that is ${label}`, () => {
      const path = writeConfig({ ...VALID, managerNames: value });
      assert.throws(() => loadLeagueConfig(path), {
        name: "ConfigError",
        message: `League config at ${path} has an invalid 'managerNames'.`,
      });
    });
  }
});

describe("loadLeagueConfig with prototype-named handles", () => {
  const identity = '"leagueId":"1","userId":"2","account":"3"';

  it("keeps __proto__ and constructor handles like any other handle", () => {
    const path = writeConfig(
      `{${identity},"managerNames":{"__proto__":"Manager P","Constructor":"Manager C"}}`,
    );
    assert.deepEqual(
      loadLeagueConfig(path)?.managerNames,
      new Map([
        ["__proto__", "Manager P"],
        ["constructor", "Manager C"],
      ]),
    );
  });

  it("validates the name under a __proto__ handle", () => {
    const path = writeConfig(
      `{${identity},"managerNames":{"__proto__":{"x":"y"}}}`,
    );
    assert.throws(() => loadLeagueConfig(path), {
      message: `League config at ${path} has an invalid 'managerNames'.`,
    });
  });
});

describe("requireLeagueConfig", () => {
  it("returns the config when present", () => {
    assert.equal(requireLeagueConfig(writeConfig(VALID)).account, "manager_l");
  });

  it("explains how to create a missing config", () => {
    const path = join(dir, "missing.json");
    assert.throws(
      () => requireLeagueConfig(path),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(
          error.message,
          `No league config found at ${path}. Copy league.example.json there and fill it in.`,
        );
        return true;
      },
    );
  });
});

describe("isPythonBlank", () => {
  // Generated from Python's str.isspace() by tests/parity/generate.py; the
  // Python suite fails if it drifts from the running interpreter.
  const { codePoints } = z
    .object({ codePoints: z.array(z.number().int()) })
    .parse(
      JSON.parse(
        readFileSync(
          new URL("../tests/parity/python-whitespace.json", import.meta.url),
          "utf8",
        ),
      ),
    );
  const pythonWhitespace = new Set(codePoints);

  it("agrees with str.isspace() on every code point 0..0x10FFFF", () => {
    const mismatches: string[] = [];
    for (let codePoint = 0; codePoint <= 0x10ffff; codePoint++) {
      // Lone surrogates included: Python's isspace() is false for them.
      const character = String.fromCodePoint(codePoint);
      if (isPythonBlank(character) !== pythonWhitespace.has(codePoint)) {
        mismatches.push(`U+${codePoint.toString(16).toUpperCase()}`);
      }
    }
    assert.deepEqual(mismatches, []);
  });

  it("treats a string as blank only when every character is whitespace", () => {
    assert.equal(isPythonBlank(""), true);
    assert.equal(isPythonBlank(" \u001C\u0085\u3000"), true);
    assert.equal(isPythonBlank(" a "), false);
    assert.equal(isPythonBlank("\u0085\uFEFF"), false);
  });
});

describe("ruleNotes", () => {
  it("is absent unless the config names it", () => {
    assert.equal(loadLeagueConfig(writeConfig(VALID))?.ruleNotes, undefined);
  });

  it("loads season notes", () => {
    const ruleNotes = [{ season: 2031, note: "Synthetic scoring change." }];
    const config = loadLeagueConfig(writeConfig({ ...VALID, ruleNotes }));
    assert.deepEqual(config?.ruleNotes, ruleNotes);
  });

  it("rejects a note it cannot use", () => {
    for (const ruleNotes of [
      {},
      null,
      [{ season: "2031", note: "x" }],
      [{ season: 2031.5, note: "x" }],
      [{ season: 2031, note: "  " }],
      [{ season: 2031 }],
    ]) {
      assert.throws(
        () => loadLeagueConfig(writeConfig({ ...VALID, ruleNotes })),
        (error) =>
          error instanceof ConfigError && error.message.includes("ruleNotes"),
        JSON.stringify(ruleNotes),
      );
    }
  });
});
