import assert from "node:assert/strict";
import { test } from "node:test";
import type { Asset, Trade } from "../domain/types.ts";
import { matchHistory } from "./history.ts";
import type { HistorySource, PastDecision } from "./history.ts";
import type { TalkAsset } from "./talk-log.ts";
import type { Talk } from "./talks.ts";

const MOVED = " (that team has a different manager now)";

const player = (playerId: string): Asset => ({ kind: "player", playerId });
const pick = (originalRosterId: number): Asset => ({
  kind: "draft_pick",
  season: 2028,
  round: 1,
  originalRosterId,
});
const saved = (
  asset: Asset,
  label: string,
  originalUserId?: string,
): TalkAsset => ({
  asset,
  label,
  ...(originalUserId && { originalUserId }),
});

/** A trade where I am roster 1 and each other roster sends what is listed. */
function trade(mine: Asset[], ...theirs: Asset[][]): Trade {
  const side = (rosterId: number, assets: Asset[], toRosterId: number) => ({
    rosterId,
    sends: assets.map((asset) => ({ asset, toRosterId })),
  });
  const [first, ...rest] = theirs.map((assets, i) => side(i + 2, assets, 1));
  assert(first);
  return {
    id: "offer",
    leagueId: "league",
    sides: [side(1, mine, 2), first, ...rest],
    completedAt: "2026-12-29T00:00:00Z",
  };
}

/** One round per date; `assets` holds what each of them put on the table. */
function talk(
  id: string,
  userId: string,
  dates: string[],
  ...assets: TalkAsset[][]
): Talk {
  const leaguemate = { userId, name: "Name of " + userId };
  return {
    id,
    leaguemate,
    rounds: dates.map((date, i) => ({
      id: `${id}-${String(i)}`,
      sequence: i + 1,
      loggedAt: date + "T12:00:00Z",
      corrected: false,
      content: {
        leaguemate,
        date,
        give: { assets: assets[i] ?? [], loose: "a running back" },
      },
    })),
  };
}

function decision(
  reason: string,
  date: string,
  userIds: string[],
  assets: PastDecision["assets"] = new Map(),
): PastDecision {
  return {
    view: {
      season: 2026,
      date,
      decision: "pass",
      reason,
      leaguemates: [],
      give: [],
      get: [],
    },
    userIds,
    assets,
  };
}

const source = (over: Partial<HistorySource> = {}): HistorySource => ({
  status: "ok",
  reason: null,
  today: "2026-12-29",
  talks: [],
  decisions: [],
  owners: new Map([
    [1, "me"],
    [2, "ann"],
    [3, "bo"],
  ]),
  ...over,
});

test("matches a leaguemate", () => {
  const history = matchHistory(
    source({
      talks: [
        talk("with-ann", "ann", ["2026-12-01"]),
        talk("with-cy", "cy", ["2026-12-01"]),
      ],
      decisions: [
        decision("hers", "2026-12-02", ["ann"]),
        decision("not hers", "2026-12-02", ["cy"]),
      ],
    }),
    trade([player("a")], [player("b")]),
    1,
  );
  assert.deepEqual(
    history.talks.map((t) => [t.id, t.matched]),
    [["with-ann", { leaguemate: true, assets: [] }]],
  );
  assert.equal(history.talks[0]?.state, "open");
  assert.deepEqual(
    history.decisions.map((d) => [d.reason, d.matched]),
    [["hers", { leaguemate: true, assets: [] }]],
  );
});

test("matches a player who changed teams", () => {
  // Cy no longer has a side in this trade, but the player they discussed does.
  const history = matchHistory(
    source({
      talks: [
        talk("old", "cy", ["2026-11-01"], [saved(player("b"), "Old Name")]),
      ],
      decisions: [
        decision(
          "earlier",
          "2026-11-02",
          ["cy"],
          new Map([["player:a", { label: "Mine" }]]),
        ),
      ],
    }),
    trade([player("a")], [player("b")]),
    1,
  );
  assert.deepEqual(history.talks[0]?.matched, {
    leaguemate: false,
    assets: ["Old Name"],
  });
  assert.deepEqual(history.decisions[0]?.matched, {
    leaguemate: false,
    assets: ["Mine"],
  });
});

test("matches an asset that was only on the get side", () => {
  const past = talk("t", "cy", ["2026-11-01"]);
  const asked = {
    ...past,
    rounds: past.rounds.map((round) => ({
      ...round,
      content: {
        leaguemate: past.leaguemate,
        date: round.content.date,
        get: { assets: [saved(player("b"), "B")] },
      },
    })),
  };
  const history = matchHistory(
    source({ talks: [asked] }),
    trade([player("a")], [player("b")]),
    1,
  );
  assert.deepEqual(history.talks[0]?.matched, {
    leaguemate: false,
    assets: ["B"],
  });
});

test("lists each asset once, in trade order, under its newest label", () => {
  const history = matchHistory(
    source({
      talks: [
        talk(
          "t",
          "cy",
          ["2026-11-01", "2026-11-02", "2026-11-03"],
          [saved(player("b"), "B before")],
          [saved(player("b"), "B after"), saved(player("a"), "A")],
          // A later round without them does not forget the match.
          [],
        ),
      ],
    }),
    trade([player("a")], [player("b")]),
    1,
  );
  assert.deepEqual(history.talks[0]?.matched.assets, ["A", "B after"]);
});

test("matches the exact pick only", () => {
  const history = matchHistory(
    source({
      talks: [talk("t", "cy", ["2026-11-01"], [saved(pick(5), "their 1st")])],
    }),
    trade([pick(4)], [player("b")]),
    1,
  );
  assert.deepEqual(history.talks, []);
});

test("notes a pick whose team changed hands", () => {
  const notes = (
    originalUserId: string | undefined,
    owners: [number, string][],
  ) =>
    matchHistory(
      source({
        talks: [
          talk(
            "t",
            "cy",
            ["2026-11-01"],
            [saved(pick(3), "1st", originalUserId)],
          ),
        ],
        decisions: [
          decision(
            "r",
            "2026-11-01",
            [],
            new Map([
              [
                "pick:2028:1:3",
                { label: "1st", ...(originalUserId && { originalUserId }) },
              ],
            ]),
          ),
        ],
        owners: new Map(owners),
      }),
      trade([pick(3)], [player("b")]),
      1,
    );
  const changed = notes("cy", [[3, "bo"]]);
  assert.deepEqual(changed.talks[0]?.matched.assets, ["1st" + MOVED]);
  assert.deepEqual(changed.decisions[0]?.matched.assets, ["1st" + MOVED]);
  assert.deepEqual(notes("bo", [[3, "bo"]]).talks[0]?.matched.assets, ["1st"]);
  assert.deepEqual(notes("cy", []).talks[0]?.matched.assets, ["1st"]);
  assert.deepEqual(notes(undefined, [[3, "bo"]]).talks[0]?.matched.assets, [
    "1st",
  ]);
});

test("never matches loose text", () => {
  const history = matchHistory(
    source({ talks: [talk("t", "cy", ["2026-11-01"])] }),
    trade([player("a running back")], [player("b")]),
    1,
  );
  assert.deepEqual(history.talks, []);
});

test("matches nobody for a side without a known owner", () => {
  const history = matchHistory(
    source({
      talks: [talk("t", "ann", ["2026-11-01"])],
      decisions: [decision("r", "2026-11-01", ["ann"])],
      owners: new Map(),
    }),
    trade([player("a")], [player("b")]),
    1,
  );
  assert.deepEqual([history.talks, history.decisions], [[], []]);
});

test("puts double matches first, then recent", () => {
  const b = saved(player("b"), "B");
  const ids = (talks: Talk[]) =>
    matchHistory(
      source({ talks }),
      trade([player("a")], [player("b")]),
      1,
    ).talks.map((t) => t.id);
  assert.deepEqual(
    ids([
      talk("mate-old", "ann", ["2026-10-01"]),
      // Its last round, not its first, says how recent a talk is.
      talk("asset-new", "cy", ["2026-09-01", "2026-12-01"], [b]),
      talk("mate-tie", "ann", ["2026-10-01"]),
      talk("both-oldest", "ann", ["2026-08-01"], [b]),
    ]),
    ["both-oldest", "asset-new", "mate-old", "mate-tie"],
  );
});

test("keeps five and counts the rest", () => {
  const dates = [1, 2, 3, 4, 5, 6, 7].map((day) => `2026-12-0${String(day)}`);
  const history = matchHistory(
    source({
      status: "partial",
      reason: "One season could not be read.",
      talks: dates.map((date) => talk(date, "ann", [date])),
      decisions: dates.slice(0, 6).map((d) => decision(d, d, ["ann"])),
    }),
    trade([player("a")], [player("b")]),
    1,
  );
  const newest = dates.toReversed();
  assert.deepEqual(
    history.talks.map((t) => t.to),
    newest.slice(0, 5),
  );
  assert.deepEqual(
    history.decisions.map((d) => d.date),
    newest.slice(1, 6),
  );
  assert.deepEqual(history.omitted, { talks: 2, decisions: 1 });
  assert.equal(history.status, "partial");
  assert.equal(history.reason, "One season could not be read.");
});

test("handles a trade with three teams", () => {
  const history = matchHistory(
    source({
      talks: [
        talk("ann", "ann", ["2026-12-01"]),
        talk("bo", "bo", ["2026-12-02"], [saved(player("c"), "C")]),
        talk("me", "me", ["2026-12-03"]),
      ],
    }),
    trade([player("a")], [player("b")], [player("c")]),
    1,
  );
  assert.deepEqual(
    history.talks.map((t) => [t.id, t.matched]),
    [
      ["bo", { leaguemate: true, assets: ["C"] }],
      ["ann", { leaguemate: true, assets: [] }],
    ],
  );
});
