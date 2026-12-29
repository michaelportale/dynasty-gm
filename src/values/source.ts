/**
 * Fetches DynastyProcess value files and caches them locally.
 *
 * The data repository commits a new values file about once a week, so its
 * commit history is a record of what the market said on a given date. A
 * snapshot is one commit; `asOf` returns the last one published before a
 * point in time, which is what makes an honest backtest possible.
 *
 * Files at a commit never change, so they are cached forever. The commit
 * index is refreshed when it is more than a day old.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { getJson, getText, type Fetch } from "../net.ts";
import { parseCsv, ValueDataError } from "./csv.ts";
import {
  parseKickers,
  parsePlayerIds,
  ValueTable,
  type ValueFormat,
} from "./dynastyprocess.ts";

const COMMITS =
  "https://api.github.com/repos/dynastyprocess/data/commits?path=files/values-players.csv&per_page=100&page=";
const RAW = "https://raw.githubusercontent.com/dynastyprocess/data";
const INDEX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_INDEX_PAGES = 20;

export interface Snapshot {
  readonly sha: string;
  /** When the commit was published, ISO 8601 UTC. */
  readonly committedAt: string;
}

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const CommitPage = z.array(
  z.object({
    sha: Sha,
    commit: z.object({ committer: z.object({ date: z.iso.datetime() }) }),
  }),
);
const IndexFile = z.object({
  fetchedAt: z.iso.datetime(),
  snapshots: z.array(z.object({ sha: Sha, committedAt: z.iso.datetime() })),
});

export class ValueSource {
  readonly #cacheDir: string;
  readonly #fetch: Fetch;
  readonly #now: () => Date;
  #index: readonly Snapshot[] | undefined;
  #ids: ReadonlyMap<string, string> | undefined;
  #kickers: ReadonlyMap<string, string> | undefined;

  constructor(options: { cacheDir: string; fetch?: Fetch; now?: () => Date }) {
    this.#cacheDir = options.cacheDir;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? (() => new Date());
  }

  /** Every published snapshot, newest first. */
  async index(): Promise<readonly Snapshot[]> {
    if (this.#index) return this.#index;
    const path = join(this.#cacheDir, "index.json");
    const cached = IndexFile.safeParse(readJson(path));
    if (
      cached.success &&
      this.#now().getTime() - Date.parse(cached.data.fetchedAt) <
        INDEX_MAX_AGE_MS
    ) {
      return (this.#index = cached.data.snapshots);
    }
    const snapshots: Snapshot[] = [];
    for (let page = 1; page <= MAX_INDEX_PAGES; page++) {
      const commits = await getJson(
        `${COMMITS}${String(page)}`,
        CommitPage,
        this.#fetch,
      );
      for (const { sha, commit } of commits) {
        snapshots.push({ sha, committedAt: commit.committer.date });
      }
      if (commits.length < 100) break;
    }
    snapshots.sort((a, b) => b.committedAt.localeCompare(a.committedAt));
    writeAtomic(
      path,
      JSON.stringify({ fetchedAt: this.#now().toISOString(), snapshots }),
    );
    return (this.#index = snapshots);
  }

  /** The newest snapshot published at or before `time`, if any. */
  async asOf(time: string): Promise<Snapshot | undefined> {
    const at = Date.parse(time);
    return (await this.index()).find(
      (snapshot) => Date.parse(snapshot.committedAt) <= at,
    );
  }

  async table(snapshot: Snapshot, format: ValueFormat): Promise<ValueTable> {
    const [latest] = await this.index();
    // Player IDs only ever gain rows, so the newest mapping serves every snapshot.
    if (!this.#ids || !this.#kickers) {
      const csv = await this.#file((latest ?? snapshot).sha, "db_playerids");
      this.#ids = parsePlayerIds(csv);
      this.#kickers = parseKickers(csv);
    }
    return new ValueTable({
      playersCsv: await this.#file(snapshot.sha, "values-players"),
      picksCsv: await this.#file(snapshot.sha, "values-picks"),
      sleeperIdByFpId: this.#ids,
      kickers: this.#kickers,
      format,
    });
  }

  async #file(
    sha: string,
    name: "values-players" | "values-picks" | "db_playerids",
  ): Promise<string> {
    const path = join(this.#cacheDir, Sha.parse(sha), `${name}.csv`);
    try {
      return readFileSync(path, "utf8");
    } catch {
      const text = await getText(
        `${RAW}/${sha}/files/${name}.csv`,
        this.#fetch,
      );
      // A file is cached forever, so never keep one that does not parse.
      if (parseCsv(text).length === 0) {
        throw new ValueDataError("The value source returned an empty file.");
      }
      writeAtomic(path, text);
      return text;
    }
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Private directory, and a rename so an interrupted write leaves no partial file. */
function writeAtomic(path: string, contents: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${String(process.pid)}.tmp`;
    writeFileSync(temporary, contents, { mode: 0o600 });
    renameSync(temporary, path);
  } catch (e) {
    // The system's own message holds the full private path, so give its code.
    const code =
      e instanceof Error && "code" in e && typeof e.code === "string"
        ? ` (${e.code})`
        : "";
    throw new ValueDataError(
      `The value cache could not be written${code}. Check the "values" folder beside your league config and the free disk space.`,
      { cause: e },
    );
  }
}
