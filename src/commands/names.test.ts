/** SYNTHETIC: invented rosters, managers and team names. */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SleeperPublic,
  type LeagueUser,
  type SleeperRoster,
} from "../sleeper/public.ts";
import { CliError } from "./input.ts";
import { table } from "../testing/fixtures.ts";
import {
  decisionNames,
  findLeaguemate,
  leaguemates,
  pickLabel,
  readUsers,
  safeLabel,
} from "./names.ts";

const rosters: SleeperRoster[] = [
  { roster_id: 1, owner_id: "11" },
  { roster_id: 2, owner_id: "22" },
  { roster_id: 3, owner_id: "33" },
  { roster_id: 4, owner_id: null },
];
const users: LeagueUser[] = [
  { user_id: "11", display_name: "Me", metadata: { team_name: "My Team" } },
  {
    user_id: "22",
    display_name: "handle_b",
    metadata: { team_name: "Blue Herons" },
  },
  {
    user_id: "33",
    display_name: "handle_c",
    metadata: { team_name: "Red Foxes" },
  },
];
const names = new Map([["handle_b", "Manager B"]]);

const find = (text: string, people = users) =>
  findLeaguemate(text, rosters, people, names, 1);

const refusal = (message: RegExp) => (e: unknown) =>
  e instanceof CliError && message.test(e.message);

test("names every managed roster", () => {
  const unnamed = [
    ...rosters,
    { roster_id: 5, owner_id: "55" },
    { roster_id: 6, owner_id: "66" },
  ];
  const sparse = [
    ...users,
    { user_id: "66", display_name: " ", metadata: { team_name: "Owls" } },
  ];
  assert.deepEqual(
    leaguemates(unnamed, sparse, names).map((p) => [p.rosterId, p.name]),
    [
      [1, "Me"],
      [2, "Manager B"],
      [3, "handle_c"],
      [5, "roster 5"],
      [6, "Owls"],
    ],
  );
});

test("labels picks by whose they are", () => {
  const people = leaguemates(rosters, users, names);
  const label = (round: number, originalRosterId: number) =>
    pickLabel(
      { kind: "draft_pick", season: 2027, round, originalRosterId },
      1,
      people,
    );
  assert.equal(label(2, 1), "2027 2nd (your own)");
  assert.equal(label(1, 2), "2027 1st (Manager B's)");
  assert.equal(label(3, 4), "2027 3rd (roster 4's)");
  assert.equal(label(4, 3), "2027 4th (handle_c's)");
});

test("finds a leaguemate by any of their names", () => {
  for (const text of ["manager b", "HANDLE_B", "blue HERONS", "2"])
    assert.equal(find(text).userId, "22", text);
  // Several of one roster's own names matching is still one match.
  const same = users.map((u) =>
    u.user_id === "33" ? { ...u, metadata: { team_name: "handle_c" } } : u,
  );
  assert.equal(find("handle_c", same).rosterId, 3);
});

test("finds a team name that the label rules changed", () => {
  // The joiner is a format character, and labels drop those.
  for (const team of ["\u{1F469}\u200D\u{1F680} Crew", "x".repeat(81)]) {
    const renamed = users.map((u) =>
      u.user_id === "33" ? { ...u, metadata: { team_name: team } } : u,
    );
    assert.equal(find(team, renamed).rosterId, 3, team);
  }
});

test("refuses an unclear leaguemate", () => {
  const twins = users.map((u) =>
    u.user_id === "11" ? u : { ...u, metadata: { team_name: "Twins" } },
  );
  assert.throws(() => find("twins", twins), refusal(/rosters 2, 3\b/));
  assert.throws(() => find("nobody"), refusal(/Manager B.*handle_c/));
  assert.throws(() => find("9"), refusal(/Manager B.*handle_c/));
  assert.throws(() => find("My Team"), refusal(/your own/));
  assert.throws(() => find("1"), refusal(/your own/));
  assert.throws(() => find("4"), refusal(/^That roster has no manager\.$/));
});

test("tells leaguemates with the same name apart", () => {
  // Compared as a typed name is, so case does not tell them apart either.
  const twins = users.map((u) =>
    u.user_id === "11"
      ? u
      : {
          ...u,
          display_name: u.user_id === "22" ? "Twin" : "TWIN",
          metadata: { team_name: `Team ${u.user_id}` },
        },
  );
  assert.deepEqual(
    leaguemates(rosters, twins, names).map((p) => p.name),
    ["Me", "Twin (roster 2)", "TWIN (roster 3)"],
  );
  assert.throws(() => find("twin", twins), refusal(/rosters 2, 3\b/));
  // The name a list shows can be typed back.
  for (const text of ["Team 22", "2", "twin (roster 2)"])
    assert.deepEqual(
      find(text, twins),
      { userId: "22", rosterId: 2, name: "Twin (roster 2)" },
      text,
    );
  assert.throws(
    () => find("nobody", twins),
    refusal(/Available: Twin \(roster 2\), TWIN \(roster 3\)\.$/),
  );
});

test("treats digits only as a roster ID", () => {
  const numbered = users.map((u) =>
    u.user_id === "33" ? { ...u, metadata: { team_name: "2" } } : u,
  );
  assert.equal(find("2", numbered).userId, "22");
});

test("cleans a label", () => {
  assert.equal(safeLabel("A\nB\u202E"), "AB");
  // A flag is one grapheme made of two code points.
  assert.equal(safeLabel("🇨🇦".repeat(81)), "🇨🇦".repeat(80));
  assert.equal(safeLabel(undefined), "");
});

test("reads no users when Sleeper cannot be read", async () => {
  const offline = new SleeperPublic(() => Promise.reject(new TypeError()));
  assert.deepEqual(await readUsers(offline, "100"), []);
  offline.users = () => Promise.reject(new RangeError("bug"));
  await assert.rejects(readUsers(offline, "100"), RangeError);
});

test("names the sides and assets of a saved decision", () => {
  const names = decisionNames(
    1,
    leaguemates(rosters, users, new Map()),
    table(),
  );
  assert.deepEqual([1, 2, 4].map(names.roster), [
    "You",
    "handle_b",
    "roster 4",
  ]);
  const player = (playerId: string) =>
    names.asset({ kind: "player", playerId });
  assert.equal(player("102"), "Bravo Catcher");
  assert.equal(player("999"), "player:999");
  assert.equal(
    names.asset({
      kind: "draft_pick",
      season: 2027,
      round: 1,
      originalRosterId: 1,
    }),
    "2027 1st (your own)",
  );
});
