import assert from "node:assert/strict";
import { test } from "node:test";
import type { RoundContent, TalkEntry } from "./talk-log.ts";
import * as talks from "./talks.ts";
import { fits, viewTalk, type Talk } from "./talks.ts";

type RoundEntry = Extract<TalkEntry, { kind: "round" }>;
type Extra = Partial<Omit<RoundEntry, "content" | "kind">>;

/** Newest first. Most tests use one league. */
const LEAGUES = ["next-league", "demo-league"];
const buildTalks = (entries: readonly TalkEntry[]) =>
  talks.buildTalks(entries, LEAGUES);
const findRound = (entries: readonly TalkEntry[], prefix: string) =>
  talks.findRound(entries, prefix, LEAGUES);
const repeatOf = (
  entries: readonly TalkEntry[],
  content: RoundContent,
  target: Parameters<typeof talks.repeatOf>[2],
) => talks.repeatOf(entries, content, target, LEAGUES);

const MATE = { userId: "demo-mate", name: "Invented Manager" };
const player = (playerId: string, label: string) => ({
  asset: { kind: "player" as const, playerId },
  label,
});
const ALPHA = { assets: [player("101", "Alpha Runner")] };
const BRAVO = { assets: [player("102", "Bravo Catcher")] };

/** A round logged in December, whatever day it is about. */
function entry(
  sequence: number,
  date: string,
  content: Partial<RoundContent> = { me: { temperature: "warm" } },
  extra: Extra = {},
): RoundEntry {
  return {
    version: 1,
    kind: "round",
    id: `id-${String(sequence)}`,
    scope: { leagueId: "demo-league", userId: "demo-user" },
    sequence,
    loggedAt: `2026-12-01T12:00:${String(sequence).padStart(2, "0")}.000Z`,
    talkId: null,
    content: { leaguemate: MATE, date, ...content },
    ...extra,
  };
}
function retraction(sequence: number, retracts: string): TalkEntry {
  const { version, scope, loggedAt } = entry(sequence, "2026-12-01");
  return {
    version,
    scope,
    loggedAt,
    sequence,
    id: `id-${String(sequence)}`,
    kind: "retraction",
    retracts,
    reason: "Synthetic.",
  };
}
function only(entries: readonly TalkEntry[]): Talk {
  const [talk, ...more] = buildTalks(entries);
  assert.ok(talk);
  assert.equal(more.length, 0);
  return talk;
}
const ids = (talk: Talk) => talk.rounds.map((r) => r.id);
const inTalk = { talkId: "id-1" };

test("groups by the date of the round", () => {
  // Logged in December, the later round first.
  const talk = only([
    entry(1, "2026-10-20"),
    entry(2, "2026-10-01", undefined, inTalk),
  ]);
  assert.equal(talk.id, "id-1");
  assert.deepEqual(ids(talk), ["id-2", "id-1"]);
  assert.equal(fits(only([entry(1, "2026-10-20")]), "2026-10-01"), true);

  const single = only([entry(1, "2026-10-15")]);
  assert.equal(fits(single, "2026-11-14"), true);
  assert.equal(fits(single, "2026-11-15"), false);
  assert.equal(fits(single, "2026-09-15"), true);
  assert.equal(fits(single, "2026-09-14"), false);
  // The day it is logged does not matter.
  assert.equal(fits(single, "2026-12-01"), false);
});

test("sorts one day's rounds by the time logged, then the sequence", () => {
  const day = "2026-10-20";
  const loggedAt = "2026-12-01T12:00:00.000Z";
  const talk = only([
    entry(3, day, undefined, { ...inTalk, loggedAt }),
    entry(1, day),
    entry(2, day, undefined, { ...inTalk, loggedAt }),
  ]);
  assert.deepEqual(ids(talk), ["id-2", "id-3", "id-1"]);
});

test("does not join an ended talk", () => {
  const ended = { ended: { as: "died", reason: "Too far apart." } } as const;
  const talk = only([
    entry(1, "2026-11-01"),
    entry(2, "2026-11-05", ended, inTalk),
  ]);
  assert.equal(fits(talk, "2026-11-06"), false);
  assert.equal(fits(talk, "2026-11-05"), true);
  assert.equal(fits(talk, "2026-11-03"), true);
  // A round named into the talk later revives it.
  const revived = only([
    entry(1, "2026-11-05", ended),
    entry(2, "2026-11-08", undefined, inTalk),
  ]);
  assert.equal(fits(revived, "2026-11-09"), true);
  assert.equal(viewTalk(revived, "2026-11-09").state, "open");
});

test("keeps A, B, A", () => {
  const day = "2026-11-05";
  const a = entry(1, day, { give: ALPHA });
  const b = entry(2, day, { give: BRAVO }, inTalk);
  assert.equal(repeatOf([a, b], a.content, {}), undefined);
  const again = entry(3, day, { give: ALPHA }, inTalk);
  assert.equal(repeatOf([again, a, b], a.content, {})?.id, "id-3");
  // Another leaguemate's round in between changes nothing.
  const other = entry(4, day, {
    leaguemate: { userId: "someone-else", name: "Other Manager" },
    give: ALPHA,
  });
  assert.equal(repeatOf([a, b, again, other], a.content, {})?.id, "id-3");
});

test("compares what was said, not how it was labelled", () => {
  const pick = {
    kind: "draft_pick",
    season: 2027,
    round: 2,
    originalRosterId: 2,
  } as const;
  const give = {
    assets: [
      { asset: pick, label: "2027 2nd (Old Name's)", originalUserId: "a" },
      player("101", "Alpha Runner"),
    ],
  };
  const saved = entry(1, "2026-11-05", { give });
  const renamed = {
    ...saved.content,
    leaguemate: { ...MATE, name: "New Name" },
    give: {
      assets: [
        player("101", "A. Runner"),
        { asset: pick, label: "2027 2nd (New Name's)" },
      ],
    },
  };
  assert.equal(repeatOf([saved], renamed, {})?.id, "id-1");
  for (const change of [
    { date: "2026-11-06" },
    { give: { ...give, loose: "a late pick" } },
    { get: BRAVO },
    { me: { temperature: "warm" } },
    { them: { said: "maybe" } },
    { ended: { as: "offer" } },
  ] as const)
    assert.equal(repeatOf([saved], { ...renamed, ...change }, {}), undefined);
});

test("recognizes a rerun that ended or started a talk", () => {
  const first = entry(1, "2026-11-01", {
    give: ALPHA,
    ended: { as: "died", reason: "Too far apart." },
  });
  assert.equal(repeatOf([first], first.content, {})?.id, "id-1");
  assert.equal(repeatOf([first], first.content, { talkId: "id-1" }), first);
  assert.equal(repeatOf([first], first.content, { talkId: "id-9" }), undefined);
  assert.equal(
    repeatOf([first, retraction(2, "id-1")], first.content, {}),
    undefined,
  );
  const fixed = entry(2, "2026-11-01", undefined, {
    ...inTalk,
    corrects: "id-1",
  });
  const again = { corrects: "id-1" };
  assert.equal(repeatOf([first, fixed], fixed.content, again), fixed);
  assert.equal(repeatOf([first, fixed], fixed.content, {}), undefined);
  assert.equal(repeatOf([first], first.content, again), undefined);
});

test("goes by the sequence when the clock was set back", () => {
  const day = "2026-11-05";
  const a = entry(
    1,
    day,
    { give: ALPHA },
    { loggedAt: "2026-12-01T14:00:00Z" },
  );
  const b = entry(2, day, { give: BRAVO }, inTalk);
  assert.equal(repeatOf([b, a], b.content, {})?.id, "id-2");
  assert.equal(repeatOf([b, a], a.content, {}), undefined);
  assert.equal(repeatOf([retraction(2, "id-1"), a], a.content, {}), undefined);
});

test("goes by the league before the sequence", () => {
  const scope = { leagueId: "next-league", userId: "demo-user" };
  const old = entry(9, "2026-11-05", { give: ALPHA });
  const fresh = entry(1, "2026-11-06", { give: BRAVO }, { scope });
  assert.equal(repeatOf([fresh, old], fresh.content, {}), fresh);
  assert.equal(repeatOf([fresh, old], old.content, {}), undefined);

  // The same holds for two corrections of one round.
  const first = entry(1, "2026-11-05");
  const corrects = { ...inTalk, corrects: "id-1" };
  const earlier = entry(9, "2026-11-05", { give: ALPHA }, corrects);
  const later = entry(2, "2026-11-05", { give: BRAVO }, { ...corrects, scope });
  assert.deepEqual(ids(only([first, earlier, later])), ["id-2"]);
});

test("never takes a withdrawn round for a repeat", () => {
  // Two runs at once can give both entries one sequence.
  const a = entry(1, "2026-11-05");
  const withdrawn = {
    ...retraction(1, "id-1"),
    loggedAt: "2026-11-30T12:00:00Z",
  };
  assert.equal(repeatOf([withdrawn, a], a.content, {}), undefined);
});

test("applies corrections and retractions", () => {
  const day = "2026-11-05";
  const entries = [
    entry(1, day, { give: ALPHA }),
    entry(2, day, { give: BRAVO }, inTalk),
    entry(3, day, { get: BRAVO }, { ...inTalk, corrects: "id-1" }),
    entry(4, day, { get: ALPHA }, { ...inTalk, corrects: "id-3" }),
  ];
  const talk = only(entries);
  assert.equal(talk.id, "id-1");
  assert.deepEqual(ids(talk), ["id-4", "id-2"]);
  const [corrected, plain] = talk.rounds;
  assert.deepEqual(corrected?.content.get, ALPHA);
  assert.equal(corrected.content.give, undefined);
  assert.equal(corrected.corrected, true);
  assert.equal(corrected.sequence, 1);
  assert.equal(corrected.loggedAt, entries[0]?.loggedAt);
  assert.equal(plain?.corrected, false);

  // Withdrawing a corrected round does not bring an older version back.
  const less = [...entries, retraction(5, "id-4")];
  assert.deepEqual(ids(only(less)), ["id-2"]);
  assert.equal(only(less).id, "id-1");
  assert.deepEqual(buildTalks([...less, retraction(6, "id-2")]), []);
  assert.deepEqual(
    only([...entries, retraction(5, "unknown")]),
    talk,
    "an unknown round",
  );
});

test("shows a round whose target cannot be read", () => {
  const talk = only([
    entry(5, "2026-11-05", undefined, { ...inTalk, corrects: "id-1" }),
    entry(6, "2026-11-06", undefined, inTalk),
  ]);
  assert.equal(talk.id, "id-1");
  assert.deepEqual(ids(talk), ["id-5", "id-6"]);
});

test("finds a round by the start of its ID", () => {
  const entries = [
    entry(1, "2026-11-05"),
    entry(2, "2026-11-05", undefined, { ...inTalk, corrects: "id-1" }),
    entry(3, "2026-11-06", undefined, inTalk),
    retraction(4, "id-3"),
    retraction(5, "lost"),
  ];
  const [replaced] = findRound(entries, "id-1");
  assert.equal(replaced?.saved?.version.id, "id-1");
  assert.equal(replaced.saved.current.id, "id-2");
  assert.equal(replaced.saved.talkId, "id-1");
  assert.equal(replaced.retracted, false);
  assert.equal(findRound(entries, "id-3")[0]?.retracted, true);
  assert.deepEqual(findRound(entries, "lo"), [{ id: "lost", retracted: true }]);
  // A retraction's own ID is not a round.
  assert.deepEqual(findRound(entries, "id-4"), []);
  assert.equal(findRound(entries, "id-").length, 3);
});

test("carries the last package", () => {
  const talk = only([
    entry(1, "2026-11-01", { them: { said: "maybe" } }),
    entry(
      2,
      "2026-11-02",
      {
        give: { ...ALPHA, loose: "a late pick" },
        get: BRAVO,
        them: { temperature: "cool" },
      },
      inTalk,
    ),
    entry(3, "2026-11-03", { me: { temperature: "warm" } }, inTalk),
    entry(4, "2026-11-04", { get: ALPHA }, inTalk),
  ]);
  const view = viewTalk(talk, "2026-11-04");
  const [none, given, mood, half] = view.rounds;
  assert.deepEqual([none?.give, none?.get, none?.carried], [null, null, false]);
  const give = { items: ["Alpha Runner"], loose: "a late pick" };
  const get = { items: ["Bravo Catcher"], loose: null };
  assert.deepEqual(
    [given?.give, given?.get, given?.carried],
    [give, get, false],
  );
  assert.deepEqual([mood?.give, mood?.get, mood?.carried], [give, get, true]);
  assert.deepEqual(mood?.you, { temperature: "warm", said: null });
  assert.deepEqual(mood.them, { temperature: null, said: null });
  // Naming one side restates the package.
  assert.deepEqual(half?.give, null);
  assert.deepEqual(half.get, { items: ["Alpha Runner"], loose: null });
  assert.equal(half.carried, false);
  assert.deepEqual(
    [view.from, view.to, view.leaguemate],
    ["2026-11-01", "2026-11-04", "Invented Manager"],
  );
});

test("names the leaguemate as the newest round does", () => {
  const leaguemate = { ...MATE, name: "New Name" };
  const talk = only([
    entry(1, "2026-11-01"),
    entry(2, "2026-11-02", { leaguemate, me: { said: "ok" } }, inTalk),
  ]);
  assert.equal(viewTalk(talk, "2026-11-02").leaguemate, "New Name");
});

test("goes quiet", () => {
  const state = (content: Partial<RoundContent> | undefined, today: string) =>
    viewTalk(only([entry(1, "2026-10-15", content)]), today).state;
  assert.equal(state(undefined, "2026-11-14"), "open");
  assert.equal(state(undefined, "2026-11-15"), "quiet");
  assert.equal(state({ ended: { as: "offer" } }, "2026-12-15"), "offer");
  assert.equal(
    state({ ended: { as: "died", reason: "No." } }, "2026-12-15"),
    "died",
  );
});
