/**
 * Public, unauthenticated Sleeper reads used by the trade evaluator and the
 * backtest. No session header is ever sent from TypeScript; pending offers
 * still come from the Python reader (scripts/sleeper_local). Every response
 * is validated before use.
 */
import { z } from "zod";

import { getJson, NetworkError, type Fetch } from "../net.ts";

const ROOT = "https://api.sleeper.app/v1";
const RosterId = z.number().int().positive();
const NumericId = z.string().regex(/^\d{1,24}$/);

/**
 * For fields only some commands read, such as playoff recon and weekly points.
 * These schemas are shared, so a value one command cannot use must never fail
 * the read for everyone else: it reads as absent, and that command declines.
 */
const reconOnly = <T extends z.ZodType>(schema: T) =>
  schema.optional().catch(undefined);
/** Stands in for a division value that was present but unreadable: never "no divisions". */
const UNREADABLE_DIVISION = -1;
const reconDivision = z
  .number()
  .int()
  .nonnegative()
  .nullish()
  .catch(UNREADABLE_DIVISION);

const League = z.object({
  league_id: NumericId,
  season: z.string().regex(/^\d{4}$/),
  previous_league_id: z.string().nullish(),
  status: z.string(),
  total_rosters: z.number().int().positive(),
  settings: z
    .object({
      playoff_teams: reconOnly(z.number().int().nonnegative()),
      playoff_week_start: reconOnly(z.number().int().nonnegative()),
      divisions: reconDivision,
      league_average_match: reconOnly(z.number().int()),
      playoff_type: reconOnly(z.number().int()),
      type: z.number().int().optional(),
      draft_rounds: z.number().int().nonnegative().optional(),
      pick_trading: z.number().int().optional(),
      reserve_slots: z.number().int().nonnegative().optional(),
      taxi_slots: z.number().int().nonnegative().optional(),
    })
    .nullish(),
  roster_positions: z.array(z.string()),
});

/**
 * One starter slot, in `roster_positions` order. Sleeper sends "0" for an
 * empty slot; everything past this boundary, `redraft` included, uses null.
 */
const Starter = z
  .string()
  .nullable()
  .transform((id) => (id === "0" ? null : id));

const Roster = z.object({
  roster_id: RosterId,
  settings: reconOnly(
    z.object({
      wins: reconOnly(z.number().int().nonnegative()),
      losses: reconOnly(z.number().int().nonnegative()),
      ties: reconOnly(z.number().int().nonnegative()),
      fpts: reconOnly(z.number().int()),
      fpts_decimal: reconOnly(z.number().int().min(0).max(99)),
      division: reconDivision,
    }),
  ),
  owner_id: z.string().nullish(),
  reserve: z.array(z.string()).nullish(),
  taxi: z.array(z.string()).nullish(),
  players: z.array(z.string()).nullish(),
  // No command reads this yet, so an odd value must not fail the shared read.
  starters: z.array(Starter).nullish().catch(undefined),
});

const NflState = z.object({
  week: z.number().int().nonnegative(),
  leg: z.number().int().nonnegative(),
  season_type: z.string(),
  season: z.string().regex(/^\d{4}$/),
});
const WeeklyScore = z.object({
  matchup_id: RosterId.nullish(),
  roster_id: RosterId,
  points: z.number().nullish(),
  custom_points: z.number().nullish(),
  // One unreadable score must not cost the row's other players theirs.
  players_points: reconOnly(
    z.record(z.string(), z.number().nullable().catch(null)),
  ),
});
export type SleeperWeeklyScore = z.infer<typeof WeeklyScore>;

const LeagueUser = z.object({
  user_id: NumericId,
  display_name: z.string().nullish(),
  metadata: z.object({ team_name: z.string().nullish() }).nullish(),
});
export type LeagueUser = z.infer<typeof LeagueUser>;

const TradedPick = z.object({
  season: z.string().regex(/^\d{4}$/),
  round: z.number().int().positive(),
  roster_id: RosterId,
  owner_id: RosterId,
});
export type SleeperTradedPick = z.infer<typeof TradedPick>;

const TransactionKind = z.object({ type: z.string(), status: z.string() });

const TradeTransaction = z.object({
  transaction_id: NumericId,
  status_updated: z.number().int().positive(),
  roster_ids: z.array(RosterId),
  adds: z.record(z.string(), RosterId).nullish(),
  drops: z.record(z.string(), RosterId).nullish(),
  draft_picks: z
    .array(
      z.object({
        season: z.string().regex(/^\d{4}$/),
        round: z.number().int().positive(),
        roster_id: RosterId,
        owner_id: RosterId,
        previous_owner_id: RosterId,
      }),
    )
    .nullish(),
  waiver_budget: z.array(z.unknown()).nullish(),
});

/** Stands in for a slot source recon could not read. It can only decline on one. */
export const UNREADABLE_MATCH = -1;

/**
 * Where a bracket slot is filled from. Only a reference to the loser of an
 * earlier game is kept: `l` is that game's match number, and marks the slot
 * as outside the title bracket. A source that is present but is not that
 * shape reads as `UNREADABLE_MATCH`, never as proof of a loss and never as a
 * failed read.
 */
const BracketSource = z
  .object({ l: z.number().int().positive().nullish() })
  .nullish()
  .catch({ l: UNREADABLE_MATCH });

/** One playoff game. `p` marks a placement game: its winner finished in place `p`. */
const BracketGame = z.object({
  // Round, match and the two rosters. A slot still waiting on an earlier game
  // is null or a reference such as `{ w: 1 }`; both read as absent.
  r: reconOnly(RosterId),
  m: reconOnly(RosterId),
  t1: reconOnly(RosterId),
  t2: reconOnly(RosterId),
  t1_from: BracketSource,
  t2_from: BracketSource,
  w: RosterId.nullish(),
  l: RosterId.nullish(),
  p: z.number().int().positive().nullish(),
});

const DraftSummary = z.object({ draft_id: NumericId });

const DraftTime = z
  .number()
  .int()
  .positive()
  .max(8640000000000000)
  .nullish()
  .catch(undefined);

const Draft = z.object({
  type: z.string().optional(),
  start_time: DraftTime,
  last_picked: DraftTime,
  settings: z
    .object({
      rounds: z.number().int().positive().optional(),
      teams: z.number().int().positive().optional(),
      player_type: z.number().int().optional(),
    })
    .nullish(),
  season: z.string().regex(/^\d{4}$/),
  status: z.string(),
  slot_to_roster_id: z.record(z.string(), RosterId.nullable()).nullish(),
});

const DraftPick = z.object({
  picked_at: DraftTime,
  pick_no: z.number().int().positive().optional(),
  round: z.number().int().positive(),
  draft_slot: z.number().int().positive(),
  player_id: z.string().nullish(),
});

export type SleeperLeague = z.infer<typeof League>;
export type SleeperRoster = z.infer<typeof Roster>;
export type SleeperTrade = z.infer<typeof TradeTransaction>;
export type SleeperDraft = z.infer<typeof Draft>;
export type SleeperBracketGame = z.infer<typeof BracketGame>;
export type SleeperDraftPick = z.infer<typeof DraftPick>;

export function hasCompleteRosters(
  league: SleeperLeague,
  rosters: readonly SleeperRoster[],
): boolean {
  return (
    rosters.length === league.total_rosters &&
    new Set(rosters.map((r) => r.roster_id)).size === rosters.length
  );
}

export class SleeperPublic {
  readonly #fetch: Fetch;

  constructor(fetchImpl: Fetch = fetch) {
    this.#fetch = fetchImpl;
  }

  league(leagueId: string): Promise<SleeperLeague> {
    return getJson(`${ROOT}/league/${leagueId}`, League, this.#fetch);
  }

  rosters(leagueId: string): Promise<SleeperRoster[]> {
    return getJson(
      `${ROOT}/league/${leagueId}/rosters`,
      z.array(Roster),
      this.#fetch,
    );
  }

  regularWeekState(): Promise<z.infer<typeof NflState>> {
    return getJson(`${ROOT}/state/nfl`, NflState, this.#fetch);
  }

  weekScores(leagueId: string, week: number): Promise<SleeperWeeklyScore[]> {
    return getJson(
      `${ROOT}/league/${leagueId}/matchups/${String(week)}`,
      z.array(WeeklyScore),
      this.#fetch,
    );
  }

  users(leagueId: string): Promise<LeagueUser[]> {
    return getJson(
      `${ROOT}/league/${leagueId}/users`,
      z.array(LeagueUser),
      this.#fetch,
    );
  }

  tradedPicks(leagueId: string): Promise<SleeperTradedPick[]> {
    return getJson(
      `${ROOT}/league/${leagueId}/traded_picks`,
      z.array(TradedPick),
      this.#fetch,
    );
  }

  /** Completed trades from one week's transactions; everything else is ignored. */
  async completedTrades(
    leagueId: string,
    week: number,
  ): Promise<SleeperTrade[]> {
    const rows = await getJson(
      `${ROOT}/league/${leagueId}/transactions/${String(week)}`,
      z.array(z.unknown()),
      this.#fetch,
    );
    return rows.flatMap((row) => {
      const kind = TransactionKind.safeParse(row);
      if (!kind.success) throw invalid();
      if (kind.data.type !== "trade" || kind.data.status !== "complete") {
        return [];
      }
      const trade = TradeTransaction.safeParse(row);
      if (!trade.success) throw invalid();
      return [trade.data];
    });
  }

  winnersBracket(leagueId: string): Promise<SleeperBracketGame[]> {
    return getJson(
      `${ROOT}/league/${leagueId}/winners_bracket`,
      z.array(BracketGame),
      this.#fetch,
    );
  }

  async draftIds(leagueId: string): Promise<string[]> {
    const drafts = await getJson(
      `${ROOT}/league/${leagueId}/drafts`,
      z.array(DraftSummary),
      this.#fetch,
    );
    return drafts.map((draft) => draft.draft_id);
  }

  draft(draftId: string): Promise<SleeperDraft> {
    return getJson(`${ROOT}/draft/${draftId}`, Draft, this.#fetch);
  }

  draftPicks(draftId: string): Promise<SleeperDraftPick[]> {
    return getJson(
      `${ROOT}/draft/${draftId}/picks`,
      z.array(DraftPick),
      this.#fetch,
    );
  }
}

function invalid(): NetworkError {
  return new NetworkError("api.sleeper.app returned unexpected data.");
}
