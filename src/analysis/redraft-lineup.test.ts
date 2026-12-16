import assert from "node:assert/strict";
import test from "node:test";
import { solveRedraftLineup } from "./redraft-lineup.ts";
import type { RedraftLineupInput, LineupPlayer } from "./redraft-lineup.ts";

function player(id: string, positions: string[], points: number): LineupPlayer {
  return {
    id,
    positions,
    availability: "available",
    lock: "open",
    projection: { points, observedAtMs: 10 },
  };
}
const input: RedraftLineupInput = {
  format: "redraft_full_ppr",
  asOfMs: 10,
  slots: [
    { id: "flex", positions: ["RB", "WR"], currentPlayerId: "reserve" },
    { id: "rb", positions: ["RB"], currentPlayerId: "runner" },
  ],
  players: [
    player("runner", ["RB"], 22),
    player("reserve", ["RB"], 2),
    player("catcher", ["WR"], 21),
  ],
};
test("assigns FLEX globally rather than grabbing the highest projected player first", () => {
  const expected = {
    status: "ok",
    currentPoints: 24,
    optimalPoints: 43,
    delta: 19,
    optimal: [
      { slotId: "flex", playerId: "catcher" },
      { slotId: "rb", playerId: "runner" },
    ],
  };
  assert.deepEqual(solveRedraftLineup(input), expected);
  assert.deepEqual(
    solveRedraftLineup({ ...input, players: [...input.players].reverse() }),
    expected,
  );
});
test("respects locked starters and excludes locked bench players", () => {
  const players = input.players.map((p) =>
    p.id === "reserve" || p.id === "catcher"
      ? { ...p, lock: "locked" as const }
      : p,
  );
  assert.deepEqual(solveRedraftLineup({ ...input, players }), {
    status: "ok",
    currentPoints: 24,
    optimalPoints: 24,
    delta: 0,
    optimal: [
      { slotId: "flex", playerId: "reserve" },
      { slotId: "rb", playerId: "runner" },
    ],
  });
});
test("does not fill a future, missing or uncertain candidate quote with zero", () => {
  const others = input.players.filter((p) => p.id !== "catcher");
  const catcher = player("catcher", ["WR"], 21);
  for (const variant of [
    { ...catcher, projection: { points: 21, observedAtMs: 11 } },
    {
      id: "catcher",
      positions: ["WR"],
      availability: "available" as const,
      lock: "open" as const,
    },
    { ...catcher, availability: "unknown" as const },
  ]) {
    assert.equal(
      solveRedraftLineup({ ...input, players: [...others, variant] }).status,
      "unavailable",
    );
  }
});
test("abstains when strict slot requirements cannot all be filled", () => {
  assert.equal(
    solveRedraftLineup({
      ...input,
      slots: [
        ...input.slots,
        { id: "te", positions: ["TE"], currentPlayerId: null },
      ],
    }).status,
    "unavailable",
  );
});

test("keeps current slot assignments when projected totals tie", () => {
  const tied = solveRedraftLineup({
    ...input,
    players: [
      player("runner", ["RB"], 22),
      player("reserve", ["RB"], 2),
      player("alpha-catcher", ["WR"], 2),
    ],
  });
  assert.equal(tied.status, "ok");
  assert.equal(tied.delta, 0);
  assert.deepEqual(tied.optimal, [
    { slotId: "flex", playerId: "reserve" },
    { slotId: "rb", playerId: "runner" },
  ]);
});

test("does not present a complete lineup that projects below the current one", () => {
  // The only defence projects negative, and its slot is empty now.
  const result = solveRedraftLineup({
    ...input,
    slots: [
      { id: "rb", positions: ["RB"], currentPlayerId: "runner" },
      { id: "def", positions: ["DEF"], currentPlayerId: null },
    ],
    players: [player("runner", ["RB"], 22), player("wall", ["DEF"], -3)],
  });
  assert.deepEqual(result, {
    status: "unavailable",
    reason: "The best complete lineup projects below the current one.",
  });
  // Same decline with every slot filled: the starter is out and counts as
  // zero, and the only replacement projects negative. No slot is empty.
  const filled = solveRedraftLineup({
    ...input,
    slots: [{ id: "def", positions: ["DEF"], currentPlayerId: "starter" }],
    players: [
      { ...player("starter", ["DEF"], 5), availability: "unavailable" },
      player("wall", ["DEF"], -2),
    ],
  });
  assert.deepEqual(filled, {
    status: "unavailable",
    reason: "The best complete lineup projects below the current one.",
  });
});
