import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  fakeFetch,
  IDS_CSV,
  PICKS_CSV,
  PLAYERS,
  PLAYERS_CSV,
  playersCsv,
  SHA_NEW,
  SHA_OLD,
} from "../testing/fixtures.ts";
import { ValueSource } from "./source.ts";

const COMMITS =
  "https://api.github.com/repos/dynastyprocess/data/commits?path=files/values-players.csv&per_page=100&page=1";
const raw = (sha: string, file: string) =>
  `https://raw.githubusercontent.com/dynastyprocess/data/${sha}/files/${file}.csv`;
const commit = (sha: string, date: string) => ({
  sha,
  commit: { committer: { date } },
});

const ROUTES = {
  [COMMITS]: [
    commit(SHA_OLD, "2025-01-03T09:00:00Z"),
    commit(SHA_NEW, "2026-11-13T09:47:01Z"),
  ],
  [raw(SHA_NEW, "db_playerids")]: IDS_CSV,
  [raw(SHA_NEW, "values-players")]: PLAYERS_CSV,
  [raw(SHA_NEW, "values-picks")]: PICKS_CSV,
  [raw(SHA_OLD, "values-players")]: playersCsv("2025-01-03", [
    ["Alpha Runner", "RB", 21.5, 5000, "9001"],
    ...PLAYERS.slice(1),
  ]),
  [raw(SHA_OLD, "values-picks")]: PICKS_CSV,
};

const root = mkdtempSync(join(tmpdir(), "dynasty-gm-values-"));
after(() => {
  rmSync(root, { recursive: true, force: true });
});
let count = 0;
const cacheDir = () => join(root, String(count++), "values");
const at = (iso: string) => () => new Date(iso);

describe("ValueSource", () => {
  it("lists snapshots newest first and finds the one published before a date", async () => {
    const source = new ValueSource({
      cacheDir: cacheDir(),
      fetch: fakeFetch(ROUTES),
    });
    assert.deepEqual(
      (await source.index()).map((snapshot) => snapshot.sha),
      [SHA_NEW, SHA_OLD],
    );
    assert.equal((await source.asOf("2026-11-13T09:47:01Z"))?.sha, SHA_NEW);
    assert.equal((await source.asOf("2026-11-13T09:47:00Z"))?.sha, SHA_OLD);
    assert.equal(await source.asOf("2024-12-31T00:00:00Z"), undefined);
  });

  it("builds each snapshot's table with the newest player-ID mapping", async () => {
    const source = new ValueSource({
      cacheDir: cacheDir(),
      fetch: fakeFetch(ROUTES),
    });
    const [latest, old] = await source.index();
    assert.ok(latest && old);
    assert.equal((await source.table(old, "1qb")).player("101")?.value, 5000);
    assert.equal((await source.table(old, "1qb")).asOf, "2025-01-03");
    assert.equal(
      (await source.table(latest, "1qb")).player("101")?.value,
      8000,
    );
  });

  it("caches files forever and the index for a day, in a private directory", async () => {
    const dir = cacheDir();
    const first = fakeFetch(ROUTES);
    const source = new ValueSource({
      cacheDir: dir,
      fetch: first,
      now: at("2026-11-19T00:00:00Z"),
    });
    const [latest] = await source.index();
    assert.ok(latest);
    await source.table(latest, "1qb");
    assert.equal(first.calls.length, 4);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, "index.json")).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(dir, SHA_NEW)).sort(), [
      "db_playerids.csv",
      "values-picks.csv",
      "values-players.csv",
    ]);

    const sameDay = fakeFetch(ROUTES);
    const again = new ValueSource({
      cacheDir: dir,
      fetch: sameDay,
      now: at("2026-11-19T23:00:00Z"),
    });
    await again.table(latest, "1qb");
    assert.deepEqual(sameDay.calls, []);

    const nextWeek = fakeFetch(ROUTES);
    const later = new ValueSource({
      cacheDir: dir,
      fetch: nextWeek,
      now: at("2026-11-26T00:00:00Z"),
    });
    await later.table(latest, "1qb");
    assert.deepEqual(nextWeek.calls, [COMMITS]);
  });

  it("does not cache a download that fails to parse, so a retry recovers", async () => {
    const dir = cacheDir();
    const options = { cacheDir: dir, now: at("2026-11-19T00:00:00Z") };
    for (const bad of ["", '"player","pos"\n"unterminated']) {
      const broken = new ValueSource({
        ...options,
        fetch: fakeFetch({ ...ROUTES, [raw(SHA_NEW, "values-players")]: bad }),
      });
      const [latest] = await broken.index();
      assert.ok(latest);
      await assert.rejects(broken.table(latest, "1qb"), {
        name: "ValueDataError",
      });
    }
    const fixed = new ValueSource({ ...options, fetch: fakeFetch(ROUTES) });
    const [latest] = await fixed.index();
    assert.ok(latest);
    assert.equal((await fixed.table(latest, "1qb")).player("101")?.value, 8000);
  });

  it("rejects a commit list that is not the expected shape", async () => {
    const source = new ValueSource({
      cacheDir: cacheDir(),
      fetch: fakeFetch({ [COMMITS]: [{ sha: "not-a-sha" }] }),
    });
    await assert.rejects(source.index(), /unexpected data/);
  });
});
