import assert from "node:assert/strict";
import { test } from "node:test";
import { SleeperPublic, type SleeperLeague } from "../sleeper/public.ts";
import { fakeFetch } from "../testing/fixtures.ts";
import type { Asset, Trade } from "../domain/types.ts";
import {
  assetKey,
  resolveOwnership,
  validateProposal,
  loadProposalInventory,
  currentPickTier,
} from "./validity.ts";

const player: Asset = { kind: "player", playerId: "P" };
const pick = {
  kind: "draft_pick",
  season: 2027,
  round: 1,
  originalRosterId: 2,
} as const;
const inv = {
  rosters: [
    { roster_id: 1, players: ["P"] },
    { roster_id: 2, players: [] },
  ],
  season: 2026,
  rounds: 3,
  lastTradableSeason: 2029,
  tradedPicks: [],
};
function offer(...assets: Asset[]): Trade {
  return {
    id: "test",
    leagueId: "test",
    completedAt: "",
    sides: [
      { rosterId: 1, sends: assets.map((asset) => ({ asset, toRosterId: 2 })) },
      { rosterId: 2, sends: [] },
    ],
  };
}
test("ownership, partial inventory, and duplicate transfers", () => {
  assert.equal(validateProposal(offer(player), inv).status, "verified");
  assert.equal(
    validateProposal(offer(player, player), inv).status,
    "impossible",
  );
  assert.equal(validateProposal(offer(player), {}).status, "hypothetical");
  assert.equal(validateProposal(offer(pick), inv).status, "impossible");
  assert.equal(
    resolveOwnership(player, {
      rosters: [{ roster_id: 1, players: [] }, { roster_id: 2 }],
    }).status,
    "unverified",
  );
});
test("trade structure is checked even when current inventory is unavailable", () => {
  const repeated = offer(player);
  repeated.sides[1].rosterId = 1;
  assert.ok(
    validateProposal(repeated).reasons.includes(
      "Distinct trade participants are required.",
    ),
  );
  for (const toRosterId of [1, 3]) {
    const invalid = offer(player);
    invalid.sides[0].sends = [{ asset: player, toRosterId }];
    assert.equal(validateProposal(invalid).status, "impossible");
  }
  const multi = offer(player);
  const sides: Trade["sides"] = [
    multi.sides[0],
    multi.sides[1],
    { rosterId: 3, sends: [] },
  ];
  const inventory = {
    ...inv,
    rosters: [...inv.rosters, { roster_id: 3, players: [] }],
  };
  assert.equal(
    validateProposal({ ...multi, sides }, inventory).status,
    "verified",
  );
});

test("incomplete and duplicate roster slots cannot establish current ownership", async () => {
  const league: SleeperLeague = {
    league_id: "123",
    season: "2026",
    status: "in_season",
    total_rosters: 2,
    roster_positions: ["QB"],
  };
  const api = new SleeperPublic(
    fakeFetch({
      "https://api.sleeper.app/v1/league/123/traded_picks": [],
      "https://api.sleeper.app/v1/league/123/drafts": [],
    }),
  );
  for (const rosters of [
    [{ roster_id: 1, players: ["P"] }],
    [
      { roster_id: 1, players: ["P"] },
      { roster_id: 1, players: [] },
    ],
  ]) {
    const inventory = await loadProposalInventory(api, league, rosters);
    assert.equal(inventory.rosters, undefined);
    assert.equal(resolveOwnership(player, inventory).status, "unverified");
  }
});

test("pick identity, retained scope, acquired and exercised rights", () => {
  assert.equal(resolveOwnership(pick, inv).owner, 2);
  const acquired = {
    ...inv,
    tradedPicks: [{ season: "2027", round: 1, roster_id: 2, owner_id: 1 }],
  };
  assert.equal(validateProposal(offer(pick), acquired).status, "verified");
  assert.notEqual(assetKey(pick), assetKey({ ...pick, originalRosterId: 1 }));
  assert.equal(
    resolveOwnership({ ...pick, season: 2030 }, inv).status,
    "impossible",
  );
  assert.equal(
    resolveOwnership({ ...pick, round: 4 }, inv).status,
    "impossible",
  );
  assert.equal(
    resolveOwnership(pick, { rosters: inv.rosters, tradedPicks: [] }).status,
    "unverified",
  );
  assert.equal(
    resolveOwnership(pick, {
      ...acquired,
      exercised: new Set([assetKey(pick)]),
    }).status,
    "impossible",
  );
  assert.equal(
    resolveOwnership({ ...pick, season: 2026 }, inv).status,
    "unverified",
  );
});

test("live draft picks are checked against original slots before verifying rights", async () => {
  const root = "https://api.sleeper.app/v1";
  const league: SleeperLeague = {
    league_id: "123",
    season: "2026",
    status: "drafting",
    total_rosters: 2,
    roster_positions: ["QB"],
    settings: { type: 2, draft_rounds: 3, pick_trading: 1 },
  };
  const draft = {
    season: "2026",
    status: "drafting",
    type: "linear",
    slot_to_roster_id: { "1": 2, "2": 1 },
    settings: { rounds: 2 },
  };
  const routes = {
    [root + "/league/123/traded_picks"]: [],
    [root + "/league/123/drafts"]: [{ draft_id: "456" }],
    [root + "/draft/456"]: draft,
    [root + "/draft/456/picks"]: [{ round: 1, draft_slot: 1, player_id: "P" }],
  };
  const inventory = await loadProposalInventory(
    new SleeperPublic(fakeFetch(routes)),
    league,
    inv.rosters,
  );
  assert.equal(
    resolveOwnership({ ...pick, season: 2026 }, inventory).status,
    "impossible",
  );
  assert.equal(
    resolveOwnership({ ...pick, season: 2026, originalRosterId: 1 }, inventory)
      .owner,
    1,
  );
  assert.equal(
    resolveOwnership({ ...pick, season: 2026, round: 3 }, inventory).status,
    "impossible",
  );
  assert.equal(
    currentPickTier({ ...pick, season: 2026, round: 2 }, inventory),
    "early",
  );
  assert.equal(
    currentPickTier({ ...pick, season: 2026 }, inventory),
    undefined,
  );
  assert.equal(currentPickTier(pick, inventory), undefined);
  // A running draft does not put an untraded future pick in doubt.
  for (const status of ["drafting", "paused"]) {
    const running = await loadProposalInventory(
      new SleeperPublic(
        fakeFetch({
          ...routes,
          [root + "/draft/456"]: { ...draft, status },
        }),
      ),
      league,
      inv.rosters,
    );
    assert.equal(resolveOwnership(pick, running).owner, 2, status);
    assert.equal(
      resolveOwnership({ ...pick, season: 2028 }, running).owner,
      2,
      status,
    );
    // The third future class opens when this draft finishes.
    assert.equal(
      resolveOwnership({ ...pick, season: 2029 }, running).status,
      "impossible",
      status,
    );
  }
  const malformed = await loadProposalInventory(
    new SleeperPublic(
      fakeFetch({
        ...routes,
        [root + "/draft/456"]: {
          season: "2026",
          status: "drafting",
          type: "linear",
          slot_to_roster_id: { "1": 2, "2": 2 },
        },
      }),
    ),
    league,
    inv.rosters,
  );
  assert.equal(
    currentPickTier({ ...pick, season: 2026, round: 2 }, malformed),
    undefined,
  );
  assert.equal(
    resolveOwnership({ ...pick, season: 2026 }, malformed).status,
    "unverified",
  );
  const unavailable = await loadProposalInventory(
    new SleeperPublic(
      fakeFetch({ ...routes, [root + "/draft/456/picks"]: undefined }),
    ),
    league,
    inv.rosters,
  );
  assert.equal(
    resolveOwnership({ ...pick, season: 2026 }, unavailable).status,
    "unverified",
  );
});

test("ambiguous records and unknown recipients cannot verify a proposal", () => {
  const duplicate = {
    ...inv,
    rosters: [
      { roster_id: 1, players: ["P"] },
      { roster_id: 2, players: ["P"] },
    ],
  };
  assert.equal(
    validateProposal(offer(player), duplicate).status,
    "hypothetical",
  );
  const a = offer(player);
  a.sides[0].sends = [{ asset: player, toRosterId: 4 }];
  assert.equal(validateProposal(a, inv).status, "impossible");
  const row = { season: "2027", round: 1, roster_id: 2, owner_id: 1 };
  assert.equal(
    validateProposal(offer(pick), { ...inv, tradedPicks: [row, row] }).status,
    "hypothetical",
  );
  assert.equal(
    validateProposal(offer(pick), { season: 2026, tradedPicks: [row] }).status,
    "hypothetical",
  );
});

test("tracked rights cannot override verified round limits or name a nonexistent holder", () => {
  const row = { season: "2027", round: 4, roster_id: 2, owner_id: 1 };
  assert.equal(
    resolveOwnership({ ...pick, round: 4 }, { ...inv, tradedPicks: [row] })
      .status,
    "impossible",
  );
  assert.equal(
    resolveOwnership(pick, {
      ...inv,
      tradedPicks: [{ ...row, round: 1, owner_id: 9 }],
    }).status,
    "impossible",
  );
});

test("actual draft slots use the quoted rounded thirds for non-divisible league sizes", () => {
  for (const [size, slot, expected] of [
    [10, 4, "mid"],
    [8, 6, "late"],
  ] as const) {
    const slotByOrigin = new Map(
      Array.from({ length: size }, (_, i) => [i + 1, i + 1]),
    );
    const inventory = {
      ...inv,
      season: 2027,
      currentDraftRounds: 3,
      rosters: [...slotByOrigin.keys()].map((roster_id) => ({
        roster_id,
        players: [],
      })),
      pickSeasons: new Map([[2027, "open" as const]]),
      currentOrder: { format: "linear" as const, slotByOrigin },
    };
    assert.equal(
      currentPickTier({ ...pick, originalRosterId: slot }, inventory),
      expected,
    );
  }
});
