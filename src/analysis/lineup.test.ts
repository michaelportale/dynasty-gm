import assert from "node:assert/strict";
import test from "node:test";
import { kickerTable } from "../testing/fixtures.ts";
import { compareLineups } from "./lineup.ts";

const positions: Record<string, string> = {
  a: "WR",
  b: "RB",
  c: "WR",
  d: "QB",
  e: "TE",
};
const base = {
  roster: {
    roster_id: 1,
    players: ["a", "b", "c", "d", "e"],
    reserve: ["e"],
    taxi: ["d"],
  },
  rosterPositions: ["WR", "FLEX", "BN"],
  give: [] as string[],
  receive: [] as string[],
  values: {
    player(id: string) {
      const position = positions[id];
      return position
        ? { position, name: "Player " + id, age: undefined, value: 0 }
        : undefined;
    },
    unpriced: () => undefined,
  },
};
test("hold excludes reserve and taxi; incoming active players may require an owned active cut", () => {
  const input = { ...base, receive: ["f"] };
  const over = compareLineups(input);
  assert.equal(over.overLimit, 1);
  assert.match(
    over.lines.join(" "),
    /starting-lineup edits and free-agent adds/i,
  );
  assert.match(over.lines.join(" "), /trade.*IR.*taxi/i);
  const cut = compareLineups({ ...input, cuts: ["b"] });
  assert.match(cut.lines.join(" "), /Hold.*3\/3/);
  assert.match(cut.lines.join(" "), /Offer.*3\/3/);
  for (const cuts of [["e"], ["d"], ["f"], ["z"], ["b", "b"]])
    assert.match(compareLineups({ ...input, cuts }).blockers.join(" "), /cut/i);
  assert.match(
    compareLineups({ ...base, give: ["b"], cuts: ["b"] }).blockers.join(" "),
    /cut/i,
  );
});
test("a single WR cannot cover two slots and absence shows exactly which slot loses coverage", () => {
  const result = compareLineups({ ...base, give: ["c", "b"] });
  assert.match(result.lines.join("\n"), /Offer.*FLEX #1.*unfilled/i);
  assert.match(
    result.lines.join("\n"),
    /Offer.*without Player a.*WR #1.*FLEX #1/i,
  );
  assert.match(
    result.lines.join("\n"),
    /Hold.*without Player a.*Player b.*all slots covered/i,
  );
});
test("nullable and incomplete data never suggest confirmed negative coverage", () => {
  const result = compareLineups({
    ...base,
    roster: { roster_id: 1, players: ["z"], reserve: null, taxi: null },
    rosterPositions: ["SUPER_FLEX", "UNKNOWN"],
  });
  assert.match(result.blockers.join(" "), /eligibility/i);
  assert.match(result.blockers.join(" "), /UNKNOWN/);
  assert.match(
    compareLineups({
      ...base,
      roster: { roster_id: 1, players: null },
    }).blockers.join(" "),
    /inventory/i,
  );
});
test("superflex reassigns the second eligible player and retains a distinct mandatory QB", () => {
  const res = compareLineups({
    ...base,
    roster: { roster_id: 1, players: ["d", "a"], reserve: null, taxi: null },
    rosterPositions: ["SUPER_FLEX", "QB"],
  });
  assert.deepEqual(res.blockers, []);
  assert.match(res.lines.join(" "), /SUPER_FLEX #1.*Player a.*QB #1.*Player d/);
});

test("two cuts remedy two surplus players and leave hold coverage intact", () => {
  const result = compareLineups({
    ...base,
    roster: {
      roster_id: 1,
      players: ["a", "b", "c"],
      reserve: null,
      taxi: null,
    },
    receive: ["d", "e"],
    cuts: ["b", "c"],
  });
  assert.deepEqual(result.blockers, []);
  assert.match(
    result.lines.join(" "),
    /Hypothetical active cuts: Player b, Player c/,
  );
  assert.match(result.lines.join(" "), /Hold active: 3\/3.*Offer active: 3\/3/);
});

test("cuts are validated even when slots, eligibility, or inventory are unavailable", () => {
  const withoutSlots = {
    ...base,
    rosterPositions: [],
    give: ["a"],
    receive: ["f"],
  };
  for (const id of ["a", "e", "f"])
    assert.match(
      compareLineups({ ...withoutSlots, cuts: [id] }).cutIssue ?? "",
      /invalid hypothetical cut/i,
    );
  assert.equal(
    compareLineups({ ...withoutSlots, cuts: ["b"] }).cutIssue,
    undefined,
  );
  assert.match(
    compareLineups({ ...base, roster: undefined, cuts: ["b"] }).cutIssue ?? "",
    /unverified hypothetical cut/i,
  );
  assert.match(
    compareLineups({ ...base, receive: ["a"], cuts: ["b"] }).cutIssue ?? "",
    /unverified hypothetical cut/i,
  );
});
test("omitted special squads are unknown unless capacity is zero; explicit null means empty", () => {
  const input = {
    ...base,
    roster: { roster_id: 1, players: ["a"], reserve: null },
    cuts: ["a"],
  };
  for (const settings of [undefined, { taxi_slots: 1 }]) {
    const result = compareLineups({ ...input, settings });
    assert.match(result.cutIssue ?? "", /unverified hypothetical cut/i);
    assert.match(result.blockers.join(" "), /taxi/i);
  }
  assert.equal(
    compareLineups({ ...input, settings: { taxi_slots: 0 } }).cutIssue,
    undefined,
  );
  assert.equal(
    compareLineups({
      ...input,
      settings: { taxi_slots: 1 },
      roster: { ...input.roster, taxi: null },
    }).cutIssue,
    undefined,
  );
});
test("a swap for an unknown position makes subsequent coverage unknown", () => {
  const result = compareLineups({
    ...base,
    roster: { roster_id: 1, players: ["a"], reserve: null, taxi: null },
    rosterPositions: ["WR"],
    give: ["a"],
    receive: ["x"],
  });
  assert.match(result.lines.join(" "), /cannot verify.*WR #1/i);
  assert.doesNotMatch(result.lines.join(" "), /loses/i);
});

test("a kicker and a team defense cover their own slots, priced or not", () => {
  const input = {
    values: kickerTable(),
    rosterPositions: ["WR", "K", "DEF", "TE"],
    roster: {
      roster_id: 1,
      players: ["102", "201", "SEA"],
      reserve: null,
      taxi: null,
    },
    give: ["201"],
    receive: ["105"],
  };
  const { lines, blockers } = compareLineups(input);
  assert.deepEqual(blockers, []);
  const text = lines.join("\n");
  assert.match(
    text,
    /Hold coverage: WR #1 = Bravo Catcher, K #1 = Kilo Kicker, DEF #1 = SEA defense, TE #1 = unfilled\./,
  );
  assert.match(text, /Offer loses modeled hold coverage at K #1\./);
  assert.match(text, /Offer coverage: .*K #1 = unfilled, DEF #1 = SEA defense/);
  assert.doesNotMatch(text, /unverified,|= unverified/);
  // An ID that is neither listed nor a team abbreviation stays unverified.
  const unknown = compareLineups({ ...input, receive: ["999"] });
  assert.match(unknown.blockers.join(" "), /eligibility missing.*999/);
});
