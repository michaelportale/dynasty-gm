import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  actionProblem,
  fromOffer,
  readOfferSnapshot,
  type ReaderOffer,
  snapshotTimeProblem,
} from "./offer-review.ts";

const corpus = join(import.meta.dirname, "../tests/parity/reader/v1");
const now = "2026-11-19T12:00:00Z";

test("v1 recovers valid peers without coercing transaction IDs", (t) => {
  const { accepted, rejected } = JSON.parse(
    readFileSync(join(corpus, "transaction-ids.json"), "utf8"),
  ) as { accepted: string[]; rejected: unknown[] };
  const saved = JSON.parse(
    readFileSync(join(corpus, "offers.json"), "utf8"),
  ) as {
    offers: [object, ...object[]];
  };
  const dir = mkdtempSync(join(tmpdir(), "reader-ids-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const path = join(dir, "latest.json");
  const offers = [...rejected, ...accepted].map((transactionId) => ({
    ...saved.offers[0],
    transactionId,
  }));
  writeFileSync(path, JSON.stringify({ ...saved, offers }));
  const inbox = readOfferSnapshot(path);
  assert.equal(inbox.malformed, rejected.length);
  assert.equal(inbox.duplicateIds.size, 0);
  assert.deepEqual(
    inbox.offers.map((o) => o.transactionId),
    accepted,
  );
});

test("v1 preserves opaque IDs, both clocks and the original roster of an acquired pick", () => {
  const inbox = readOfferSnapshot(join(corpus, "offers.json"));
  assert.equal(inbox.schemaVersion, 1);
  assert.equal(inbox.malformed, 0);
  assert.equal(inbox.duplicateIds.size, 0);
  assert.equal(inbox.myRosterId, 6);
  assert.equal(inbox.retrievedAt, "2026-11-19T11:54:00.123456Z");
  const [incoming, outgoing, waiting, multi, faab, repeated] = inbox.offers;
  assert.ok(incoming && outgoing && waiting && multi && faab && repeated);
  assert.equal(incoming.observedAt, "2026-11-17T10:03:00.123000Z");
  assert.equal(incoming.retrievedAt, inbox.retrievedAt);
  assert.equal(snapshotTimeProblem(inbox.retrievedAt, now), undefined);
  assert.equal(actionProblem(incoming, 6), undefined);
  const trade = fromOffer(incoming, 6, inbox.leagueId, now);
  assert.ok(typeof trade !== "string");
  assert.equal(trade.id, "000012345678901234567890");
  assert.deepEqual(trade.sides, [
    {
      rosterId: 6,
      sends: [{ asset: { kind: "player", playerId: "102" }, toRosterId: 2 }],
    },
    {
      rosterId: 2,
      sends: [
        { asset: { kind: "player", playerId: "101" }, toRosterId: 6 },
        {
          asset: {
            kind: "draft_pick",
            originalRosterId: 1,
            season: 2027,
            round: 1,
          },
          toRosterId: 6,
        },
      ],
    },
  ]);
  assert.deepEqual(outgoing.sends, [
    {
      kind: "draft_pick",
      originalRosterId: 2,
      season: 2028,
      round: 2,
      senderRosterId: 6,
      recipientRosterId: 4,
      label: "Manager A's 2028 round 2",
    },
  ]);
  assert.match(actionProblem(outgoing, 6) ?? "", /Outgoing/);
  assert.match(actionProblem(waiting, 6) ?? "", /already consented/);
  assert.deepEqual(multi.participantRosterIds, [6, 2, 4]);
  assert.equal(typeof fromOffer(multi, 6, inbox.leagueId, now), "string");
  assert.deepEqual(faab.unresolvedFaab, ["2-6-10"]);
  assert.match(actionProblem(faab, 6) ?? "", /FAAB/);
  assert.match(actionProblem(repeated, 6) ?? "", /consent/);
});

test("a pending snapshot must agree with my side even if both endpoints are participants", () => {
  const inbox = readOfferSnapshot(join(corpus, "offers.json"));
  const [offer] = inbox.offers;
  assert.ok(offer);
  const [give] = offer.sends;
  assert.ok(give);
  for (const [from, to] of [
    [2, 6],
    [6, 6],
    [6, 3],
  ] as const) {
    const invalid: ReaderOffer = {
      ...offer,
      sends: [{ ...give, senderRosterId: from, recipientRosterId: to }],
    };
    assert.equal(typeof fromOffer(invalid, 6, inbox.leagueId, now), "string");
  }
  for (const participantRosterIds of [
    [6, 6],
    [1, 2],
    [2, 6, 4],
  ]) {
    assert.equal(
      typeof fromOffer(
        { ...offer, participantRosterIds },
        6,
        inbox.leagueId,
        now,
      ),
      "string",
    );
  }
});

test("v1 distinguishes an incomplete read from an empty inbox", () => {
  const limited = readOfferSnapshot(join(corpus, "limited.json"));
  assert.equal(limited.possiblyTruncated, true);
  assert.deepEqual(
    limited.offers.map((o) => o.transactionId),
    ["3"],
  );
  const empty = readOfferSnapshot(join(corpus, "empty.json"));
  assert.equal(empty.possiblyTruncated, false);
  assert.equal(empty.total, 0);
});

test("legacy rows without consent or row times remain readable but cannot authorize a decision", () => {
  const inbox = readOfferSnapshot(join(corpus, "legacy.json"));
  assert.equal(inbox.malformed, 0);
  assert.doesNotMatch(JSON.stringify(inbox), /omit-this-marker/);
  const [offer] = inbox.offers;
  assert.ok(offer);
  assert.equal(offer.observedAt, undefined);
  assert.equal(offer.retrievedAt, undefined);
  assert.match(actionProblem(offer, inbox.myRosterId) ?? "", /consent/);
});
