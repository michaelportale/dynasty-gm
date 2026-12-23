/**
 * SYNTHETIC data for tests: invented players, IDs, values, and a fake fetch.
 * Nothing here comes from a real league or from the value source.
 */
import type { Fetch } from "../net.ts";
import {
  parseKickers,
  parsePlayerIds,
  ValueTable,
  type ValueFormat,
} from "../values/dynastyprocess.ts";

export const SHA_OLD = "a".repeat(40);
export const SHA_NEW = "b".repeat(40);

/** fantasypros_id to sleeper_id; "Hotel Nobody" has no Sleeper ID. */
export const IDS_CSV = [
  "mfl_id,fantasypros_id,sleeper_id,name",
  "1,9001,101,Alpha Runner",
  "2,9002,102,Bravo Catcher",
  "3,9003,103,Charlie Veteran",
  "4,9004,104,Delta Thrower",
  "5,9005,105,Echo Tight",
  "6,9006,106,Foxtrot Catcher",
  "7,9007,107,Golf Runner Jr.",
  "8,9999,NA,Hotel Nobody",
  "9,NA,108,India Unranked",
  "",
].join("\n");

type PlayerRow = readonly [
  name: string,
  position: string,
  age: number | "NA",
  value: number,
  fpId: string,
];

export function playersCsv(date: string, rows: readonly PlayerRow[]): string {
  return [
    '"player","pos","team","age","draft_year","ecr_1qb","ecr_2qb","ecr_pos","value_1qb","value_2qb","scrape_date","fp_id"',
    ...rows.map(
      ([name, position, age, value, fpId]) =>
        `"${name}","${position}","AAA",${String(age)},2024,1,1,1,${String(value)},${String(value + 1)},"${date}","${fpId}"`,
    ),
    "",
  ].join("\n");
}

export function picksCsv(
  date: string,
  rows: readonly (readonly [name: string, ecr: number])[],
): string {
  return [
    '"player","pos","ecr_1qb","ecr_2qb","ecr_high_1qb","ecr_high_2qb","ecr_low_1qb","ecr_low_2qb","scrape_date","pick"',
    ...rows.map(
      ([name, ecr]) =>
        `"${name}","PICK",${String(ecr)},${String(ecr)},1,1,1,1,"${date}",NA`,
    ),
    "",
  ].join("\n");
}

export const PLAYERS: readonly PlayerRow[] = [
  ["Alpha Runner", "RB", 23.4, 8000, "9001"],
  ["Bravo Catcher", "WR", 25, 6000, "9002"],
  ["Charlie Veteran", "RB", 28.5, 3000, "9003"],
  ["Delta Thrower", "QB", 27, 4000, "9004"],
  ["Echo Tight", "TE", 24, 2500, "9005"],
  ["Foxtrot Catcher", "WR", 30.2, 2000, "9006"],
  ["Golf Runner Jr.", "RB", "NA", 1000, "9007"],
  ["Hotel Nobody", "WR", 22, 500, "9999"],
];

export const PICKS: readonly (readonly [string, number])[] = [
  ["2026 Pick 1.01", 20],
  ["2026 Pick 1.02", 30],
  ["2026 Pick 1.12", 100],
  ["2026 Pick 2.01", 120],
  ["2027 Early 1st", 35],
  ["2027 Mid 1st", 70],
  ["2027 Late 1st", 100],
  ["2027 Mid 2nd", 160],
  ["2028 1st", 80],
  ["2028 2nd", 170],
];

export const PLAYERS_CSV = playersCsv("2026-11-13", PLAYERS);
export const PICKS_CSV = picksCsv("2026-11-13", PICKS);

export function table(
  options: {
    players?: readonly PlayerRow[];
    date?: string;
    format?: ValueFormat;
  } = {},
): ValueTable {
  const date = options.date ?? "2026-11-13";
  return new ValueTable({
    playersCsv: playersCsv(date, options.players ?? PLAYERS),
    picksCsv: picksCsv(date, PICKS),
    sleeperIdByFpId: parsePlayerIds(IDS_CSV),
    format: options.format ?? "1qb",
  });
}

/** The ID file's position column, with a kicker ("PK") and a punter. */
export const KICKER_IDS_CSV = [
  "mfl_id,fantasypros_id,sleeper_id,name,position",
  "1,9001,101,Alpha Runner,RB",
  "2,9002,102,Bravo Catcher,WR",
  "5,9005,105,Echo Tight,TE",
  "9,NA,108,India Unranked,WR",
  "10,NA,201,Kilo Kicker,PK",
  "11,NA,202,Papa Punter,PN",
  "12,NA,NA,Kicker Without Id,PK",
  "",
].join("\n");

/** A value table that knows the kickers above. Neither K nor DEF has a price. */
export function kickerTable(): ValueTable {
  return new ValueTable({
    playersCsv: PLAYERS_CSV,
    picksCsv: PICKS_CSV,
    sleeperIdByFpId: parsePlayerIds(KICKER_IDS_CSV),
    kickers: parseKickers(KICKER_IDS_CSV),
    format: "1qb",
  });
}

/** Serves `routes` by exact URL (JSON unless a string) and 404s the rest. */
export function fakeFetch(
  routes: Readonly<Record<string, unknown>>,
): Fetch & { readonly calls: string[]; readonly inits: RequestInit[] } {
  const calls: string[] = [];
  const inits: RequestInit[] = [];
  const fetchImpl: Fetch = (url, init) => {
    calls.push(url);
    inits.push(init);
    const body = routes[url];
    return Promise.resolve(
      body === undefined
        ? new Response("private upstream detail", { status: 404 })
        : new Response(typeof body === "string" ? body : JSON.stringify(body)),
    );
  };
  return Object.assign(fetchImpl, { calls, inits });
}
