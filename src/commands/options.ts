import { parseArgs } from "node:util";
import { z } from "zod";
import type { ManagerDecision } from "../analysis/journal.ts";
import type { Mood, RoundContent, Temperature } from "../analysis/talk-log.ts";
import { CliError } from "./input.ts";
export const USAGE = `Usage:
  npm run evaluate -- --give "Player A, 2027 1st" --get "Player B" [--with <roster ID>]
  npm run evaluate -- --offers                    compare observed incoming offers with holding
  npm run evaluate -- --offer <ID> [--cut "Player C, Player D"]
  npm run evaluate -- --offers --record <ID> --decision accept|pass|hold --reason "..."
  npm run evaluate -- --give ... --get ... --decision accept|pass|hold --reason "..."
  node src/cli.ts evaluate --offers --json         one JSON document, also with --offer or --give/--get
  npm run review -- --days 30 [--roster <ID>]      review journaled decisions at the same horizon
  npm run review -- --until <YYYY-MM-DD>           review them all at the end of that UTC day
  node src/cli.ts review --json                    one JSON document, with --days, --until or --roster
  node src/cli.ts talk --with "Manager B" --give "Player A" --get "Player B, 2027 1st" --them cool --them-said "..."
                                                 save one round of a trade talk
  node src/cli.ts talk --with "Manager B" --ended died --reason "..."      or --ended offer
  node src/cli.ts talk --with "Manager B" --corrects <ID> ...              replace a saved round
  node src/cli.ts talk --retract <ID> --reason "..."                       withdraw a saved round
  node src/cli.ts talks [--with "Manager B"] [--player "Player A"] [--open] [--json]
                                                 list saved talks
  npm run recon -- [--round <number>]            read-only playoff opponent and seeding
  npm run backtest -- --pick-history              separate traded picks from rookie outcomes
  npm run prices                                 test whether this league pays differently from the market

Assets are comma-separated. Use player:<Sleeper ID> for an unlisted player.
A pick is "<season> <round> from roster <original roster ID>". In evaluate, a pick
without an origin denotes the sender's original right. Supply --with when ownership
cannot identify one counterparty. --hypothetical shows estimates for a sketch.
--cut simulates releasing a retained active player. All league access is read-only.

talk needs --with (a name, team name or roster ID) and something that was said:
--give, --get, --give-loose, --get-loose, --me, --them, --me-said, --them-said or
--ended. Temperatures are hot, warm, cool or cold. --on <YYYY-MM-DD> dates a past
round. --talk <ID> continues one talk and --new starts one. --corrects and --retract
take a round's ID, not the talk's: talks prints it at the end of the round's first
line, and as rounds[].id in JSON. Every ID can be cut to its first 8 characters.
Words that start with a dash need --me-said='-...'. Give each option once.
--json prints one JSON document.

In talk, a pick without an origin is saved exactly only in a round dated today, when
that side holds one such pick: that one, whoever's it was first. Otherwise it is kept
as said. When you know whose pick it is, name its origin, also for a side's own.

talks --player takes a name or player:<Sleeper ID>. --open leaves out talks that
ended or went quiet.`;

/** A round to log, or one to withdraw, checked as far as the words alone allow. */
export type TalkOptions =
  | { readonly retract: string; readonly reason: string }
  | {
      readonly retract?: undefined;
      readonly with: string;
      readonly give: string | undefined;
      readonly get: string | undefined;
      readonly giveLoose: string | undefined;
      readonly getLoose: string | undefined;
      readonly me: Mood | undefined;
      readonly them: Mood | undefined;
      readonly ended: RoundContent["ended"] | undefined;
      readonly on: string | undefined;
      readonly talk: string | undefined;
      readonly corrects: string | undefined;
      readonly fresh: boolean;
    };

/** Which saved talks to list. */
export interface TalksOptions {
  readonly with: string | undefined;
  readonly player: string | undefined;
  readonly open: boolean;
}

const TALK_TEXTS = [
  "with",
  "give",
  "get",
  "give-loose",
  "get-loose",
  "me",
  "me-said",
  "them",
  "them-said",
  "on",
  "ended",
  "reason",
  "talk",
  "corrects",
  "retract",
] as const;
type TalkFlags = Partial<Record<(typeof TALK_TEXTS)[number], string>> & {
  readonly new?: boolean;
};

function isTemperature(text: string): text is Temperature {
  return ["hot", "warm", "cool", "cold"].includes(text);
}
function mood(
  side: "me" | "them",
  temperature: string | undefined,
  said: string | undefined,
): Mood | undefined {
  if (temperature !== undefined && !isTemperature(temperature))
    throw new CliError(`--${side} must be hot, warm, cool or cold.`);
  if (temperature === undefined && said === undefined) return undefined;
  return {
    ...(temperature !== undefined && { temperature }),
    ...(said !== undefined && { said }),
  };
}
function ending(
  ended: string | undefined,
  reason: string | undefined,
): RoundContent["ended"] | undefined {
  if (ended !== undefined && ended !== "died" && ended !== "offer")
    throw new CliError("--ended must be died or offer.");
  if (ended === "died") {
    if (reason === undefined)
      throw new CliError("--ended died needs --reason <text>.");
    return { as: ended, reason };
  }
  if (reason !== undefined)
    throw new CliError("--reason goes with --ended died or --retract.");
  return ended && { as: ended };
}

function refuseRepeats(names: readonly string[]): void {
  const repeated = names.find((name, i) => names.indexOf(name) !== i);
  if (repeated === undefined) return;
  const once = ["give", "get"].includes(repeated)
    ? "Use it once and separate assets with commas."
    : "Use it once.";
  throw new CliError(`--${repeated} was given more than once. ${once}`);
}

function talkOptions(flags: TalkFlags): TalkOptions {
  for (const name of TALK_TEXTS)
    if (flags[name]?.trim() === "")
      throw new CliError(`--${name} cannot be blank.`);
  for (const name of ["give", "get"] as const)
    if (flags[name]?.split(",").every((part) => part.trim() === ""))
      throw new CliError(`--${name} names nothing.`);
  // IDs are lowercase hex, and a pasted one may not be.
  const id = (name: "talk" | "corrects" | "retract") => {
    const text = flags[name]?.toLowerCase();
    if (text !== undefined && !/^[0-9a-f]{8,64}$/.test(text))
      throw new CliError(
        `--${name} needs a saved ID, or its first 8 or more characters.`,
      );
    return text;
  };
  const { reason, on } = flags;
  const retract = id("retract");
  if (retract !== undefined) {
    if (
      Object.keys(flags).some((k) => !["retract", "reason", "json"].includes(k))
    )
      throw new CliError("--retract takes only --reason and --json.");
    if (reason === undefined)
      throw new CliError("--retract needs --reason <text>.");
    return { retract, reason };
  }
  if (flags.with === undefined)
    throw new CliError("Name the leaguemate with --with.");
  const talk = id("talk"),
    corrects = id("corrects"),
    fresh = flags.new ?? false;
  if (
    [talk !== undefined, corrects !== undefined, fresh].filter(Boolean).length >
    1
  )
    throw new CliError("Use only one of --talk, --new and --corrects.");
  if (on !== undefined && !z.iso.date().safeParse(on).success)
    throw new CliError("--on must be a calendar date, YYYY-MM-DD.");
  const said = {
    give: flags.give,
    get: flags.get,
    giveLoose: flags["give-loose"],
    getLoose: flags["get-loose"],
    me: mood("me", flags.me, flags["me-said"]),
    them: mood("them", flags.them, flags["them-said"]),
    ended: ending(flags.ended, reason),
  };
  if (Object.values(said).every((part) => part === undefined))
    throw new CliError(
      "A round needs something besides the date: a package, a temperature, words or an ending.",
    );
  return { with: flags.with, ...said, on, talk, corrects, fresh };
}

function talksOptions(flags: {
  readonly with?: string;
  readonly player?: string;
  readonly open?: boolean;
}): TalksOptions {
  for (const name of ["with", "player"] as const)
    if (flags[name]?.trim() === "")
      throw new CliError(`--${name} cannot be blank.`);
  return {
    with: flags.with,
    player: flags.player,
    open: flags.open ?? false,
  };
}

export function parseCommand(
  argv: readonly string[],
  out: (line: string) => void,
) {
  const {
    positionals,
    values: flags,
    tokens,
  } = parseArgs({
    args: [...argv],
    tokens: true,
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
      until: { type: "string" },
      roster: { type: "string" },
      round: { type: "string" },
      json: { type: "boolean" },
      "give-loose": { type: "string" },
      "get-loose": { type: "string" },
      me: { type: "string" },
      "me-said": { type: "string" },
      them: { type: "string" },
      "them-said": { type: "string" },
      on: { type: "string" },
      ended: { type: "string" },
      talk: { type: "string" },
      new: { type: "boolean" },
      corrects: { type: "string" },
      retract: { type: "string" },
      player: { type: "string" },
      open: { type: "boolean" },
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
    command !== "recon" &&
    command !== "talk" &&
    command !== "talks"
  ) {
    // A program reading the output cannot take usage text for an answer.
    if (flags.json) throw new CliError("Unknown command. See usage.");
    out(USAGE);
    return { exit: command === undefined ? 0 : 2 } as const;
  }

  if (positionals.length !== 1)
    throw new CliError("Supply one command and named options only.");
  let allowed: readonly string[];
  const observed = flags.offers === true || flags.offer !== undefined;
  if (command === "review") allowed = ["days", "until", "roster", "json"];
  else if (command === "recon") allowed = ["round"];
  else if (command === "backtest") allowed = ["pick-history"];
  else if (command === "prices") allowed = [];
  else if (command === "talk") allowed = [...TALK_TEXTS, "new", "json"];
  else if (command === "talks") allowed = ["with", "player", "open", "json"];
  else if (observed)
    allowed = [
      "offers",
      "offer",
      "record",
      "reason",
      "decision",
      "cut",
      "json",
    ];
  else
    allowed = [
      "give",
      "get",
      "with",
      "cut",
      "hypothetical",
      "decision",
      "reason",
      "json",
    ];
  if (Object.keys(flags).some((key) => !allowed.includes(key)))
    throw new CliError("Incompatible options for this command. See usage.");
  // parseArgs keeps only the last value, and a saved round cannot be edited.
  if (command === "talk")
    refuseRepeats(
      tokens.flatMap((token) => (token.kind === "option" ? [token.name] : [])),
    );
  const talking = command === "talk" ? talkOptions(flags) : undefined;
  const listing = command === "talks" ? talksOptions(flags) : undefined;
  if (flags.offer !== undefined && !/^\d{1,24}$/.test(flags.offer))
    throw new CliError("--offer must be a numeric offer ID.");
  if (flags.offers && flags.offer)
    throw new CliError("Use either --offers or --offer <id>.");
  if (flags.offers && flags.cut && !flags.record)
    throw new CliError("For a specific offer's cut use --offer <id>.");
  if (flags.offer && flags.record && flags.offer !== flags.record)
    throw new CliError("The selected offer must match the decision's offer.");
  // `id` names the observed offer. A hand-entered trade has none.
  let recording:
    | { id: string | undefined; decision: ManagerDecision; reason: string }
    | undefined;
  if (
    !talking &&
    (flags.record !== undefined ||
      flags.reason !== undefined ||
      flags.decision !== undefined)
  ) {
    const { record, decision, reason } = flags;
    if (
      (observed && !/^\d{1,24}$/.test(record ?? "")) ||
      (decision !== "accept" && decision !== "pass" && decision !== "hold") ||
      !reason?.trim()
    )
      throw new CliError(
        observed
          ? "A decision needs --offers --record <offer ID> --decision accept|pass|hold --reason <text>."
          : "A decision needs both --decision accept|pass|hold and --reason <text>.",
      );
    if (flags.hypothetical)
      throw new CliError(
        "A decision cannot be recorded for a --hypothetical sketch.",
      );
    recording = { id: record, decision, reason };
  }
  const days = Number(flags.days ?? 30);
  if (command === "review" && (!Number.isSafeInteger(days) || days <= 0))
    throw new CliError("Review days must be a positive whole number.");
  const { until } = flags;
  if (until !== undefined && flags.days !== undefined)
    throw new CliError("Use either --days or --until.");
  if (until !== undefined && !z.iso.date().safeParse(until).success)
    throw new CliError("--until must be a calendar date, YYYY-MM-DD.");
  const horizon = until === undefined ? days : { until };
  if (
    flags.roster !== undefined &&
    (!Number.isSafeInteger(Number(flags.roster)) || Number(flags.roster) <= 0)
  )
    throw new CliError("The review roster must be a positive integer.");
  const round = Number(flags.round ?? 1);
  if (!Number.isSafeInteger(round) || round < 1 || round > 6)
    throw new CliError("Round must be a whole number from 1 to 6.");
  return {
    command,
    flags,
    recording,
    horizon,
    round,
    talking,
    listing,
  } as const;
}
export type ParsedCommand = Extract<
  ReturnType<typeof parseCommand>,
  { flags: object }
>;
