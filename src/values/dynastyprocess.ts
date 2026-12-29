/**
 * Player and pick values from DynastyProcess open data
 * (https://github.com/dynastyprocess/data, GPL-3.0), which are built from
 * FantasyPros dynasty expert consensus rankings (ECR). Pure parsing and
 * lookup; fetching and caching live in source.ts.
 */
import { parseCsv, ValueDataError } from "./csv.ts";

export const ATTRIBUTION =
  "Values: DynastyProcess open data (github.com/dynastyprocess/data, GPL-3.0), built from FantasyPros expert consensus rankings.";

/** "1qb" for single-quarterback leagues, "2qb" for superflex and 2QB. */
export type ValueFormat = "1qb" | "2qb";

/** The format a league's lineup slots call for, from Sleeper `roster_positions`. */
export function formatForLineup(slots: readonly string[]): ValueFormat {
  const quarterbacks = slots.filter(
    (slot) => slot === "QB" || slot === "SUPER_FLEX",
  ).length;
  return quarterbacks > 1 ? "2qb" : "1qb";
}

export interface PlayerValue {
  readonly name: string;
  readonly position: string;
  /** Age in years on the scrape date, when the source lists one. */
  readonly age: number | undefined;
  readonly value: number;
}

export interface PickValue {
  readonly label: string;
  readonly value: number;
  /** Set when the pick could not be valued exactly as described. */
  readonly assumption?: string;
}

/**
 * DynastyProcess's own curve from rank to trade value. Player rows carry the
 * result; pick rows only carry the rank, so picks are converted here.
 */
export function valueFromEcr(ecr: number): number {
  return Math.round(10500 * Math.exp(-0.0235 * ecr));
}

/** fantasypros_id to sleeper_id, from db_playerids.csv. */
export function parsePlayerIds(csv: string): Map<string, string> {
  const ids = new Map<string, string>();
  for (const row of parseCsv(csv)) {
    const fp = column(row, "fantasypros_id");
    const sleeper = column(row, "sleeper_id");
    if (isPresent(fp) && isPresent(sleeper)) ids.set(fp, sleeper);
  }
  return ids;
}

/** Sleeper ID to name for every kicker in db_playerids.csv, which labels them "PK". */
export function parseKickers(csv: string): Map<string, string> {
  const kickers = new Map<string, string>();
  for (const row of parseCsv(csv)) {
    const sleeper = column(row, "sleeper_id");
    if (row.position === "PK" && isPresent(sleeper))
      kickers.set(sleeper, column(row, "name"));
  }
  return kickers;
}

/** Sleeper identifies a team defense by its team's abbreviation; players are numbers. */
const TEAM_ID = /^[A-Z]{2,3}$/;

const ORDINALS = ["1st", "2nd", "3rd", "4th", "5th"] as const;
const SLOT_PICK = /^(\d{4}) Pick (\d)\.(\d{2})$/;
const TIER_PICK = /^(\d{4}) (Early|Mid|Late) (\d)(?:st|nd|rd|th)$/;

/** Which third of a round a pick falls in. */
export type PickTier = "early" | "mid" | "late";
const TIERS: readonly PickTier[] = ["early", "mid", "late"];
/** Exclusive zero-based boundary, equivalently the last one-based slot. */
function tierBoundary(leagueSize: number, thirds: number): number {
  return Math.round((leagueSize * thirds) / 3);
}

export function pickTierForSlot(
  slot: number,
  leagueSize: number,
): PickTier | undefined {
  if (
    !Number.isSafeInteger(slot) ||
    !Number.isSafeInteger(leagueSize) ||
    slot < 1 ||
    slot > leagueSize
  )
    return undefined;
  return TIERS.find((_, index) => slot <= tierBoundary(leagueSize, index + 1));
}
const TIER_NAME = { early: "Early", mid: "Mid", late: "Late" } as const;
const YEAR_PICK = /^(\d{4}) (\d)(?:st|nd|rd|th)$/;

export class ValueTable {
  /** Player quote scrape date, YYYY-MM-DD. */
  readonly asOf: string;
  /** Pick quote scrape date, when the source lists any picks. */
  readonly picksAsOf: string | undefined;
  readonly format: ValueFormat;
  readonly #players = new Map<string, PlayerValue>();
  readonly #names = new Map<string, string[]>();
  /** The same, keeping a suffix such as Jr. or III. */
  readonly #fullNames = new Map<string, string[]>();
  readonly #kickers: ReadonlyMap<string, string>;
  /** `${season}-${round}` to slot values in draft order, tier values, or one value. */
  readonly #overall = new Map<string, PickValue>();
  readonly #slots = new Map<string, number[]>();
  readonly #tiers = new Map<string, Map<PickTier, number>>();
  readonly #years = new Map<string, number>();
  #lastSeason = 0;

  constructor(input: {
    playersCsv: string;
    picksCsv: string;
    sleeperIdByFpId: ReadonlyMap<string, string>;
    /** From `parseKickers`. Without it, kickers are unlisted players. */
    kickers?: ReadonlyMap<string, string>;
    format: ValueFormat;
  }) {
    this.format = input.format;
    this.#kickers = input.kickers ?? new Map();
    let asOf: string | undefined;
    for (const row of parseCsv(input.playersCsv)) {
      asOf = snapshotDate(row, asOf, "player");
      const sleeperId = input.sleeperIdByFpId.get(column(row, "fp_id"));
      if (sleeperId === undefined) continue;
      const age = Number(column(row, "age"));
      const player: PlayerValue = {
        name: column(row, "player"),
        position: column(row, "pos"),
        age: Number.isFinite(age) && age > 0 ? age : undefined,
        value: number(column(row, `value_${input.format}`)),
      };
      this.#players.set(sleeperId, player);
      for (const [names, key] of [
        [this.#names, normalizeName(player.name)],
        [this.#fullNames, plainName(player.name)],
      ] as const)
        names.set(key, [...(names.get(key) ?? []), sleeperId]);
    }
    if (this.#players.size === 0 || asOf === undefined) {
      throw new ValueDataError("The player values file has no usable rows.");
    }
    this.asOf = asOf;

    let picksAsOf: string | undefined;
    for (const row of parseCsv(input.picksCsv)) {
      picksAsOf = snapshotDate(row, picksAsOf, "pick");
      const name = column(row, "player");
      const value = valueFromEcr(number(column(row, `ecr_${input.format}`)));
      const slot = SLOT_PICK.exec(name);
      const tier = TIER_PICK.exec(name);
      const year = YEAR_PICK.exec(name);
      if (slot) {
        const key = `${slot[1] ?? ""}-${slot[2] ?? ""}`;
        const slots = this.#slots.get(key) ?? [];
        slots[Number(slot[3]) - 1] = value;
        this.#slots.set(key, slots);
        // The CSV grid can have a different number of teams from the league.
        // Only round one's slot establishes an absolute position on its own.
        const overall = Number(row.pick);
        const position =
          Number.isSafeInteger(overall) && overall > 0
            ? overall
            : slot[2] === "1" && (!row.pick || row.pick === "NA")
              ? Number(slot[3])
              : undefined;
        if (position !== undefined) {
          this.#overall.set(`${slot[1] ?? ""}-${String(position)}`, {
            value,
            label: `${name} (overall ${String(position)})`,
          });
        }
      } else if (tier) {
        const key = `${tier[1] ?? ""}-${tier[3] ?? ""}`;
        const tiers = this.#tiers.get(key) ?? new Map<PickTier, number>();
        const which = TIERS.find((t) => TIER_NAME[t] === tier[2]);
        if (which) this.#tiers.set(key, tiers.set(which, value));
      } else if (year) {
        this.#years.set(`${year[1] ?? ""}-${year[2] ?? ""}`, value);
        this.#lastSeason = Math.max(this.#lastSeason, Number(year[1]));
      }
    }
    this.picksAsOf = picksAsOf;
  }

  player(sleeperId: string): PlayerValue | undefined {
    return this.#players.get(sleeperId);
  }

  /**
   * Name and position of a kicker or team defense. The source prices neither,
   * so this is for roster coverage and labels only. They are left unpriced on
   * purpose: their dynasty value is probably small, but no price here says
   * so, and a made-up zero would move the verdict.
   */
  unpriced(
    sleeperId: string,
  ): Pick<PlayerValue, "name" | "position"> | undefined {
    if (this.#players.has(sleeperId)) return undefined;
    const kicker = this.#kickers.get(sleeperId);
    if (kicker !== undefined) return { name: kicker, position: "K" };
    return TEAM_ID.test(sleeperId)
      ? { name: `${sleeperId} defense`, position: "DEF" }
      : undefined;
  }

  /**
   * Sleeper IDs of valued players with this name, ignoring case and
   * punctuation. A suffix such as Jr. is ignored too, unless a listed name
   * matches with it: "X" and "X Jr." are then two players, not one name.
   */
  findByName(name: string): readonly string[] {
    return (
      this.#fullNames.get(plainName(name)) ??
      this.#names.get(normalizeName(name)) ??
      []
    );
  }

  /** A quote explicitly listed for this class and round, with no tier. */
  pickClass(season: number, round: number): PickValue | undefined {
    const value = this.#years.get(`${String(season)}-${String(round)}`);
    const ordinal = ORDINALS[round - 1];
    if (value === undefined || ordinal === undefined) return undefined;
    return { label: `${String(season)} ${ordinal}`, value };
  }

  /**
   * The one price of a pick in a known third of its round. The verdict uses
   * it for a pick whose slot is settled (see `settledPick`) and the price
   * scenarios use it for each third, so the two never disagree.
   *
   * A class listed slot by slot is priced at the league's own slots in that
   * third, as their mean, when the source quotes every one of them. When the
   * league has as many teams as the source's grid, slot n of the league is
   * slot n of the grid; otherwise each slot is looked up by its overall pick
   * number. `leagueSize` defaults to the size of the grid. When a slot is not
   * quoted, the price is the quoted slots in that third of the source's own
   * grid, and says so. Otherwise the source's own early, mid or late row.
   */
  pickScenario(
    season: number,
    round: number,
    tier: PickTier,
    leagueSize?: number,
  ): PickValue | undefined {
    const key = `${String(season)}-${String(round)}`;
    const ordinal = ORDINALS[round - 1];
    if (ordinal === undefined) return undefined;
    const label = `${String(season)} ${TIER_NAME[tier]} ${ordinal}`;
    const index = TIERS.indexOf(tier);
    const mean = (values: readonly number[]) =>
      Math.round(values.reduce((a, b) => a + b, 0) / values.length);
    /** The quoted values of this third's slots in a round of `size`. */
    const quotes = (size: number, slot: (n: number) => number | undefined) => {
      const found: number[] = [];
      for (
        let n = tierBoundary(size, index) + 1;
        n <= tierBoundary(size, index + 1);
        n++
      ) {
        const value = slot(n);
        if (value !== undefined && value > 0) found.push(value);
      }
      return found;
    };

    const grid = this.#slots.get(key);
    if (grid) {
      const size = leagueSize ?? grid.length;
      const own =
        Number.isSafeInteger(size) && size > 0
          ? {
              wanted: tierBoundary(size, index + 1) - tierBoundary(size, index),
              found: quotes(size, (n) =>
                size === grid.length
                  ? grid[n - 1]
                  : this.pickSlot(season, round, n, size)?.value,
              ),
            }
          : undefined;
      if (own && own.wanted > 0 && own.found.length === own.wanted) {
        return { label, value: mean(own.found) };
      }
      const fallback = quotes(grid.length, (n) => grid[n - 1]);
      if (fallback.length > 0) {
        return {
          label,
          value: mean(fallback),
          assumption: `${label}: not every slot of the league's ${tier} third is quoted; priced at the quoted slots in that third of the source's ${String(grid.length)}-slot grid.`,
        };
      }
    }
    const listed = this.#tiers.get(key)?.get(tier);
    return listed === undefined ? undefined : { label, value: listed };
  }

  /**
   * Value of a pick whose third of the round is settled: its `pickScenario`
   * price, or, when the source has none for that third, the price of a pick
   * of unknown slot, saying that the third had no quote.
   */
  settledPick(
    season: number,
    round: number,
    tier: PickTier,
    leagueSize?: number,
  ): PickValue | undefined {
    const scenario = this.pickScenario(season, round, tier, leagueSize);
    if (scenario !== undefined) return scenario;
    const pick = this.pick(season, round, leagueSize);
    if (pick?.assumption === undefined) return pick;
    const name = `${String(season)} ${ORDINALS[round - 1] ?? ""}`;
    return {
      ...pick,
      assumption: `${name}: no ${tier} quote, ${pick.assumption.slice(pick.assumption.indexOf("valued"))}`,
    };
  }

  /**
   * Value of a draft pick whose slot is not settled. A class listed slot by
   * slot is valued at the average of the league's own round, looked up as
   * `pickScenario` does, or of the source's when a slot has no quote, and a
   * class listed early/mid/late as a mid-round pick. Returns undefined for a
   * class the source no longer lists and for rounds it does not value. A pick
   * in a settled third is priced by `settledPick`.
   */
  pick(
    season: number,
    round: number,
    leagueSize?: number,
  ): PickValue | undefined {
    const ordinal = ORDINALS[round - 1];
    if (ordinal === undefined) return undefined;
    const key = `${String(season)}-${String(round)}`;
    const name = `${String(season)} ${ordinal}`;

    const grid = this.#slots.get(key);
    const slots = grid?.filter((value) => value > 0);
    if (grid && slots && slots.length > 0) {
      const resized = leagueSize !== undefined && leagueSize !== grid.length;
      const own = resized
        ? Array.from(
            { length: leagueSize },
            (_, i) =>
              this.pickSlot(season, round, i + 1, leagueSize)?.value ?? 0,
          ).filter((value) => value > 0)
        : [];
      const covered = own.length > 0 && own.length === leagueSize;
      const used = covered ? own : slots;
      const average = covered
        ? `average of the league's own ${String(leagueSize)} slots`
        : resized
          ? `round average of the source's ${String(grid.length)}-slot grid`
          : "round average";
      return {
        label: name,
        value: Math.round(used.reduce((a, b) => a + b, 0) / used.length),
        assumption: `${name}: draft slot unknown, valued at the ${average}.`,
      };
    }
    const tierValue = this.#tiers.get(key)?.get("mid");
    if (tierValue !== undefined) {
      return {
        label: `${String(season)} Mid ${ordinal}`,
        value: tierValue,
        assumption: `${name}: draft slot unknown, valued as a mid-round pick.`,
      };
    }
    const listed = this.#years.get(key);
    if (listed !== undefined) return { label: name, value: listed };

    const furthest = this.#years.get(
      `${String(this.#lastSeason)}-${String(round)}`,
    );
    if (season > this.#lastSeason && furthest !== undefined) {
      return {
        label: name,
        value: furthest,
        assumption: `${name}: beyond the source's horizon, valued as a ${String(this.#lastSeason)} ${ordinal}.`,
      };
    }
    return undefined;
  }

  /** The highest quote for any pick in this round, whatever its class or slot. */
  highestInRound(round: number): number | undefined {
    const inRound = <T>(quotes: ReadonlyMap<string, T>) =>
      [...quotes].flatMap(([key, value]) =>
        key.endsWith(`-${String(round)}`) ? [value] : [],
      );
    const quotes = [
      ...inRound(this.#slots).flat(),
      ...inRound(this.#tiers).flatMap((tiers) => [...tiers.values()]),
      ...inRound(this.#years),
    ].filter((value) => value > 0);
    return quotes.length ? Math.max(...quotes) : undefined;
  }

  pickSlot(
    season: number,
    round: number,
    slot: number,
    leagueSize: number,
  ): PickValue | undefined {
    if (
      !Number.isSafeInteger(leagueSize) ||
      leagueSize < 1 ||
      slot < 1 ||
      slot > leagueSize
    )
      return undefined;
    const overall = (round - 1) * leagueSize + slot;
    return this.#overall.get(`${String(season)}-${String(overall)}`);
  }
}

function snapshotDate(
  row: Record<string, string>,
  expected: string | undefined,
  asset: "player" | "pick",
): string {
  const date = column(row, "scrape_date");
  const time = new Date(date);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(time.getTime()) ||
    time.toISOString().slice(0, 10) !== date
  ) {
    throw new ValueDataError(
      `The ${asset} values file has an invalid scrape date.`,
    );
  }
  if (expected !== undefined && expected !== date) {
    throw new ValueDataError(`The ${asset} values file mixes scrape dates.`);
  }
  return date;
}

function column(row: Record<string, string>, name: string): string {
  const value = row[name];
  if (value === undefined) {
    throw new ValueDataError(
      `The values file is missing its '${name}' column.`,
    );
  }
  return value;
}

function number(text: string): number {
  const value = Number(text);
  if (text === "" || !Number.isFinite(value)) {
    throw new ValueDataError("The values file has a non-numeric value.");
  }
  return value;
}

function isPresent(value: string): boolean {
  return value !== "" && value !== "NA";
}

/** "Marvin Harrison Jr." and "marvin harrison" compare equal. */
function plainName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/ +/g, " ")
    .trim();
}

function normalizeName(name: string): string {
  return plainName(name).replace(/ (jr|sr|ii|iii|iv|v)$/, "");
}
