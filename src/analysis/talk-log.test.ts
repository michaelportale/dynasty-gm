import assert from "node:assert/strict";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Trade } from "../domain/types.ts";
import { SHA_NEW, table } from "../testing/fixtures.ts";
import { journalIsEmpty } from "./journal-storage.ts";
import { scoreTrade } from "./evaluator.ts";
import { readDecisions, saveDecision } from "./journal.ts";
import {
  readTalkLog,
  saveTalkEntry,
  type NewTalkEntry,
  type TalkEntry,
} from "./talk-log.ts";

const scope = { leagueId: "demo-league", userId: "demo-user" };
const words = 'He said "no"\nthen 🙃';
const round = {
  scope,
  sequence: 1,
  loggedAt: "2026-11-14T12:00:00.000Z",
  kind: "round",
  talkId: null,
  content: {
    leaguemate: { userId: "demo-mate", name: "Invented Manager" },
    date: "2026-11-14",
    give: {
      assets: [
        {
          asset: { kind: "player", playerId: "101" },
          label: "Invented Player",
        },
      ],
      loose: "maybe a late pick",
    },
    get: {
      assets: [
        {
          asset: {
            kind: "draft_pick",
            season: 2027,
            round: 1,
            originalRosterId: 2,
          },
          label: "2027 1st",
          originalUserId: "demo-mate",
        },
      ],
    },
    me: { temperature: "warm" },
    them: { temperature: "cold", said: words },
    ended: { as: "died", reason: "Too far apart." },
  },
} satisfies NewTalkEntry;
const second = {
  ...round,
  sequence: 2,
  loggedAt: "2026-11-15T12:00:00.000Z",
} satisfies NewTalkEntry;

function sandbox(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "talks-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return { directory: join(root, "journal") };
}
function talkFolder(directory: string): string {
  const [folder] = readdirSync(directory);
  assert.ok(folder);
  return join(directory, folder);
}
const file = (directory: string, entry: TalkEntry) =>
  join(talkFolder(directory), entry.id + ".json");

test("round trips a full round", (t) => {
  const o = sandbox(t);
  const saved = saveTalkEntry(round, o);
  assert.ok(saved.created);
  assert.deepEqual(saved.entry, { ...round, version: 1, id: saved.entry.id });
  assert.deepEqual(readTalkLog(scope, o), {
    entries: [saved.entry],
    damaged: [],
  });
  assert.equal(statSync(file(o.directory, saved.entry)).mode & 0o777, 0o600);
  assert.equal(statSync(talkFolder(o.directory)).mode & 0o777, 0o700);
});

test("does not overwrite", (t) => {
  const o = sandbox(t);
  const first = saveTalkEntry(round, o);
  const again = saveTalkEntry(
    { ...round, loggedAt: "2026-11-16T12:00:00.000Z" },
    o,
  );
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.deepEqual(again.entry, first.entry);
  assert.equal(readdirSync(talkFolder(o.directory)).length, 1);
});

test("sorts by the time logged, then the sequence", (t) => {
  const o = sandbox(t);
  // An offset puts this later as text but earlier as an instant.
  const early = { ...round, loggedAt: "2026-11-14T13:00:00+05:00" };
  for (const entry of [
    second,
    { ...round, sequence: 3 },
    round,
    { ...early, sequence: 4 },
  ])
    saveTalkEntry(entry, o);
  assert.deepEqual(
    readTalkLog(scope, o).entries.map((x) => x.sequence),
    [4, 1, 3, 2],
  );
});

test("keeps a retraction", (t) => {
  const o = sandbox(t);
  const { entry } = saveTalkEntry(
    {
      scope,
      sequence: 2,
      loggedAt: round.loggedAt,
      kind: "retraction",
      retracts: "a".repeat(64),
      reason: "Wrong manager.",
    },
    o,
  );
  assert.deepEqual(readTalkLog(scope, o).entries, [entry]);
});

test("reads nothing without creating a folder", (t) => {
  const o = sandbox(t);
  assert.deepEqual(readTalkLog(scope, o), { entries: [], damaged: [] });
  assert.throws(() => statSync(o.directory), { code: "ENOENT" });
});

test("refuses an invalid entry without repeating its words", (t) => {
  const o = sandbox(t);
  const secret = "PrivateWords";
  const content = { ...round.content, them: { said: secret } };
  const asset = round.content.give.assets[0];
  assert.ok(asset);
  for (const bad of [
    { ...round, sequence: 0, content },
    { ...round, sequence: 1.5, content },
    { ...round, loggedAt: "2026-11-14", content },
    { ...round, [secret]: true },
    { ...round, content: { ...content, date: "2026-02-30" } },
    { ...round, content: { ...content, [secret]: 1 } },
    { ...round, content: { ...content, me: { said: "" } } },
    { ...round, content: { ...content, give: { assets: [], loose: "" } } },
    { ...round, content: { ...content, ended: { as: "died", reason: "" } } },
    {
      ...round,
      content: { ...content, leaguemate: { userId: "demo-mate", name: "" } },
    },
    {
      ...round,
      content: { ...content, give: { assets: [{ ...asset, label: "" }] } },
    },
    {
      ...round,
      content: {
        ...content,
        give: {
          assets: [{ ...asset, asset: { ...asset.asset, [secret]: 1 } }],
        },
      },
    },
  ])
    assert.throws(
      () => saveTalkEntry(bad as unknown as NewTalkEntry, o),
      (e) =>
        e instanceof Error &&
        e.message === "Invalid trade talk entry." &&
        e.cause === undefined,
    );
  assert.throws(() => statSync(o.directory), { code: "ENOENT" });
});

test("skips a damaged file", (t) => {
  const o = sandbox(t);
  const first = saveTalkEntry(round, o).entry;
  const kept = saveTalkEntry(second, o).entry;
  const path = file(o.directory, first);
  const stored = readFileSync(path, "utf8");
  const reads = (damaged: string) => {
    assert.deepEqual(readTalkLog(scope, o), {
      entries: [kept],
      damaged: [damaged.slice(0, 8)],
    });
  };
  writeFileSync(path, stored.replace("maybe", "Maybe"));
  reads(first.id);
  writeFileSync(path, stored.slice(1));
  reads(first.id);
  // Saving it again must not pass the damaged file off as saved.
  assert.throws(
    () => saveTalkEntry(round, o),
    (e) =>
      e instanceof Error &&
      e.message === `A saved round is damaged: ${first.id.slice(0, 8)}.` &&
      e.cause === undefined,
  );
  writeFileSync(path, stored);
  chmodSync(path, 0o644);
  reads(first.id);
  chmodSync(path, 0o600);
  assert.equal(readTalkLog(scope, o).entries.length, 2);
  rmSync(path);
  symlinkSync(file(o.directory, kept), path);
  reads(first.id);
  rmSync(path);
  writeFileSync(join(talkFolder(o.directory), "notes.txt"), "stray");
  reads("notes.txt");
  rmSync(join(talkFolder(o.directory), "notes.txt"));
  // A sound record under another name does not fit its ID.
  writeFileSync(
    join(talkFolder(o.directory), "b".repeat(64) + ".json"),
    stored,
    {
      mode: 0o600,
    },
  );
  reads("b".repeat(64));
});

test("reads past the files macOS and an unfinished write leave", (t) => {
  const o = sandbox(t);
  saveTalkEntry(round, o);
  for (const name of [
    ".DS_Store",
    "._.DS_Store",
    ".pending-00000000-0000-0000-0000-000000000000",
  ])
    writeFileSync(join(talkFolder(o.directory), name), "left");
  assert.deepEqual(readTalkLog(scope, o).damaged, []);
});

test("keeps other scopes apart", (t) => {
  const o = sandbox(t);
  const saved = saveTalkEntry(round, o).entry;
  for (const other of [
    { ...scope, leagueId: "other-league" },
    { ...scope, userId: "other-user" },
  ])
    assert.deepEqual(readTalkLog(other, o), { entries: [], damaged: [] });
  // A file copied between scopes is not read as the other scope's.
  const other = { ...scope, userId: "other-user" };
  const own = talkFolder(o.directory);
  saveTalkEntry({ ...round, scope: other }, o);
  const theirs = readdirSync(o.directory)
    .map((name) => join(o.directory, name))
    .find((path) => path !== own);
  assert.ok(theirs);
  writeFileSync(
    join(theirs, saved.id + ".json"),
    readFileSync(join(own, saved.id + ".json")),
    { mode: 0o600 },
  );
  assert.deepEqual(readTalkLog(other, o).damaged, [saved.id.slice(0, 8)]);
});

test("refuses a folder inside Git", () => {
  const directory = join(process.cwd(), ".local", "journal");
  assert.throws(() => saveTalkEntry(round, { directory }), /git|repository/i);
});

test("a missing journal is empty wherever it would be, and an unsafe one is refused", (t) => {
  const parent = join(sandbox(t).directory, "..", "repository");
  const directory = join(parent, "journal");
  mkdirSync(join(parent, ".git"), { recursive: true, mode: 0o700 });
  assert.equal(journalIsEmpty(directory), true);
  assert.throws(() => saveTalkEntry(round, { directory }), /repository/i);
  assert.equal(fs.existsSync(directory), false);
  mkdirSync(directory, { mode: 0o700 });
  assert.throws(() => journalIsEmpty(directory), /repository/i);

  // A link is there even when what it points to is not.
  const dangling = parent + "-dangling";
  symlinkSync(parent + "-missing", dangling);
  assert.throws(() => journalIsEmpty(dangling), /link/i);
  const safe = parent + "-safe";
  mkdirSync(join(safe, "journal"), { recursive: true, mode: 0o700 });
  symlinkSync(safe, parent + "-link");
  assert.throws(
    () => journalIsEmpty(join(parent + "-link", "journal")),
    /link/i,
  );
});

test("refuses a symbolic link and a shared folder", (t) => {
  const o = sandbox(t);
  mkdirSync(o.directory, { mode: 0o700 });
  const link = o.directory + "-link";
  symlinkSync(o.directory, link);
  const linked = { directory: join(link, "child") };
  assert.throws(() => saveTalkEntry(round, linked), /link/i);
  assert.throws(() => journalIsEmpty(link), /link/i);
  chmodSync(o.directory, 0o755);
  assert.throws(() => saveTalkEntry(round, o), /private|permission/i);
  assert.throws(() => readTalkLog(scope, o), /private|permission/i);
  assert.throws(() => journalIsEmpty(o.directory), /private|permission/i);
  assert.throws(() => journalIsEmpty("relative/journal"), /absolute/i);
});

test("leaves decisions alone", (t) => {
  const o = sandbox(t);
  const saved = saveTalkEntry(round, o).entry;
  const path = file(o.directory, saved);
  const decidedAt = "2026-11-14T12:00:00.000Z";
  const decisions = { ...scope, rosterId: 1 };
  const trade: Trade = {
    leagueId: scope.leagueId,
    id: "offer/1",
    completedAt: decidedAt,
    sides: [
      {
        rosterId: 1,
        sends: [{ asset: { kind: "player", playerId: "102" }, toRosterId: 2 }],
      },
      {
        rosterId: 2,
        sends: [{ asset: { kind: "player", playerId: "101" }, toRosterId: 1 }],
      },
    ],
  };
  const options = { ...o, now: new Date("2026-11-30T00:00:00Z") };
  saveDecision(
    decisions,
    {
      trade,
      observedAt: decidedAt,
      decidedAt,
      decision: "pass",
      reason: "Synthetic.",
      unresolvedFaab: [],
      market: {
        snapshot: { sha: SHA_NEW, committedAt: "2026-11-13T12:00:00.000Z" },
        format: "1qb",
        asOf: "2026-11-13",
      },
      baseline: scoreTrade(trade, {
        rosterId: 1,
        evaluationTime: decidedAt,
        values: table(),
      }),
      rosterEvidence: {},
      offerEvidence: {},
    },
    options,
  );
  const reasons = () => readDecisions(decisions, options).map((d) => d.reason);
  assert.deepEqual(reasons(), ["Synthetic."]);
  writeFileSync(path, "damaged");
  assert.deepEqual(readTalkLog(scope, o).damaged, [saved.id.slice(0, 8)]);
  assert.deepEqual(reasons(), ["Synthetic."]);
});

test("lists damaged files in order", (t) => {
  const o = sandbox(t);
  saveTalkEntry(round, o);
  const names = ["b".repeat(64) + ".json", "a".repeat(64) + ".json", "Z.txt"];
  for (const name of names)
    writeFileSync(join(talkFolder(o.directory), name), "damaged");
  assert.deepEqual(readTalkLog(scope, o).damaged, [
    "Z.txt",
    "a".repeat(8),
    "b".repeat(8),
  ]);
});

test("does not report a failed read as damage", (t) => {
  const o = sandbox(t);
  saveTalkEntry(round, o);
  const real = fs.openSync;
  let code = "EMFILE";
  const mocked = t.mock.method(
    fs,
    "openSync",
    (...args: Parameters<typeof fs.openSync>) => {
      if (String(args[0]).endsWith(".json"))
        throw Object.assign(new Error("Synthetic fault."), { code });
      return real(...args);
    },
  );
  syncBuiltinESMExports();
  try {
    for (code of ["EMFILE", "EIO"]) {
      assert.throws(() => readTalkLog(scope, o), { code });
      assert.throws(() => saveTalkEntry(round, o), { code });
    }
    for (code of ["EACCES", "EPERM", "ELOOP"])
      assert.equal(readTalkLog(scope, o).damaged.length, 1, code);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});

test("journalIsEmpty", (t) => {
  const o = sandbox(t);
  assert.equal(journalIsEmpty(o.directory), true);
  mkdirSync(o.directory, { mode: 0o700 });
  writeFileSync(join(o.directory, ".DS_Store"), "finder");
  assert.equal(journalIsEmpty(o.directory), true);
  saveTalkEntry(round, o);
  assert.equal(journalIsEmpty(o.directory), false);
});

test("a linked folder is refused, not read as empty", (t) => {
  const o = sandbox(t);
  mkdirSync(o.directory, { mode: 0o700 });
  const elsewhere = o.directory + "-elsewhere";
  mkdirSync(elsewhere, { mode: 0o700 });
  symlinkSync(elsewhere, join(o.directory, "a".repeat(64)));
  assert.throws(() => journalIsEmpty(o.directory), /link/i);
});

test("says a round may have been saved when the directory sync fails", (t) => {
  const o = sandbox(t);
  const real = fs.fsyncSync;
  let calls = 0;
  const mocked = t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (++calls === 2) throw new Error("Synthetic fault.");
    real(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => saveTalkEntry(round, o), {
      message:
        "This may have been saved. Run `talks` to check before you run the command again.",
    });
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(saveTalkEntry(round, o).created, false);
});
