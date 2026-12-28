import { format, type EvaluationContext } from "../analysis/evaluator.ts";
import {
  buildAnswer,
  type AnswerFacts,
  type TradeAnswer,
} from "../analysis/trade-answer.ts";
import {
  compareIncoming,
  type ComparableBid,
} from "../analysis/competing-offers.ts";
import { saveDecision } from "../analysis/journal.ts";
import { assetKey, type ProposalInventory } from "../analysis/validity.ts";
import type { Asset } from "../domain/types.ts";
import {
  actionProblem,
  asAsset,
  fromOffer,
  readOfferSnapshot,
  snapshotTimeProblem,
  type ReaderOffer,
} from "../offer-review.ts";
import { describeAsset } from "../proposal-report.ts";
import { ATTRIBUTION, type ValueFormat } from "../values/dynastyprocess.ts";
import type { Snapshot } from "../values/source.ts";
import type { SleeperRoster, SleeperLeague } from "../sleeper/public.ts";
import type { LeagueConfig } from "../config.ts";
import { CliError, journalError } from "./input.ts";
import type { ParsedCommand } from "./options.ts";
import type { EvaluateProposal } from "./evaluate-proposal.ts";
function offerTerms(o: ReaderOffer) {
  const terms = (items: ReaderOffer["sends"]) =>
    items.map((a) => ({
      ...asAsset(a),
      senderRosterId: a.senderRosterId,
      recipientRosterId: a.recipientRosterId,
    }));
  return {
    transactionId: o.transactionId,
    direction: o.direction,
    observedAt: o.observedAt ?? null,
    retrievedAt: o.retrievedAt ?? null,
    participantRosterIds: o.participantRosterIds,
    consenterRosterIds: o.consenterRosterIds ?? null,
    sends: terms(o.sends),
    receives: terms(o.receives),
    hasUnresolvedFaab: o.unresolvedFaab.length > 0,
    warningCount: o.warnings.length,
  };
}
interface ObservedOptions {
  snapshotPath: string;
  config: LeagueConfig;
  context: EvaluationContext;
  league: SleeperLeague;
  rosters: readonly SleeperRoster[];
  nowTime: string;
  flags: ParsedCommand["flags"];
  recording: ParsedCommand["recording"];
  latest: Snapshot;
  valueFormat: ValueFormat;
  inventoryFor: (assets: readonly Asset[]) => Promise<ProposalInventory>;
  applyProposal: EvaluateProposal;
  journalOptions: { now: Date; directory?: string };
  out: (line: string) => void;
  /** Present in JSON mode: what each answer needs, and where it goes. */
  answering?: AnswerFacts & { collect: (answer: TradeAnswer) => void };
}
export async function observedOffers({
  snapshotPath,
  config,
  context,
  league,
  rosters,
  nowTime,
  flags,
  recording,
  latest,
  valueFormat,
  inventoryFor,
  applyProposal,
  journalOptions,
  out,
  answering,
}: ObservedOptions) {
  const { rosterId: myRosterId, values } = context;
  const snapshot = readOfferSnapshot(snapshotPath);
  if (
    snapshot.leagueId !== config.leagueId ||
    snapshot.userId !== config.userId ||
    snapshot.myRosterId !== myRosterId
  ) {
    throw new CliError(
      "The offer snapshot belongs to a different league, account, or roster. Re-run the reader.",
    );
  }
  out(
    `${String(snapshot.total)} offer(s) from the snapshot read at ${snapshot.retrievedAt}. Re-run the reader for current offers.`,
  );
  const timeIssue = snapshotTimeProblem(snapshot.retrievedAt, nowTime);
  if (timeIssue) out(timeIssue);
  if (snapshot.possiblyTruncated)
    out("Warning: the reader may not have seen every offer.");
  const skipped = snapshot.malformed
    ? `Skipped ${String(snapshot.malformed)} malformed offer(s). Refresh the reader.`
    : undefined;
  if (skipped) out(skipped);
  for (const warning of snapshot.warnings) out("Warning: " + warning);
  const problems = snapshot.malformedIds
    .filter((id) => flags.offer === undefined || id === flags.offer)
    .map((offerId) => ({
      offerId,
      reason: "Malformed offer row. Refresh the reader.",
    }));
  const problem = (offerId: string, reason: string) => {
    out(reason);
    if (!problems.some((p) => p.offerId === offerId && p.reason === reason))
      problems.push({ offerId, reason });
  };
  const notes: string[] = [];
  const note = (line: string) => {
    notes.push(line);
    out(line);
  };
  const bids: ComparableBid[] = [];
  const commitments: { id: string; direction: string; keys: string[] }[] = [];
  let recorded = false;
  // A malformed row is present but unreadable, so a JSON reader gets it as a
  // problem and is not told the offer is gone. Nothing can be recorded for it.
  const unreadable =
    answering !== undefined &&
    !recording &&
    snapshot.malformedIds.includes(flags.offer ?? "");
  if (
    flags.offer &&
    !unreadable &&
    !snapshot.offers.some((o) => o.transactionId === flags.offer)
  )
    throw new CliError("Requested offer was not found in the snapshot.");
  for (const offer of snapshot.offers) {
    const selected =
      flags.offer === undefined || flags.offer === offer.transactionId;
    if (selected)
      out(
        `[${offer.direction.toUpperCase()}] ${offer.partner} · offer ${offer.transactionId}`,
      );
    if (snapshot.duplicateIds.has(offer.transactionId)) {
      if (selected)
        problem(
          offer.transactionId,
          "Duplicate transaction ID. Refresh the reader.",
        );
      continue;
    }
    const trade = fromOffer(offer, myRosterId, config.leagueId, nowTime);
    if (typeof trade === "string") {
      if (selected) problem(offer.transactionId, trade);
      continue;
    }
    const assets = [...offer.sends, ...offer.receives];
    const offerContext: EvaluationContext = {
      ...context,
      labels: new Map(
        assets.flatMap((a) =>
          a.kind === "player" ? [[a.playerId, a.label]] : [],
        ),
      ),
    };
    const inventory = await inventoryFor(assets);
    const retrievedAt = offer.retrievedAt ?? snapshot.retrievedAt;
    const offerTimeIssue = snapshotTimeProblem(retrievedAt, nowTime);
    const sourceTimeIssue =
      offer.observedAt && Date.parse(offer.observedAt) > Date.parse(retrievedAt)
        ? "Offer creation time is later than its retrieval. Refresh the reader."
        : undefined;
    const warnings = [
      ...new Set(
        [
          timeIssue,
          offerTimeIssue,
          sourceTimeIssue,
          actionProblem(offer, myRosterId),
          offer.unresolvedFaab.length
            ? "Unresolved FAAB. Confirm the amount and direction in Sleeper."
            : undefined,
          ...offer.warnings,
        ].filter((x) => x !== undefined),
      ),
    ];
    const report = applyProposal(
      trade,
      inventory,
      offerContext,
      warnings,
      flags.offer === offer.transactionId ||
        flags.record === offer.transactionId
        ? flags.cut
        : undefined,
    );
    if (selected) {
      report.lines.forEach(out);
      answering?.collect(
        buildAnswer({
          trade,
          inventory,
          context: offerContext,
          report,
          points: answering.points,
          ...(answering.issue && { issue: answering.issue }),
          prices: answering.prices,
          league,
          roster: rosters.find((r) => r.roster_id === myRosterId),
          offer: {
            id: offer.transactionId,
            direction: offer.direction,
            partner: offer.partner,
            observedAt: offer.observedAt ?? null,
            retrievedAt,
          },
          holds: warnings,
          ruleNotes: config.ruleNotes ?? [],
        }),
      );
    }
    if (
      offer.direction !== "incoming" &&
      !timeIssue &&
      !offerTimeIssue &&
      report.validity.status === "verified"
    ) {
      commitments.push({
        id: trade.id,
        direction: offer.direction,
        keys: trade.sides[0].sends.map((t) => assetKey(t.asset)),
      });
    }
    if (offer.transactionId === recording?.id && report.actionable) {
      try {
        const receipt = saveDecision(
          {
            leagueId: config.leagueId,
            userId: config.userId,
            rosterId: myRosterId,
          },
          {
            trade,
            observedAt: offer.observedAt ?? null,
            retrievedAt,
            decidedAt: nowTime,
            decision: recording.decision,
            reason: recording.reason,
            unresolvedFaab: [],
            assessment: {
              status: report.supported ? "supported" : "withheld",
              cuts: report.cuts,
              ...(values.picksAsOf && { picksAsOf: values.picksAsOf }),
            },
            baseline: report.score,
            market: {
              snapshot: latest,
              format: valueFormat,
              asOf: values.asOf,
            },
            rosterEvidence: {
              retrievedAt: nowTime,
              rosterPositions: league.roster_positions,
              rosters: rosters.map(({ roster_id, players, reserve, taxi }) => ({
                roster_id,
                players: players ?? null,
                reserve: reserve ?? null,
                taxi: taxi ?? null,
              })),
              tradedPicks: inventory.tradedPicks ?? null,
            },
            offerEvidence: {
              offer: offerTerms(offer),
              snapshotRetrievedAt: snapshot.retrievedAt,
              truncated: snapshot.possiblyTruncated,
              warningCount: snapshot.warnings.length,
              priceStatus: report.sensitivity.status,
              assessment: report.supported
                ? report.score.direction
                : "withheld",
              sensitivity: report.sensitivity.lines,
              alternatives: snapshot.offers
                .filter((o) => o.transactionId !== offer.transactionId)
                .map(offerTerms),
            },
          },
          journalOptions,
        );
        note(
          receipt.created
            ? "Saved decision to your private journal."
            : "Already recorded this decision.",
        );
        recorded = true;
      } catch (e) {
        throw journalError(e);
      }
    }
    if (report.actionable) {
      const send = trade.sides[0].sends.map((t) => t.asset);
      const recv = trade.sides[1].sends.map((t) => t.asset);
      bids.push({
        id: trade.id,
        partner: offer.partner,
        sends: send.map((a) => ({
          key: assetKey(a),
          label: describeAsset(a, offerContext),
        })),
        gives: send.map((a) => describeAsset(a, offerContext)).join(" + "),
        receives: recv.map((a) => describeAsset(a, offerContext)).join(" + "),
        price: report.supported
          ? `baseline market delta ${format(report.score.marketGet - report.score.marketGive)}`
          : "price is conditional or unavailable",
      });
    }
  }
  if (recording && !recorded)
    throw new CliError(
      "Did not record: requested offer was not found or its terms/availability could not be verified.",
    );
  compareIncoming(bids, values.asOf, flags.offer).forEach(note);
  const displayed = flags.offer
    ? bids.filter((b) => b.id === flags.offer)
    : bids;
  for (const commitment of commitments) {
    const affected = displayed.filter((b) =>
      b.sends.some((a) => commitment.keys.includes(a.key)),
    );
    if (affected.length)
      note(
        `Revisit ${commitment.direction} offer ${commitment.id}: it uses an asset also sent by incoming offer(s) ${affected.map((b) => b.id).join(", ")}. Check availability.`,
      );
  }
  note(ATTRIBUTION);
  return {
    snapshot: {
      retrievedAt: snapshot.retrievedAt,
      total: snapshot.total,
      possiblyTruncated: snapshot.possiblyTruncated,
      warnings: [
        ...(timeIssue ? [timeIssue] : []),
        ...(skipped ? [skipped] : []),
        ...snapshot.warnings,
      ],
    },
    problems,
    notes,
  };
}
