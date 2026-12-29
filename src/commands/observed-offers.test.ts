/** SYNTHETIC: invented league, rosters and offers. */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { HistorySource } from "../analysis/history.ts";
import type { SleeperLeague, SleeperRoster } from "../sleeper/public.ts";
import { SHA_NEW, table } from "../testing/fixtures.ts";
import { proposalEvaluator } from "./evaluate-proposal.ts";
import { observedOffers } from "./observed-offers.ts";

const values = table();
const league: SleeperLeague = {
  league_id: "100",
  season: "2026",
  status: "in_season",
  total_rosters: 2,
  roster_positions: ["RB", "WR", "BN"],
};
const rosters: SleeperRoster[] = [
  { roster_id: 1, players: ["102"] },
  { roster_id: 2, players: ["101"] },
];
const nowTime = "2026-11-19T12:00:00.000Z";

const player = (playerId: string, from: number, to: number) => ({
  kind: "player",
  label: playerId,
  playerId,
  senderRosterId: from,
  recipientRosterId: to,
});
const offer = (transactionId: string) => ({
  transactionId,
  direction: "incoming",
  partner: "Manager A",
  participantRosterIds: [1, 2],
  consenterRosterIds: [2],
  warnings: [],
  unresolvedFaab: [],
  sends: [player("102", 1, 2)],
  receives: [player("101", 2, 1)],
});

const NOTHING_SAVED: HistorySource = {
  status: "ok",
  reason: null,
  today: "2026-11-19",
  talks: [],
  decisions: [],
  owners: new Map(),
};

/** Records offer 71 out of two offers in a temporary directory. */
function recording(t: TestContext, failLater: boolean, past = NOTHING_SAVED) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "observed-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const snapshotPath = join(root, "latest.json");
  writeFileSync(
    snapshotPath,
    JSON.stringify({
      leagueId: "100",
      userId: "7",
      myRosterId: 1,
      retrievedAt: "2026-11-19T11:00:00Z",
      possiblyTruncated: false,
      warnings: [],
      offers: [offer("71"), offer("72")],
    }),
  );
  const journal = join(root, "journal");
  const lines: string[] = [];
  const evaluate = proposalEvaluator(rosters, league, values, 1, {
    status: "missing",
  });
  let evaluated = 0;
  const done = observedOffers({
    snapshotPath,
    config: {
      leagueId: "100",
      userId: "7",
      account: "manager_l",
      managerNames: new Map(),
    },
    context: { values, rosterId: 1, evaluationTime: nowTime },
    league,
    rosters,
    nowTime,
    flags: { offers: true },
    recording: { id: "71", decision: "pass", reason: "Keep WR depth." },
    latest: { sha: SHA_NEW, committedAt: "2026-11-13T09:47:01Z" },
    valueFormat: "1qb",
    inventoryFor: () => Promise.resolve({ rosters, season: 2026 }),
    applyProposal: (...args) => {
      if (failLater && ++evaluated === 2) throw new Error("Later offer.");
      return evaluate(...args);
    },
    past,
    journalOptions: { now: new Date(nowTime), directory: journal },
    out: (line) => lines.push(line),
  });
  return { done, journal, lines };
}

test("saves no decision when a later offer cannot be evaluated", async (t) => {
  const { done, journal, lines } = recording(t, true);
  await assert.rejects(done, /Later offer/);
  assert.equal(existsSync(journal), false);
  assert.ok(!lines.includes("Saved decision to your private journal."));
});

test("prints the saved line right after the recorded offer", async (t) => {
  const { done, journal, lines } = recording(t, false);
  assert.equal((await done).recorded?.status, "saved");
  const saved = lines.indexOf("Saved decision to your private journal.");
  const later = lines.findIndex((line) => line.includes("offer 72"));
  assert.ok(saved > 0);
  assert.equal(later, saved + 1);
  assert.equal(
    readdirSync(journal, { recursive: true, encoding: "utf8" }).filter((name) =>
      name.endsWith(".json"),
    ).length,
    1,
  );
});

test("prints an offer's history before what became of its decision", async (t) => {
  const leaguemate = { userId: "8", name: "Manager A" };
  const { done, lines } = recording(t, false, {
    ...NOTHING_SAVED,
    owners: new Map([
      [1, "7"],
      [2, "8"],
    ]),
    talks: [
      {
        id: "e".repeat(64),
        leaguemate,
        rounds: [
          {
            id: "e".repeat(64),
            sequence: 1,
            loggedAt: nowTime,
            corrected: false,
            content: { leaguemate, date: "2026-11-18" },
          },
        ],
      },
    ],
  });
  await done;
  const saved = lines.indexOf("Saved decision to your private journal.");
  const section = [
    "Past talks and decisions:",
    "  Manager A, 18 Nov 2026, 1 round, open [eeeeeeee]",
    "    18 Nov  no package said [eeeeeeee]",
    "            you: not said    them: not said",
  ];
  assert.deepEqual(lines.slice(saved - section.length, saved), section);
  // The second offer is from the same leaguemate and shows it again.
  assert.equal(lines.filter((line) => line === section[0]).length, 2);
});
