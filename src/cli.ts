import { join } from "node:path";
import { getLiveWeek, renderRecon } from "./commands/recon.ts";
import { backtest } from "./commands/backtest.ts";
import { prices } from "./commands/prices.ts";
import { parseCommand, USAGE } from "./commands/options.ts";
import { CliError, journalError, parseAssets } from "./commands/input.ts";
export { CliError, parseAssets } from "./commands/input.ts";
import { proposalEvaluator } from "./commands/evaluate-proposal.ts";
import { observedOffers } from "./commands/observed-offers.ts";
import { recordedLine, tryRecord } from "./commands/record-decision.ts";
import {
  buildAnswer,
  type AnswerEnvelope,
  type AnswerFacts,
  type Recorded,
  type TradeAnswer,
  type WeeklyPoints,
} from "./analysis/trade-answer.ts";
import { loadSeasonPoints } from "./analysis/weekly-points.ts";
import { loadLeaguePrices } from "./analysis/league-price.ts";
import {
  resolveOwnership,
  loadProposalInventory,
  type ProposalInventory,
} from "./analysis/validity.ts";
import { reviewDecisions, renderDecisionReview } from "./analysis/journal.ts";
import { loadTrackRecord, trackRecordScope } from "./analysis/track-record.ts";
import { OfferReadError } from "./offer-review.ts";
import {
  ConfigError,
  configDirectory,
  configPath,
  requireLeagueConfig,
} from "./config.ts";
import { isEntry } from "./entry.ts";
import type { Asset, Trade } from "./domain/types.ts";
import { NetworkError, type Fetch } from "./net.ts";
import { TradeDataError } from "./sleeper/history.ts";
import {
  hasCompleteRosters,
  SleeperPublic,
  type SleeperLeague,
} from "./sleeper/public.ts";
import { ValueDataError } from "./values/csv.ts";
import { ATTRIBUTION, formatForLineup } from "./values/dynastyprocess.ts";
import { ValueSource } from "./values/source.ts";
export interface CliDeps {
  readonly fetch?: Fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  readonly out?: (line: string) => void;
}

function accountRoster(
  rosters: readonly {
    roster_id: number;
    owner_id?: string | null | undefined;
  }[],
  userId: string,
) {
  const mine = rosters.filter((r) => r.owner_id === userId);
  if (mine.length !== 1 || !mine[0])
    throw new CliError(
      "Your account must own exactly one roster in this league.",
    );
  return mine[0].roster_id;
}
/** The calendar date where this runs, YYYY-MM-DD. */
function localDate(time: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(time.getFullYear())}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
}
async function weeklyPoints(
  api: SleeperPublic,
  league: SleeperLeague,
): Promise<WeeklyPoints> {
  try {
    return { points: await loadSeasonPoints(api, league) };
  } catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    return {
      points: undefined,
      issue: "Weekly matchups could not be read. Retry later.",
    };
  }
}

export async function main(
  argv: readonly string[],
  deps: CliDeps = {},
): Promise<number> {
  const out =
    deps.out ??
    ((line: string) => {
      console.log(line);
    });
  // Read before parsing, so that an argument error is JSON too.
  const json = argv.some((a) => a === "--json" || a.startsWith("--json="));
  try {
    const parsed = parseCommand(argv, out);
    if (parsed.exit !== undefined) return parsed.exit;
    const { command, flags, recording, horizon, round } = parsed;
    const now = deps.now ?? (() => new Date());
    const path = configPath(deps.env);
    const config = requireLeagueConfig(path);
    const api = new SleeperPublic(deps.fetch);
    if (command === "recon") {
      const [league, rosters, bracket, users] = await Promise.all([
        api.league(config.leagueId),
        api.rosters(config.leagueId),
        api.winnersBracket(config.leagueId),
        api.users(config.leagueId).catch((e: unknown) => {
          if (!(e instanceof NetworkError)) throw e;
          return [];
        }),
      ]);
      const labels = new Map<number, string>();
      for (const roster of rosters) {
        const owners = users.filter((user) => user.user_id === roster.owner_id);
        const owner = owners.length === 1 ? owners[0] : undefined;
        const teamName = owner?.metadata?.team_name?.trim();
        const label =
          teamName === "" || teamName === undefined
            ? owner?.display_name?.trim()
            : teamName;
        // Cut by grapheme, so a long name never ends on half an emoji or flag.
        const safeLabel = Array.from(
          new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
            label?.replace(/\p{C}/gu, "") ?? "",
          ),
          ({ segment }) => segment,
        )
          .slice(0, 80)
          .join("")
          .trim();
        if (safeLabel) labels.set(roster.roster_id, safeLabel);
      }
      const liveWeek = getLiveWeek(league, rosters, bracket, round);
      let weekly;
      if (liveWeek !== undefined) {
        try {
          const state = await api.regularWeekState();
          if (
            state.season === league.season &&
            state.season_type === "regular" &&
            state.week === liveWeek &&
            state.leg === liveWeek
          ) {
            weekly = await api.weekScores(config.leagueId, liveWeek);
          }
        } catch (e) {
          if (!(e instanceof NetworkError)) throw e;
        }
      }
      renderRecon(
        league,
        rosters,
        bracket,
        accountRoster(rosters, config.userId),
        round,
        labels,
        weekly,
      ).forEach(out);
      out(`Retrieved ${now().toISOString()}`);
      return 0;
    }
    const directory = configDirectory(path);
    const source = new ValueSource({
      cacheDir: join(directory, "values"),
      now,
      ...(deps.fetch && { fetch: deps.fetch }),
    });
    const nowTime = now().toISOString();
    const journalOptions = {
      now: new Date(nowTime),
      ...(deps.env?.DYNASTY_GM_JOURNAL_DIR && {
        directory: deps.env.DYNASTY_GM_JOURNAL_DIR,
      }),
    };
    if (command === "review") {
      const rosterId =
        flags.roster === undefined
          ? accountRoster(await api.rosters(config.leagueId), config.userId)
          : Number(flags.roster);
      try {
        const rows = await reviewDecisions(
          { leagueId: config.leagueId, userId: config.userId, rosterId },
          horizon,
          source,
          journalOptions,
        );
        out(
          `Decision review at ${typeof horizon === "number" ? `${String(horizon)} days` : `the end of ${horizon.until} UTC`} · ${String(rows.length)} recorded decision(s)`,
        );
        renderDecisionReview(rows).forEach(out);
      } catch (e) {
        throw journalError(e);
      }
      return 0;
    }
    const league = await api.league(config.leagueId);
    const valueFormat = formatForLineup(league.roster_positions);
    const latest = await source.asOf(nowTime);
    if (latest === undefined) {
      throw new CliError("The value source has no published snapshots.");
    }
    const values = await source.table(latest, valueFormat);

    if (command === "backtest") {
      await backtest(
        api,
        config.leagueId,
        source,
        valueFormat,
        values,
        nowTime,
        flags["pick-history"] ?? false,
        join(directory, "track-record.json"),
        out,
      );
      return 0;
    }

    if (command === "prices") {
      await prices(
        api,
        config.leagueId,
        source,
        valueFormat,
        nowTime,
        join(directory, "league-prices.json"),
        out,
      );
      return 0;
    }

    const rosters = await api.rosters(config.leagueId);
    const myRosterId = accountRoster(rosters, config.userId);
    const context = {
      values,
      rosterId: myRosterId,
      evaluationTime: nowTime,
      league: {
        rosterPositions: league.roster_positions,
        rosters: new Map(
          rosters.map((roster) => [roster.roster_id, roster.players ?? []]),
        ),
      },
    };
    const playersOnly: ProposalInventory = hasCompleteRosters(league, rosters)
      ? { rosters, season: Number(league.season) }
      : { season: Number(league.season) };
    let inventoryPromise: Promise<ProposalInventory> | undefined;
    const inventoryFor = (assets: readonly Asset[]) => {
      if (!assets.some((a) => a.kind === "draft_pick"))
        return Promise.resolve(playersOnly);
      return (inventoryPromise ??= loadProposalInventory(api, league, rosters));
    };
    // Read once: the record `npm run backtest` last saved for this league.
    const trackRecord = loadTrackRecord(
      join(directory, "track-record.json"),
      { scope: trackRecordScope(config.leagueId), format: valueFormat },
      now(),
    );
    const applyProposal = proposalEvaluator(
      rosters,
      league,
      values,
      myRosterId,
      trackRecord,
    );
    // Read once, and only for JSON: the text report shows neither.
    const facts: AnswerFacts | undefined = json
      ? {
          ...(await weeklyPoints(api, league)),
          prices: loadLeaguePrices(
            join(directory, "league-prices.json"),
            { scope: trackRecordScope(config.leagueId), format: valueFormat },
            now(),
          ),
        }
      : undefined;
    const answers: TradeAnswer[] = [];
    // In JSON mode the document is the only thing printed.
    const text = json ? () => undefined : out;
    const print = (
      rest: Pick<
        AnswerEnvelope,
        "snapshot" | "problems" | "notes" | "recorded"
      >,
    ) => {
      const envelope: AnswerEnvelope = {
        version: 1,
        evaluatedAt: nowTime,
        answers,
        ...rest,
      };
      out(JSON.stringify(envelope));
    };
    if (flags.offers || flags.offer) {
      const observed = await observedOffers({
        snapshotPath: join(directory, "sleeper", "latest.json"),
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
        out: text,
        ...(facts && {
          answering: {
            ...facts,
            collect: (answer: TradeAnswer) => answers.push(answer),
          },
        }),
      });
      if (json) print(observed);
      return observed.recorded?.status === "failed" ? 1 : 0;
    }
    if (flags.give === undefined || flags.get === undefined) {
      const problem = "Give both --give and --get, or use --offers.";
      throw new CliError(json ? problem : `${problem}\n\n${USAGE}`);
    }
    const gives = parseAssets(flags.give, values, myRosterId);
    // Zero is a temporary marker for an unspecified original roster until a counterparty is resolved.
    const preliminary = parseAssets(flags.get, values, 0);
    if (!gives.length || !preliminary.length)
      throw new CliError("Give and get must both contain at least one asset.");
    const inventory = await inventoryFor([...gives, ...preliminary]);
    const possible = new Set<number>();
    for (const a of preliminary) {
      if (a.kind === "draft_pick" && !a.originalRosterId) continue;
      const owner = resolveOwnership(a, inventory);
      if (owner.status === "owned" && owner.owner !== undefined)
        possible.add(owner.owner);
    }
    const inferred = possible.size === 1 ? [...possible][0] : undefined;
    const other = flags.with === undefined ? inferred : Number(flags.with);
    if (other === undefined)
      throw new CliError(
        "Specify --with <roster ID> for an ambiguous counterparty.",
      );
    // Without --with the other team came from what you would get.
    if (flags.with === undefined && other === myRosterId)
      throw new CliError(
        "You already own what you would get. Check the sides, or name the other team with --with.",
      );
    if (other === myRosterId || !rosters.some((r) => r.roster_id === other))
      throw new CliError("--with must be another roster ID in this league.");
    const gets = parseAssets(flags.get, values, other);
    const trade: Trade = {
      id: "hand-entered",
      leagueId: config.leagueId,
      completedAt: nowTime,
      sides: [
        {
          rosterId: myRosterId,
          sends: gives.map((asset) => ({ asset, toRosterId: other })),
        },
        {
          rosterId: other,
          sends: gets.map((asset) => ({ asset, toRosterId: myRosterId })),
        },
      ],
    };
    const holds = flags.hypothetical ? ["Explicit hypothetical estimate."] : [];
    const report = applyProposal(trade, inventory, context, holds, flags.cut);
    ["Proposed trade", ...report.lines].forEach(text);
    let answer: TradeAnswer | undefined;
    if (facts) {
      answer = buildAnswer({
        trade,
        inventory,
        context,
        report,
        ...facts,
        league,
        roster: rosters.find((r) => r.roster_id === myRosterId),
        offer: null,
        holds,
        sketch: flags.hypothetical ?? false,
        ruleNotes: config.ruleNotes ?? [],
      });
      answers.push(answer);
    }
    let recorded: Recorded | null = null;
    if (recording) {
      recorded = report.actionable
        ? tryRecord({
            config,
            rosterId: myRosterId,
            // Dated, so that a later second look is its own record. The date
            // is local: a UTC day can turn over in the manager's evening.
            trade: { ...trade, id: `manual-${localDate(new Date(nowTime))}` },
            observedAt: null,
            decidedAt: nowTime,
            decision: recording.decision,
            reason: recording.reason,
            report,
            values,
            latest,
            valueFormat,
            league,
            rosters,
            inventory,
            offerFacts: { source: "hand-entered" },
            answer,
            journalOptions,
          })
        : {
            status: "failed",
            reason: `Did not record: ownership is not verified. ${report.validity.reasons.join(" ")}`,
          };
      text(recordedLine(recorded));
    }
    text(ATTRIBUTION);
    if (json)
      print({
        snapshot: null,
        problems: [],
        notes: [ATTRIBUTION],
        recorded,
      });
    return recorded?.status === "failed" ||
      (report.validity.status === "impossible" && !flags.hypothetical)
      ? 1
      : 0;
  } catch (error) {
    if (
      error instanceof CliError ||
      error instanceof OfferReadError ||
      error instanceof ConfigError ||
      error instanceof NetworkError ||
      error instanceof ValueDataError ||
      error instanceof TradeDataError ||
      (error instanceof TypeError &&
        "code" in error &&
        typeof error.code === "string" &&
        error.code.startsWith("ERR_PARSE_ARGS"))
    ) {
      out(
        json
          ? JSON.stringify({ version: 1, error: error.message })
          : error.message,
      );
      return 1;
    }
    throw error;
  }
}

if (isEntry(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
