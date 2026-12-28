import { parseArgs } from "node:util";
import type { ManagerDecision } from "../analysis/journal.ts";
import { CliError } from "./input.ts";
export const USAGE = `Usage:
  npm run evaluate -- --give "Player A, 2027 1st" --get "Player B" [--with <roster ID>]
  npm run evaluate -- --offers                    compare observed incoming offers with holding
  npm run evaluate -- --offer <ID> [--cut "Player C, Player D"]
  npm run evaluate -- --offers --record <ID> --decision accept|pass|hold --reason "..."
  npm run evaluate -- --offers --json             one JSON document, also with --offer or --give/--get
  npm run review -- --days 30 [--roster <ID>]      review journaled decisions at the same horizon
  npm run recon -- [--round <number>]            read-only playoff opponent and seeding
  npm run backtest -- --pick-history              separate traded picks from rookie outcomes
  npm run prices                                 test whether this league pays differently from the market

Assets are comma-separated. Use player:<Sleeper ID> for an unlisted player.
A pick is "<season> <round> from roster <original roster ID>". Without an origin,
the pick denotes the sender's original right. Supply --with when ownership
cannot identify one counterparty. --hypothetical shows estimates for a sketch.
--cut simulates releasing a retained active player. All league access is read-only.`;

export function parseCommand(
  argv: readonly string[],
  out: (line: string) => void,
) {
  const { positionals, values: flags } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      give: { type: "string" },
      get: { type: "string" },
      with: { type: "string" },
      offers: { type: "boolean" },
      hypothetical: { type: "boolean" },
      offer: { type: "string" },
      "pick-history": { type: "boolean" },
      cut: { type: "string" },
      record: { type: "string" },
      decision: { type: "string" },
      reason: { type: "string" },
      days: { type: "string" },
      roster: { type: "string" },
      round: { type: "string" },
      json: { type: "boolean" },
    },
  });
  if (flags.help) {
    out(USAGE);
    return { exit: 0 } as const;
  }
  const command = positionals[0];
  if (
    command !== "evaluate" &&
    command !== "backtest" &&
    command !== "prices" &&
    command !== "review" &&
    command !== "recon"
  ) {
    // A program reading the output cannot take usage text for an answer.
    if (flags.json) throw new CliError("Unknown command. See usage.");
    out(USAGE);
    return { exit: command === undefined ? 0 : 2 } as const;
  }

  if (positionals.length !== 1)
    throw new CliError("Supply one command and named options only.");
  let allowed: readonly string[];
  if (command === "review") allowed = ["days", "roster"];
  else if (command === "recon") allowed = ["round"];
  else if (command === "backtest") allowed = ["pick-history"];
  else if (command === "prices") allowed = [];
  else if (flags.offers || flags.offer !== undefined)
    allowed = [
      "offers",
      "offer",
      "record",
      "reason",
      "decision",
      "cut",
      "json",
    ];
  else allowed = ["give", "get", "with", "cut", "hypothetical", "json"];
  if (Object.keys(flags).some((key) => !allowed.includes(key)))
    throw new CliError("Incompatible options for this command. See usage.");
  if (flags.offer !== undefined && !/^\d{1,24}$/.test(flags.offer))
    throw new CliError("--offer must be a numeric offer ID.");
  if (flags.offers && flags.offer)
    throw new CliError("Use either --offers or --offer <id>.");
  if (flags.offers && flags.cut && !flags.record)
    throw new CliError("For a specific offer's cut use --offer <id>.");
  if (flags.offer && flags.record && flags.offer !== flags.record)
    throw new CliError("The selected offer must match the decision's offer.");
  let recording:
    { id: string; decision: ManagerDecision; reason: string } | undefined;
  if (
    flags.record !== undefined ||
    flags.reason !== undefined ||
    flags.decision !== undefined
  ) {
    const { record, decision, reason } = flags;
    if (
      !record ||
      !/^\d{1,24}$/.test(record) ||
      (decision !== "accept" && decision !== "pass" && decision !== "hold") ||
      !reason?.trim()
    )
      throw new CliError(
        "A decision needs --offers --record <offer ID> --decision accept|pass|hold --reason <text>.",
      );
    recording = { id: record, decision, reason };
  }
  const days = Number(flags.days ?? 30);
  if (command === "review" && (!Number.isSafeInteger(days) || days <= 0))
    throw new CliError("Review days must be a positive whole number.");
  if (
    flags.roster !== undefined &&
    (!Number.isSafeInteger(Number(flags.roster)) || Number(flags.roster) <= 0)
  )
    throw new CliError("The review roster must be a positive integer.");
  const round = Number(flags.round ?? 1);
  if (!Number.isSafeInteger(round) || round < 1 || round > 6)
    throw new CliError("Round must be a whole number from 1 to 6.");
  return { command, flags, recording, days, round } as const;
}
export type ParsedCommand = Extract<
  ReturnType<typeof parseCommand>,
  { flags: object }
>;
