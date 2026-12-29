import { saveDecision, type ManagerDecision } from "../analysis/journal.ts";
import type { Recorded, TradeAnswer } from "../analysis/trade-answer.ts";
import type { ProposalInventory } from "../analysis/validity.ts";
import type { LeagueConfig } from "../config.ts";
import type { Trade } from "../domain/types.ts";
import type { SleeperRoster, SleeperLeague } from "../sleeper/public.ts";
import type { ValueFormat, ValueTable } from "../values/dynastyprocess.ts";
import type { Snapshot } from "../values/source.ts";
import type { EvaluateProposal } from "./evaluate-proposal.ts";
import { journalError } from "./input.ts";

export interface RecordInput {
  config: LeagueConfig;
  rosterId: number;
  trade: Trade;
  observedAt: string | null;
  retrievedAt?: string;
  decidedAt: string;
  decision: ManagerDecision;
  reason: string;
  report: ReturnType<EvaluateProposal>;
  values: ValueTable;
  latest: Snapshot;
  valueFormat: ValueFormat;
  league: SleeperLeague;
  rosters: readonly SleeperRoster[];
  inventory: ProposalInventory;
  /** What was known about the offer, and only that. */
  offerFacts: object;
  /** The structured answer, when one was printed. Saved without its history. */
  answer?: TradeAnswer | undefined;
  journalOptions: { now: Date; directory?: string };
}

/** Words from past talks stay in the talk log, not in other records. */
function withoutHistory({ history, ...answer }: TradeAnswer) {
  const caveats = answer.caveats.filter((c) => c !== history.reason);
  return { ...answer, caveats };
}

export function recordDecision({
  config,
  rosterId,
  trade,
  observedAt,
  retrievedAt,
  decidedAt,
  decision,
  reason,
  report,
  values,
  latest,
  valueFormat,
  league,
  rosters,
  inventory,
  offerFacts,
  answer,
  journalOptions,
}: RecordInput): { id: string; created: boolean } {
  return saveDecision(
    { leagueId: config.leagueId, userId: config.userId, rosterId },
    {
      trade,
      observedAt,
      ...(retrievedAt && { retrievedAt }),
      decidedAt,
      decision,
      reason,
      unresolvedFaab: [],
      assessment: {
        status: report.supported ? "supported" : "withheld",
        cuts: report.cuts,
        ...(values.picksAsOf && { picksAsOf: values.picksAsOf }),
      },
      baseline: report.score,
      market: { snapshot: latest, format: valueFormat, asOf: values.asOf },
      rosterEvidence: {
        retrievedAt: decidedAt,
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
        ...offerFacts,
        priceStatus: report.sensitivity.status,
        assessment: report.supported ? report.score.direction : "withheld",
        sensitivity: report.sensitivity.lines,
        // Otherwise stored as printed: serializing drops what JSON cannot hold.
        ...(answer && {
          answer: JSON.parse(JSON.stringify(withoutHistory(answer))) as unknown,
        }),
      },
    },
    journalOptions,
  );
}

/** A failure is returned, so that the evaluated answer is not lost with it. */
export function tryRecord(input: RecordInput): Recorded {
  try {
    const { id, created } = recordDecision(input);
    return { status: created ? "saved" : "already", id };
  } catch (e) {
    return { status: "failed", reason: journalError(e).message };
  }
}

export function recordedLine(recorded: Recorded): string {
  if (recorded.status === "failed") return recorded.reason;
  return recorded.status === "saved"
    ? "Saved decision to your private journal."
    : "Already recorded this decision.";
}
