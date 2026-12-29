import { format, type EvaluationContext } from "../analysis/evaluator.ts";
import { compareLineups } from "../analysis/lineup.ts";
import type { LoadedTrackRecord } from "../analysis/track-record.ts";
import {
  currentPickTier,
  type ProposalInventory,
} from "../analysis/validity.ts";
import type { Trade } from "../domain/types.ts";
import { assessProposal } from "../proposal-report.ts";
import type { SleeperRoster, SleeperLeague } from "../sleeper/public.ts";
import type { ValueTable } from "../values/dynastyprocess.ts";
import { CliError, parseAssets } from "./input.ts";
export function proposalEvaluator(
  rosters: readonly SleeperRoster[],
  league: SleeperLeague,
  values: ValueTable,
  myRosterId: number,
  trackRecord: LoadedTrackRecord,
) {
  return (
    trade: Trade,
    inventory: ProposalInventory,
    baseContext: EvaluationContext,
    holds: readonly string[],
    cutText?: string,
  ) => {
    const ids = (side: (typeof trade.sides)[number]) =>
      side.sends.flatMap((t) =>
        t.asset.kind === "player" ? [t.asset.playerId] : [],
      );
    const cuts =
      cutText === undefined
        ? []
        : parseAssets(cutText, values, myRosterId).map((asset) => {
            if (asset.kind !== "player")
              throw new CliError(
                "--cut requires an active player name or player:<ID>.",
              );
            return asset;
          });
    if (cutText !== undefined && !cuts.length)
      throw new CliError("--cut needs one or more active players.");
    const lineup = compareLineups({
      roster: rosters.find((r) => r.roster_id === myRosterId),
      rosterPositions: league.roster_positions,
      settings: league.settings,
      give: ids(trade.sides[0]),
      receive: ids(trade.sides[1]),
      values,
      cuts: cuts.map((a) => a.playerId),
    });
    if (lineup.cutIssue) throw new CliError(lineup.cutIssue);
    const adjusted: EvaluationContext = {
      ...baseContext,
      pickTier: (p) => currentPickTier(p, inventory),
      rosterCosts: cuts,
    };
    let rosterVerdict: string | undefined;
    if (lineup.addedOver === undefined)
      rosterVerdict =
        "Verdict withheld until active roster capacity can be verified.";
    // A roster already over the limit needs its cut with or without the trade,
    // so only the places this trade adds are a cost of it.
    else if (lineup.addedOver > 0)
      rosterVerdict =
        "Verdict withheld until the roster remedy and its cost are known.";
    const report = assessProposal(
      trade,
      inventory,
      adjusted,
      holds,
      rosterVerdict,
      trackRecord,
    );
    const cost = cuts.map((a) => values.player(a.playerId)?.value);
    const costLine = cost.length
      ? [
          "Hypothetical cut market cost: " +
            (cost.every((x) => x !== undefined)
              ? format(cost.reduce((sum, n) => sum + n, 0))
              : "partially unpriced") +
            ". Included in the give-side totals.",
        ]
      : [];
    return {
      ...report,
      cuts: cuts.map((a) => a.playerId),
      lines: [
        ...report.lines,
        ...costLine,
        "Roster consequences:",
        ...lineup.lines,
        ...lineup.blockers,
      ],
    };
  };
}
export type EvaluateProposal = ReturnType<typeof proposalEvaluator>;
