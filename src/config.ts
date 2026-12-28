/**
 * Private league identity, loaded at runtime from a git-ignored file.
 *
 * Shares the reader's config location and error messages.
 * The default path is <repo>/.local/league.json. Set
 * DYNASTY_GM_CONFIG to override it. See league.example.json for the shape.
 */
import { readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const DEFAULT_CONFIG_PATH = fileURLToPath(
  new URL("../.local/league.json", import.meta.url),
);

export interface LeagueConfig {
  readonly leagueId: string;
  readonly userId: string;
  readonly account: string;
  /** Lowercased Sleeper display name to the name shown in reports. */
  readonly managerNames: ReadonlyMap<string, string>;
  /** Rule changes the reader of an answer should weigh; absent when none. */
  readonly ruleNotes?: readonly RuleNote[] | undefined;
}

export interface RuleNote {
  readonly season: number;
  readonly note: string;
}

/** Safe, application-authored messages only; never echoes file contents. */
export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

// Strict decoding, like Python's read_text(encoding="utf-8"): invalid bytes
// are an error rather than U+FFFD, and a byte order mark is kept so that
// JSON.parse rejects it as json.loads does.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// Exactly the characters Python's str.isspace() accepts, so "blank" means
// what config.py's str.strip() means (String.prototype.trim() differs).
const PYTHON_WHITESPACE =
  // eslint-disable-next-line no-control-regex -- U+001C-U+001F are Python whitespace.
  /^[\t\n\v\f\r\u001C-\u0020\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]*$/u;

/** True when config.py's `not value.strip()` would be true. Exported for tests. */
export function isPythonBlank(value: string): boolean {
  return PYTHON_WHITESPACE.test(value);
}

const nonBlank = z.string().refine((value) => !isPythonBlank(value));

// Checked by hand rather than with z.record(): zod skips a "__proto__" key
// (to protect its output object), which would silently drop that handle and
// leave its value unvalidated. JSON.parse makes "__proto__" an own property,
// so Object.values and Object.entries see it.
const ManagerNames = z.custom<Readonly<Record<string, string>>>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((name: unknown) => typeof name === "string"),
);

// Key order matters: the first failing key is the one reported.
const LeagueConfigFile = z.object({
  leagueId: nonBlank,
  userId: nonBlank,
  account: nonBlank,
  managerNames: ManagerNames.optional(),
  ruleNotes: z
    .array(z.object({ season: z.number().int().positive(), note: nonBlank }))
    .optional(),
});

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.DYNASTY_GM_CONFIG;
  return override === undefined || override === ""
    ? DEFAULT_CONFIG_PATH
    : override;
}

/** Resolve the parent as the OS did for the config, before join can collapse a link followed by "..". */
export function configDirectory(path: string): string {
  try {
    return realpathSync.native(dirname(path));
  } catch {
    throw new ConfigError("Could not resolve the league config directory.");
  }
}

/** Returns undefined when no config file exists; throws ConfigError if invalid. */
export function loadLeagueConfig(
  path: string = configPath(),
): LeagueConfig | undefined {
  let data: unknown;
  try {
    data = JSON.parse(utf8.decode(readFileSync(path)));
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    // No `cause`: JSON.parse errors quote the file's (private) contents.
    throw new ConfigError(
      `League config at ${path} is unreadable or not valid JSON.`,
    );
  }

  const result = LeagueConfigFile.safeParse(data);
  if (!result.success) {
    const key = result.error.issues[0]?.path[0];
    throw new ConfigError(
      key === "managerNames" || key === "ruleNotes"
        ? `League config at ${path} has an invalid '${key}'.`
        : `League config at ${path} is missing '${typeof key === "string" ? key : "leagueId"}'.`,
    );
  }

  const { leagueId, userId, account, managerNames, ruleNotes } = result.data;
  return {
    leagueId,
    userId,
    account,
    managerNames: new Map(
      Object.entries(managerNames ?? {}).map(([handle, name]) => [
        handle.toLowerCase(),
        name,
      ]),
    ),
    ...(ruleNotes && { ruleNotes }),
  };
}

export function requireLeagueConfig(path: string = configPath()): LeagueConfig {
  const config = loadLeagueConfig(path);
  if (config === undefined) {
    throw new ConfigError(
      `No league config found at ${path}. Copy league.example.json there and fill it in.`,
    );
  }
  return config;
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
