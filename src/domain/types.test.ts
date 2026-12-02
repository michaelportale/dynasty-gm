// Type-level regression tests: `npm run typecheck` fails if the domain types
// stop modelling trades the way Sleeper and the Python reader do. The runtime
// assertions check the example is internally consistent.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { DraftPickAsset, Trade } from "./types.ts";

// A three-team proposal in the shape Sleeper reports (roster_ids [1, 3, 11]),
// with SYNTHETIC roster IDs and public player IDs from tests/sleeper.
const pick: DraftPickAsset = {
  kind: "draft_pick",
  season: 2027,
  round: 1,
  originalRosterId: 4,
};

const threeTeam = {
  id: "9000000000000000004",
  leagueId: "100000000000000001",
  sides: [
    { rosterId: 3, sends: [{ asset: pick, toRosterId: 11 }] },
    {
      rosterId: 11,
      sends: [{ asset: { kind: "player", playerId: "4034" }, toRosterId: 1 }],
    },
    {
      rosterId: 1,
      sends: [{ asset: { kind: "player", playerId: "11624" }, toRosterId: 3 }],
    },
  ],
  completedAt: "2026-09-17T12:00:00Z",
} satisfies Trade;

const oneSided: Trade = {
  id: "9000000000000000005",
  leagueId: "100000000000000001",
  // @ts-expect-error A trade needs at least two rosters.
  sides: [{ rosterId: 3, sends: [] }],
  completedAt: "2026-09-17T12:00:00Z",
};

describe("Trade", () => {
  it("names a recipient roster on another side for every asset", () => {
    const rosters = new Set(threeTeam.sides.map((side) => side.rosterId));
    for (const side of threeTeam.sides) {
      for (const { toRosterId } of side.sends) {
        assert.ok(rosters.has(toRosterId));
        assert.notEqual(toRosterId, side.rosterId);
      }
    }
  });

  it("keeps a pick's origin separate from the roster trading it", () => {
    const sender = threeTeam.sides.find((side) =>
      side.sends.some(({ asset }) => asset === pick),
    );
    assert.equal(sender?.rosterId, 3);
    assert.equal(pick.originalRosterId, 4);
  });

  it("treats a one-sided trade as a type error (see @ts-expect-error)", () => {
    assert.equal(oneSided.sides.length, 1);
  });
});
