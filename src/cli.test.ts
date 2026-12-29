import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, describe, it } from "node:test";

import { LONG_HORIZON_DAYS, MIN_TOTAL_VALUE } from "./analysis/backtest.ts";
import { LEAN_MARGIN, STRONG_MARGIN } from "./analysis/evaluator.ts";
import {
  loadTrackRecord,
  saveTrackRecord,
  trackRecordScope,
  type TrackRecordSummary,
} from "./analysis/track-record.ts";
import {
  CATEGORIES,
  loadLeaguePrices,
  saveLeaguePrices,
  type LeaguePrices,
} from "./analysis/league-price.ts";
import { CliError, main, parseAssets } from "./cli.ts";
import type { AnswerEnvelope } from "./analysis/trade-answer.ts";
import { readDecisions, saveDecision } from "./analysis/journal.ts";
import type { TradeScore } from "./analysis/evaluator.ts";
import type { TalkEntry } from "./analysis/talk-log.ts";
import type { ReviewDocument } from "./commands/review.ts";
import type { TalkResult } from "./commands/talk.ts";
import type { TalksDocument } from "./commands/talks.ts";
import { trackRecordTable } from "./commands/backtest.ts";
import {
  fakeFetch,
  IDS_CSV,
  KICKER_IDS_CSV,
  PICKS,
  PICKS_CSV,
  PLAYERS,
  PLAYERS_CSV,
  picksCsv,
  playersCsv,
  SHA_NEW,
  SHA_OLD,
  table,
} from "./testing/fixtures.ts";
import { ATTRIBUTION } from "./values/dynastyprocess.ts";

// A hand-entered decision is filed under the local date, so fix the zone.
process.env.TZ = "UTC";

// SYNTHETIC identity, matching tests/sleeper/league.test.json.
const LEAGUE = "100000000000000001";
const USER = "700000000000000003";
const SLEEPER = `https://api.sleeper.app/v1/league/${LEAGUE}`;
const raw = (sha: string, file: string) =>
  `https://raw.githubusercontent.com/dynastyprocess/data/${sha}/files/${file}.csv`;

function routes(rosterPositions = ["QB", "RB", "WR", "TE", "FLEX", "BN"]) {
  return {
    [SLEEPER]: {
      league_id: LEAGUE,
      season: "2026",
      previous_league_id: null,
      status: "in_season",
      total_rosters: 6,
      settings: {
        type: 2,
        draft_rounds: 4,
        pick_trading: 1,
        reserve_slots: 0,
        taxi_slots: 0,
      },
      roster_positions: rosterPositions,
    },
    [`${SLEEPER}/rosters`]: [
      { roster_id: 1, owner_id: "700000000000000001", players: ["107"] },
      { roster_id: 2, owner_id: "700000000000000002", players: ["101"] },
      { roster_id: 3, owner_id: null, players: ["103"] },
      { roster_id: 4, owner_id: "700000000000000004", players: ["104", "105"] },
      { roster_id: 5, owner_id: "700000000000000005", players: ["106"] },
      { roster_id: 6, owner_id: USER, players: ["102"] },
    ],
    ...Object.fromEntries(
      Array.from({ length: 18 }, (_, index) => [
        `${SLEEPER}/transactions/${String(index + 1)}`,
        [] as unknown[],
      ]),
    ),
    // Roster 6 gave Bravo for Alpha when Alpha was worth less than Bravo.
    [`${SLEEPER}/transactions/3`]: [
      {
        type: "trade",
        status: "complete",
        transaction_id: "9000000000000000001",
        status_updated: Date.UTC(2026, 0, 10),
        roster_ids: [6, 2],
        adds: { "101": 6, "102": 2 },
        drops: { "101": 2, "102": 6 },
        draft_picks: [],
        waiver_budget: [],
      },
    ],
    [`${SLEEPER}/traded_picks`]: [],
    [`${SLEEPER}/drafts`]: [{ draft_id: "456" }],
    ["https://api.sleeper.app/v1/draft/456"]: {
      season: "2026",
      status: "complete",
      settings: { rounds: 4, teams: 6, player_type: 2 },
    },
    "https://api.github.com/repos/dynastyprocess/data/commits?path=files/values-players.csv&per_page=100&page=1":
      [
        {
          sha: SHA_NEW,
          commit: { committer: { date: "2026-11-13T09:47:01Z" } },
        },
        {
          sha: SHA_OLD,
          commit: { committer: { date: "2025-01-03T09:00:00Z" } },
        },
      ],
    [raw(SHA_NEW, "db_playerids")]: IDS_CSV,
    [raw(SHA_NEW, "values-players")]: PLAYERS_CSV,
    [raw(SHA_NEW, "values-picks")]: PICKS_CSV,
    [raw(SHA_OLD, "values-players")]: playersCsv("2025-01-03", [
      ["Alpha Runner", "RB", 21.5, 5000, "9001"],
      ...PLAYERS.slice(1),
    ]),
    [raw(SHA_OLD, "values-picks")]: PICKS_CSV,
  };
}

/** SYNTHETIC points: ten scored weeks of the current season. */
function matchupRoutes() {
  return {
    "https://api.sleeper.app/v1/state/nfl": {
      season: "2026",
      week: 11,
      leg: 11,
      season_type: "regular",
    },
    ...Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        `${SLEEPER}/matchups/${String(i + 1)}`,
        [{ roster_id: 6, players_points: { "101": 18, "102": 12 } }],
      ]),
    ),
  };
}

const root = mkdtempSync(join(tmpdir(), "dynasty-gm-cli-"));
after(() => {
  rmSync(root, { recursive: true, force: true });
});
// Evaluating reads the journal, so a run whose env names none stays in here.
process.env.DYNASTY_GM_JOURNAL_DIR = join(root, "unnamed-journal");
let count = 0;

/** A private directory holding a synthetic league config and its journal. */
function workspace(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = join(root, String(count++));
  mkdirSync(dir);
  const path = join(dir, "league.json");
  writeFileSync(
    path,
    JSON.stringify({ leagueId: LEAGUE, userId: USER, account: "manager_l" }),
  );
  return {
    dir,
    env: {
      DYNASTY_GM_CONFIG: path,
      DYNASTY_GM_JOURNAL_DIR: join(dir, "journal"),
    },
  };
}

/** A saved track record for the synthetic league. SYNTHETIC tallies. */
function saveRecord(dir: string, over: Partial<TrackRecordSummary> = {}): void {
  const empty = { calls: 0, hits: 0 };
  saveTrackRecord(join(dir, "track-record.json"), {
    version: 1,
    // One day before the test clock.
    producedAt: "2026-11-18T12:00:00.000Z",
    scope: trackRecordScope(LEAGUE),
    format: "1qb",
    valuesAsOf: "2026-11-13",
    leanMargin: LEAN_MARGIN,
    strongMargin: STRONG_MARGIN,
    longHorizonDays: LONG_HORIZON_DAYS,
    minTotalValue: MIN_TOTAL_VALUE,
    bands: [
      { band: "close", longHorizon: empty, anyAge: empty },
      {
        band: "lean",
        longHorizon: { calls: 80, hits: 44 },
        anyAge: { calls: 130, hits: 81 },
      },
      {
        band: "strong",
        longHorizon: { calls: 85, hits: 60 },
        anyAge: { calls: 120, hits: 90 },
      },
    ],
    ...over,
  });
}

async function run(
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    fetch?: ReturnType<typeof fakeFetch>;
    now?: string;
  } = {},
): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await main(args, {
    env: options.env ?? workspace().env,
    fetch: options.fetch ?? fakeFetch(routes()),
    now: () => new Date(options.now ?? "2026-11-19T12:00:00Z"),
    out: (line) => lines.push(line),
  });
  return { code, text: lines.join("\n") };
}

describe("parseAssets", () => {
  const values = table();

  it("reads player names and picks, ignoring blanks", () => {
    assert.deepEqual(
      parseAssets(
        " Alpha Runner, 2027 1st ,, 2028 round 2, 2027 2nd pick from roster 4",
        values,
        6,
      ),
      [
        { kind: "player", playerId: "101" },
        { kind: "draft_pick", season: 2027, round: 1, originalRosterId: 6 },
        { kind: "draft_pick", season: 2028, round: 2, originalRosterId: 6 },
        { kind: "draft_pick", season: 2027, round: 2, originalRosterId: 4 },
      ],
    );
    assert.deepEqual(parseAssets("", values, 6), []);
  });

  it("explains a name it cannot find", () => {
    assert.throws(
      () => parseAssets("Nobody Atall", values, 6),
      (error) =>
        error instanceof CliError &&
        error.message.startsWith('No valued player is named "Nobody Atall".'),
    );
  });
});

describe("evaluate", () => {
  it("scores a hand-entered trade from your roster's point of view", async () => {
    const { code, text } = await run([
      "evaluate",
      "--give",
      "Bravo Catcher",
      "--get",
      "alpha runner, 2027 1st",
    ]);
    assert.equal(code, 0);
    assert.match(
      text,
      /Bravo Catcher \(WR, 25\.0\) +6,000 {2}surplus -10% \(not counted\)$/m,
    );
    assert.match(
      text,
      /Alpha Runner \(RB, 23\.4\) +8,000 {2}need \+10% \(not counted\)$/m,
    );
    assert.match(text, /2027 Mid 1st +2,027$/m);
    assert.match(
      text,
      /^Verdict: Strong accept \(\+40% at market value\)\nTrack record: none yet\. Run `npm run backtest` to produce one\.$/m,
    );
    assert.match(
      text,
      /^ {2}You get 2 assets: picks 20% of value, average player age 23\.4, largest asset 80% of the side\.$/m,
    );
    assert.match(text, /Not counted \(unproven\):/);
    assert.match(text, /Need: your RB starters rank 4 of 6/);
    assert.match(
      text,
      /With these counted the margin would be \+50% \(Strong accept\)\.\n/,
    );
    // The values are from 13 November and the clock reads 19 November.
    assert.match(
      text,
      /^Check the news first: these values are 6 days old and carry no injury or news input\.$/m,
    );
    assert.doesNotMatch(text, /confidence|to you/);
    assert.match(
      text,
      /2027 1st: draft slot unknown, valued as a mid-round pick\./,
    );
    assert.ok(text.endsWith(ATTRIBUTION));
  });

  it("shows the saved track record under a verdict", async () => {
    const { dir, env } = workspace();
    const record = (over: Partial<TrackRecordSummary> = {}) => {
      saveRecord(dir, over);
    };
    const args = [
      "evaluate",
      "--give",
      "Bravo Catcher",
      "--get",
      "alpha runner, 2027 1st",
    ];
    record();
    const { text } = await run(args, { env });
    assert.match(
      text,
      /^Verdict: Strong accept \(\+40% at market value\)\nTrack record: completed trades in this league at a 20% or more margin, judged 18 or more months later, matched the later market 71% of the time \(60% to 79%\)\.\n {2}Judged at any age: 75% \(67% to 82%\)\. Recent trades can lift this figure, because prices barely move in a few months\.\n {2}This is agreement with the same price source later, not fantasy points, and it comes from trades both managers accepted, not from offers\.\nThe displayed margin/m,
    );
    assert.doesNotMatch(text, /coin flip|rerun/);

    // A record for another league, or for superflex values, is not this one.
    for (const other of [
      { scope: trackRecordScope("100000000000000002") },
      { format: "2qb" as const },
    ]) {
      record(other);
      assert.match(
        (await run(args, { env })).text,
        /^Track record: none yet\. Run `npm run backtest` to produce one\.$/m,
      );
    }

    // Older than 30 days: still shown, with its date.
    record({ producedAt: "2026-10-01T00:00:00.000Z" });
    assert.match(
      (await run(args, { env })).text,
      /matched the later market 71% of the time[^]*\n {2}Produced 2026-10-01; rerun `npm run backtest` to refresh\.\nThe displayed margin/,
    );
  });

  it("shows the lean record, and no news prompt, under a lean verdict", async () => {
    const { dir, env } = workspace();
    saveRecord(dir);
    // Bravo 6,000 for Delta 4,000 and Echo 2,500.
    const { text } = await run(
      [
        "evaluate",
        "--give",
        "Bravo Catcher",
        "--get",
        "Delta Thrower, Echo Tight",
      ],
      { env },
    );
    assert.match(
      text,
      /^Verdict: Lean accept \(\+8% at market value\)\nTrack record: completed trades in this league at a 7% to 20% margin, judged 18 or more months later, matched the later market 55% of the time \(44% to 65%\)\.\n {2}At 18 months or more this is not distinguishable from a coin flip\. Read the verdict, however strong, as the price gap today, not as a forecast\.\n {2}Judged at any age: 62% \(54% to 70%\)\. Recent trades can lift this figure, because prices barely move in a few months\.\n {2}This is agreement with the same price source later, not fantasy points/m,
    );
    assert.doesNotMatch(text, /Check the news|20% or more margin/);
  });

  it("shows the weaker band when an unsettled pick spans two", async () => {
    const { dir, env } = workspace();
    saveRecord(dir);
    // Charlie 3,000 and Echo 2,500 with a 2027 1st: 6,501 with a late pick
    // (+8%, lean), 7,527 with a mid one (+20%, strong), against Bravo 6,000.
    const all = routes();
    const { text } = await run(
      [
        "evaluate",
        "--give",
        "Bravo Catcher",
        "--get",
        "Charlie Veteran, Echo Tight, 2027 1st",
      ],
      {
        env,
        fetch: fakeFetch({
          ...all,
          [`${SLEEPER}/rosters`]: [
            { roster_id: 1, owner_id: "700000000000000001", players: ["107"] },
            { roster_id: 2, owner_id: "700000000000000002", players: ["101"] },
            {
              roster_id: 3,
              owner_id: "700000000000000006",
              players: ["103", "105"],
            },
            { roster_id: 4, owner_id: "700000000000000004", players: ["104"] },
            { roster_id: 5, owner_id: "700000000000000005", players: ["106"] },
            { roster_id: 6, owner_id: USER, players: ["102"] },
          ],
        }),
      },
    );
    assert.match(
      text,
      /^Verdict: Strong accept \(\+20% at market value\)\nTrack record: unsettled picks put this margin in more than one band; the weaker band's record is shown\.\n {2}Completed trades in this league at a 7% to 20% margin, judged 18 or more months later, matched the later market 55% of the time \(44% to 65%\)\.\n/m,
    );
    assert.doesNotMatch(text, /20% or more margin/);
  });

  it("matches the example in the README", async () => {
    const { text } = await run([
      "evaluate",
      "--give",
      "Bravo Catcher",
      "--get",
      "alpha runner, 2027 1st",
    ]);
    const readme = readFileSync(
      new URL("../README.md", import.meta.url),
      "utf8",
    );
    assert.ok(
      readme.includes(text.trim()),
      `README example is stale:\n${text}`,
    );
  });

  it("never prints the league ID or the user ID", async () => {
    for (const args of [
      ["evaluate", "--give", "Bravo Catcher", "--get", "Alpha Runner"],
      ["backtest"],
    ]) {
      const { text } = await run(args);
      assert.equal(text.includes(LEAGUE), false);
      assert.equal(text.includes(USER), false);
    }
  });

  it("uses superflex values for a league with a second quarterback slot", async () => {
    const { text } = await run(
      ["evaluate", "--give", "Bravo Catcher", "--get", "Alpha Runner"],
      { fetch: fakeFetch(routes(["QB", "RB", "WR", "TE", "SUPER_FLEX"])) },
    );
    assert.match(text, /8,001/);
    assert.match(text, /\(superflex\)/);
  });

  it("caches value files so a second run only re-reads Sleeper", async () => {
    const { env } = workspace();
    const args = [
      "evaluate",
      "--give",
      "Bravo Catcher",
      "--get",
      "Alpha Runner",
    ];
    await run(args, { env });
    const second = fakeFetch(routes());
    await run(args, { env, fetch: second });
    assert.deepEqual(second.calls, [SLEEPER, `${SLEEPER}/rosters`]);
  });

  it("evaluates every offer in the reader's latest snapshot", async () => {
    const { dir, env } = workspace();
    mkdirSync(join(dir, "sleeper"));
    const asset = { senderRosterId: 6, recipientRosterId: 2 };
    writeFileSync(
      join(dir, "sleeper", "latest.json"),
      JSON.stringify({
        leagueId: LEAGUE,
        userId: USER,
        myRosterId: 6,
        retrievedAt: "2026-11-18T17:00:00Z",
        possiblyTruncated: true,
        warnings: ["Public player data may be cached."],
        offers: [
          {
            transactionId: "9000000000000000002",
            direction: "incoming",
            partner: "Manager A",
            participantRosterIds: [2, 6],
            warnings: ["Pick ownership conflicts with the league record."],
            unresolvedFaab: [{ amount: 5 }],
            sends: [
              {
                kind: "player",
                playerId: "102",
                label: "Bravo Catcher",
                ...asset,
              },
              {
                kind: "draft_pick",
                season: 2028,
                round: 2,
                originalRosterId: 6,
                label: "x",
                ...asset,
              },
            ],
            receives: [
              {
                kind: "player",
                playerId: "101",
                label: "Alpha Runner",
                senderRosterId: 2,
                recipientRosterId: 6,
              },
              {
                kind: "player",
                playerId: "999",
                label: "Juliet Kicker",
                senderRosterId: 2,
                recipientRosterId: 6,
              },
            ],
          },
        ],
      }),
    );
    const { code, text } = await run(["evaluate", "--offers"], { env });
    assert.equal(code, 0);
    assert.match(
      text,
      /^1 offer\(s\) from the snapshot read at 2026-11-18T17:00:00Z/,
    );
    assert.match(text, /\[INCOMING\] Manager A/);
    assert.match(text, /Juliet Kicker: unpriced/);
    assert.match(text, /2028 2nd +193$/m);
    assert.match(text, /Verdict withheld/);
    assert.doesNotMatch(text, /Verdict: (Strong|Lean)/);
    // A withheld verdict still describes the trade and claims nothing more.
    assert.match(text, /^Shape:$/m);
    assert.doesNotMatch(
      text,
      /Track record:|Not counted \(unproven\)|Check the news/,
    );
    assert.match(text, /Unresolved FAAB/);
    assert.match(
      text,
      /^Warning: the reader may not have seen every offer\.$/m,
    );
    assert.match(text, /^Warning: Public player data may be cached\.$/m);
    assert.match(text, /Pick ownership conflicts with the league record\./);
  });

  it("explains what to do when there is no usable offer snapshot", async () => {
    const { dir, env } = workspace();
    assert.deepEqual(await run(["evaluate", "--offers"], { env }), {
      code: 1,
      text: "No readable offer snapshot. Run `python3 scripts/sleeper_reader.py offers` first.",
    });
    mkdirSync(join(dir, "sleeper"));
    const saved = {
      leagueId: LEAGUE,
      userId: USER,
      myRosterId: 6,
      retrievedAt: "x",
      possiblyTruncated: false,
      warnings: [],
      offers: [],
    };
    for (const other of [
      { leagueId: "100000000000000009" },
      { userId: "700000000000000009" },
      { myRosterId: 2 },
    ]) {
      writeFileSync(
        join(dir, "sleeper", "latest.json"),
        JSON.stringify({ ...saved, ...other }),
      );
      assert.deepEqual(await run(["evaluate", "--offers"], { env }), {
        code: 1,
        text: "The offer snapshot belongs to a different league, account, or roster. Run `python3 scripts/sleeper_reader.py offers`. If the league moved to a new season, first move the `sleeper` folder beside the config somewhere else, whole.",
      });
    }
    writeFileSync(join(dir, "sleeper", "latest.json"), JSON.stringify(saved));
    assert.equal((await run(["evaluate", "--offers"], { env })).code, 0);
  });

  it("rejects bad input with a message, not a stack trace", async () => {
    const cases: [string[], RegExp][] = [
      [["evaluate"], /^Give both --give and --get, or use --offers\./],
      [
        ["evaluate", "--give", "Nobody Atall", "--get", "Alpha Runner"],
        /^No valued player is named/,
      ],
      [
        [
          "evaluate",
          "--give",
          "Bravo Catcher",
          "--get",
          "Alpha Runner",
          "--with",
          "6",
        ],
        /^--with must be another roster ID/,
      ],
      [
        [
          "evaluate",
          "--give",
          "Bravo Catcher",
          "--get",
          "Alpha Runner",
          "--with",
          "99",
        ],
        /^--with must be another roster ID/,
      ],
      [["evaluate", "--bogus"], /Unknown option '--bogus'/],
    ];
    for (const [args, message] of cases) {
      const { code, text } = await run(args);
      assert.equal(code, 1, args.join(" "));
      assert.match(text, message);
    }
  });

  it("does not blame --with for sides that are both yours", async () => {
    const { code, text } = await run([
      "evaluate",
      "--give",
      "Alpha Runner",
      "--get",
      "Bravo Catcher",
    ]);
    assert.equal(code, 1);
    assert.equal(
      text,
      "You already own what you would get. Check the sides, or name the other team with --with.",
    );
  });

  it("requires the account to own exactly one roster", async () => {
    const all = routes();
    const { code, text } = await run(
      ["evaluate", "--give", "Bravo Catcher", "--get", "Alpha Runner"],
      { fetch: fakeFetch({ ...all, [`${SLEEPER}/rosters`]: [] }) },
    );
    assert.equal(code, 1);
    assert.equal(
      text,
      "Your account must own exactly one roster in this league.",
    );
  });
});

describe("backtest", () => {
  it("replays completed trades against the values published before them", async () => {
    const { code, text } = await run(["backtest"]);
    assert.equal(code, 0);
    assert.match(text, /^Backtest: 1 completed trades, 2026 to 2026 seasons/);
    assert.match(text, /Outcome: the same assets at the 2026-11-13 snapshot/);
    assert.match(
      text,
      /Scored: 1 two-team trades \(the same trades for every row\)/,
    );
    // Then: Bravo 6000 for Alpha 5000 looked like a loss. Now Alpha is 8000.
    assert.match(
      text,
      /^Market value alone +0 of 1 +0% \(0% to 79%\) +0 of 1 .* baseline$/m,
    );
    assert.match(text, /^\+ age curve +0 of 1 .* 0\/0, \+0\.0 to \+0\.0$/m);
    assert.match(
      text,
      /^Evaluator: market value \+ settled pick tiers +0 of 1 /m,
    );
    assert.match(text, /6 to 18 months ago +0 of 1/);
    assert.match(text, /under 6 months ago +0 of 0\s*$/m);
    assert.ok(text.endsWith(ATTRIBUTION));
  });

  it("lines up the columns under the longest row name", async () => {
    const { text } = await run(["backtest"]);
    const lines = text.split("\n");
    const at = (start: RegExp) =>
      lines.find((line) => start.test(line))?.indexOf(" of ");
    const market = at(/^Market value alone /);
    assert.ok(market !== undefined && market > 0);
    assert.equal(at(/^Evaluator: market value \+ settled pick tiers /), market);
    assert.equal(at(/^\+ age curve and pick tiers /), market);
    const heading = lines.find((line) => line.includes("calls (margin 7%+)"));
    assert.equal(heading?.indexOf("calls (margin 7%+)"), market - 4);
  });

  it("prints the track record by margin band and saves it for verdicts", async () => {
    const { dir, env } = workspace();
    const { code, text } = await run(["backtest"], { env });
    assert.equal(code, 0);
    const block = text.slice(
      text.indexOf("Track record shown beside verdicts"),
    );
    assert.match(
      block,
      /^Track record shown beside verdicts: the evaluator's calls by margin at trade time\.\n {2}margin +18 or more months old +any age\n {2}under 7% +too few trades +too few trades\n {2}7% to 20% +too few trades +too few trades\n {2}20% or more +too few trades +too few trades\nCells with fewer than 30 trades are not reported\.\nSaved the track record for verdicts to the local data folder\.\n/,
    );
    const saved = readFileSync(join(dir, "track-record.json"), "utf8");
    const summary = JSON.parse(saved) as Record<string, unknown>;
    assert.equal(summary.version, 1);
    assert.match(String(summary.scope), /^[a-f0-9]{64}$/);
    assert.equal(summary.format, "1qb");
    assert.equal(summary.valuesAsOf, "2026-11-13");
    assert.equal(summary.producedAt, "2026-11-19T12:00:00.000Z");
    // The one synthetic trade is a 17% call that is 10 months old.
    assert.deepEqual(summary.bands, [
      {
        band: "close",
        longHorizon: { calls: 0, hits: 0 },
        anyAge: { calls: 0, hits: 0 },
      },
      {
        band: "lean",
        longHorizon: { calls: 0, hits: 0 },
        anyAge: { calls: 1, hits: 0 },
      },
      {
        band: "strong",
        longHorizon: { calls: 0, hits: 0 },
        anyAge: { calls: 0, hits: 0 },
      },
    ]);
    assert.equal(saved.includes(LEAGUE), false);
    assert.equal(saved.includes(USER), false);
    assert.equal(statSync(join(dir, "track-record.json")).mode & 0o777, 0o600);
    // The evaluate command will look it up by this league and value format.
    assert.equal(
      loadTrackRecord(
        join(dir, "track-record.json"),
        { scope: trackRecordScope(LEAGUE), format: "1qb" },
        new Date("2026-11-19T12:00:00Z"),
      ).status,
      "ok",
    );
  });

  it("reports a rate with its interval only for a cell with 30 trades", () => {
    const empty = { calls: 0, hits: 0 };
    const lines = trackRecordTable([
      { band: "close", longHorizon: { calls: 29, hits: 20 }, anyAge: empty },
      {
        band: "lean",
        longHorizon: { calls: 30, hits: 18 },
        anyAge: { calls: 45, hits: 30 },
      },
      { band: "strong", longHorizon: empty, anyAge: { calls: 31, hits: 31 } },
    ]);
    assert.deepEqual(lines.slice(2, 5), [
      "  under 7%      too few trades                 too few trades",
      "  7% to 20%       18 of 30   60% (42% to 75%)    30 of 45   67% (52% to 79%)",
      "  20% or more   too few trades                   31 of 31  100% (89% to 100%)",
    ]);
  });

  it("finishes the report when the track record cannot be saved", async () => {
    const { dir, env } = workspace();
    // A directory where the file should go: the rename fails.
    mkdirSync(join(dir, "track-record.json"));
    const { code, text } = await run(["backtest", "--pick-history"], { env });
    assert.equal(code, 0);
    assert.match(
      text,
      /^Could not save the track record to the local data folder \(E[A-Z]+\)\. Verdicts will show none until a backtest saves one\.$/m,
    );
    assert.doesNotMatch(text, /Saved the track record/);
    assert.match(text, /It is not\nfantasy points or wins/);
    assert.match(text, /Draft-right and rookie attribution/);
    assert.ok(text.endsWith(ATTRIBUTION));
    assert.equal(text.includes(dir), false);
    assert.deepEqual(readdirSync(dir).sort(), [
      "league.json",
      "track-record.json",
      "values",
    ]);
  });
});

describe("prices", () => {
  // Every trade is Alpha (RB, 5,000 then) for Bravo (WR, 6,000 then), a day
  // apart and in the same direction, so none is an undo. The even price is
  // the same in each, which is as clear a premium as a league can show.
  const paid = (count: number) =>
    fakeFetch({
      ...routes(),
      [`${SLEEPER}/transactions/3`]: Array.from({ length: count }, (_, n) => ({
        type: "trade",
        status: "complete",
        transaction_id: String(9000000000000000001n + BigInt(n)),
        status_updated: Date.UTC(2025, 5, 1 + n),
        roster_ids: [6, 2],
        adds: { "101": 6, "102": 2 },
        drops: { "101": 2, "102": 6 },
        draft_picks: [],
        waiver_budget: [],
      })),
    });
  const expected = { scope: trackRecordScope(LEAGUE), format: "1qb" as const };
  const now = new Date("2026-11-19T12:00:00Z");

  it("prints a pass first, then each price, and saves it privately", async () => {
    const { dir, env } = workspace();
    const { code, text } = await run(["prices"], { env, fetch: paid(100) });
    assert.equal(code, 0, text);
    assert.match(text, /^League price test: PASS\./);
    assert.match(text, /^ {2}RB +1\.\d\d +1\.\d\d to 1\.\d\d +100$/m);
    assert.match(text, /^ {2}QB +1\.00 +under 30 trades +0$/m);
    assert.doesNotMatch(text, /not used/i);
    assert.doesNotMatch(text, /limit/);
    assert.match(text, /private/i);
    assert.match(text, /never moves the verdict/);
    assert.ok(text.endsWith(ATTRIBUTION));
    const path = join(dir, "league-prices.json");
    const loaded = loadLeaguePrices(path, expected, now);
    assert.ok(loaded.status === "ok" && loaded.prices.passed);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const saved = readFileSync(path, "utf8");
    assert.equal(saved.includes(LEAGUE), false);
    assert.equal(saved.includes(USER), false);
  });

  it("marks a factor at the limit of the model's range", async () => {
    // Golf (RB, 1,000) for Bravo (WR, 6,000): more than the range can hold.
    const all = routes();
    const fetch = fakeFetch({
      ...all,
      [`${SLEEPER}/transactions/3`]: Array.from({ length: 40 }, (_, n) => ({
        type: "trade",
        status: "complete",
        transaction_id: String(9000000000000000001n + BigInt(n)),
        status_updated: Date.UTC(2025, 5, 1 + n),
        roster_ids: [6, 2],
        adds: { "107": 6, "102": 2 },
        drops: { "107": 2, "102": 6 },
        draft_picks: [],
        waiver_budget: [],
      })),
    });
    const { code, text } = await run(["prices"], { fetch });
    assert.equal(code, 0, text);
    assert.match(text, /^ {2}RB .*40 \*$/m);
    assert.match(text, /^ {2}WR .*40 \*$/m);
    assert.match(text, /^ {2}QB .*0$/m);
    assert.match(text, /^\* At the limit .*further out\.$/m);
  });

  it("says a failure is not proof of no premium, and does not use the factors", async () => {
    const { dir, env } = workspace();
    const { code, text } = await run(["prices"], { env, fetch: paid(40) });
    assert.equal(code, 0, text);
    assert.match(text, /^League price test: FAIL\. .*not shown/);
    assert.match(text, /does not mean/);
    assert.match(text, /12 held-out trades; at least 30 are needed/);
    assert.match(text, /^Factors \(not used\)/m);
    const loaded = loadLeaguePrices(
      join(dir, "league-prices.json"),
      expected,
      now,
    );
    assert.ok(loaded.status === "ok" && !loaded.prices.passed);
  });

  it("leaves out seasons played in another format and says how many trades", async () => {
    const earlier = "100000000000000002";
    const base = `https://api.sleeper.app/v1/league/${earlier}`;
    const withPast = (slots: string[]) => {
      const all = routes();
      const row = (n: number) => ({
        type: "trade",
        status: "complete",
        transaction_id: String(9100000000000000001n + BigInt(n)),
        status_updated: Date.UTC(2025, 5, 1 + n),
        roster_ids: [6, 2],
        adds: { "101": 6, "102": 2 },
        drops: { "101": 2, "102": 6 },
        draft_picks: [],
        waiver_budget: [],
      });
      return fakeFetch({
        ...all,
        [SLEEPER]: { ...all[SLEEPER], previous_league_id: earlier },
        [base]: {
          ...all[SLEEPER],
          league_id: earlier,
          season: "2025",
          roster_positions: slots,
        },
        ...Object.fromEntries(
          Array.from({ length: 18 }, (_, week) => [
            `${base}/transactions/${String(week + 1)}`,
            week === 0 ? [row(0), row(1), row(2)] : [],
          ]),
        ),
        [`${base}/drafts`]: [],
      });
    };
    // One current trade, and three from the season before.
    for (const [slots, removed] of [
      [["QB", "SUPER_FLEX", "RB"], 3],
      [["QB", "QB", "RB"], 3],
      [[], 3],
      [["QB", "RB", "WR", "WR"], 0],
    ] as const) {
      const { code, text } = await run(["prices"], {
        fetch: withPast([...slots]),
      });
      assert.equal(code, 0, text);
      assert.match(
        text,
        new RegExp(
          `^Trades: ${String(4 - removed)} in the sample of 4 completed,`,
          "m",
        ),
      );
      assert.match(
        text,
        new RegExp(
          `^Left out: ${String(removed)} from seasons in another lineup format or with no readable lineup`,
          "m",
        ),
      );
    }
    // The backtest still scores every season.
    const back = await run(["backtest"], {
      fetch: withPast(["QB", "SUPER_FLEX"]),
    });
    assert.match(back.text, /Scored: 4 two-team trades/);
  });

  it("finishes the report when the prices cannot be saved", async () => {
    const { dir, env } = workspace();
    mkdirSync(join(dir, "league-prices.json"));
    const { code, text } = await run(["prices"], { env });
    assert.equal(code, 0);
    assert.match(
      text,
      /^Could not save the league prices to the local data folder \(E[A-Z]+\)\./m,
    );
    assert.match(
      text,
      /Any earlier saved result remains in place and may still be used\./,
    );
    assert.doesNotMatch(text, /Saved the league prices/);
    assert.equal(text.includes(dir), false);
    assert.ok(text.endsWith(ATTRIBUTION));
  });
});

describe("main", () => {
  it("prints usage with no command and fails on an unknown one", async () => {
    assert.match((await run([])).text, /^Usage:/);
    assert.equal((await run([])).code, 0);
    assert.equal((await run(["nonsense"])).code, 2);
  });

  it("reports a missing config and an unreachable source as plain messages", async () => {
    const missing = await run(["backtest"], {
      env: { DYNASTY_GM_CONFIG: join(root, "absent.json") },
    });
    assert.equal(missing.code, 1);
    assert.match(missing.text, /^No league config found at /);

    const offline = await run(["backtest"], { fetch: fakeFetch({}) });
    assert.deepEqual(offline, {
      code: 1,
      text: "api.sleeper.app returned HTTP 404. Retry later.",
    });
  });
});

describe("Python reader v1 contract", () => {
  const corpus = join(import.meta.dirname, "../tests/parity/reader/v1");
  const input = JSON.parse(
    readFileSync(join(corpus, "input.json"), "utf8"),
  ) as {
    rosters: unknown;
    picks: unknown;
  };
  const id = "000012345678901234567890";

  function inboxWorkspace() {
    const { dir, env } = workspace();
    mkdirSync(join(dir, "sleeper"));
    env.DYNASTY_GM_JOURNAL_DIR = join(dir, "journal");
    const fetch = fakeFetch({
      ...routes(),
      [`${SLEEPER}/rosters`]: input.rosters,
      [`${SLEEPER}/traded_picks`]: input.picks,
    });
    const path = join(dir, "sleeper", "latest.json");
    const body = readFileSync(join(corpus, "offers.json"), "utf8");
    writeFileSync(path, body);
    return { dir, env, fetch, path, body };
  }

  it("reads only the config's sibling inbox with either relative or absolute config paths", async () => {
    const loaded = inboxWorkspace();
    const config = loaded.env.DYNASTY_GM_CONFIG;
    assert.ok(config);
    for (const path of [relative(process.cwd(), config), config]) {
      const result = await run(["evaluate", "--offer", id], {
        env: { ...loaded.env, DYNASTY_GM_CONFIG: path },
        fetch: loaded.fetch,
      });
      assert.equal(result.code, 0, result.text);
      assert.ok(result.text.includes(id));
    }
    const other = workspace();
    const missing = await run(["evaluate", "--offers"], other);
    assert.equal(missing.code, 1);
    assert.match(missing.text, /No readable offer snapshot/);
    assert.doesNotMatch(missing.text, /Manager A/);
  });

  it("resolves a parent after a directory link as the config read does", async () => {
    const intended = inboxWorkspace();
    const other = inboxWorkspace();
    writeFileSync(other.path, readFileSync(join(corpus, "empty.json")));
    const child = join(intended.dir, "child");
    mkdirSync(child);
    const link = join(other.dir, "link");
    symlinkSync(child, link, "dir");
    const result = await run(["evaluate", "--offer", id], {
      env: { ...intended.env, DYNASTY_GM_CONFIG: `${link}/../league.json` },
      fetch: intended.fetch,
    });
    assert.equal(result.code, 0, result.text);
    assert.ok(result.text.includes(id));
    assert.ok(readdirSync(intended.dir).includes("values"));
    assert.ok(!readdirSync(other.dir).includes("values"));
  });

  it("keeps the inbox beside a link to the config file", async () => {
    const intended = inboxWorkspace();
    const target = workspace();
    const link = join(intended.dir, "linked.json");
    symlinkSync(join(target.dir, "league.json"), link);
    const result = await run(["evaluate", "--offer", id], {
      env: { ...intended.env, DYNASTY_GM_CONFIG: link },
      fetch: intended.fetch,
    });
    assert.equal(result.code, 0, result.text);
    assert.ok(result.text.includes(id));
  });

  it("records the exact selected ID and reports source time independently of freshness", async () => {
    const opts = inboxWorkspace();
    const result = await run(
      [
        "evaluate",
        "--offer",
        id,
        "--record",
        id,
        "--decision",
        "hold",
        "--reason",
        "Compare the acquired right",
      ],
      opts,
    );
    assert.equal(result.code, 0, result.text);
    assert.ok(result.text.includes("offer " + id));
    assert.match(result.text, /Saved decision/);
    const review = await run(["review", "--roster", "6", "--days", "30"], opts);
    assert.equal(review.code, 0, review.text);
    assert.match(
      review.text,
      /Source observation 2026-11-17T10:03:00.123000Z, retrieved 2026-11-19T11:54:00.123456Z/,
    );
    writeFileSync(opts.path, readFileSync(join(corpus, "limited.json")));
    const limited = await run(["evaluate", "--offers"], opts);
    assert.match(limited.text, /may not have seen every offer/);
    assert.doesNotMatch(limited.text, /no longer proposed/i);
  });

  it("keeps outgoing, consented, multi-team, FAAB and ambiguous offers out of the journal", async () => {
    const opts = inboxWorkspace();
    for (const selected of ["2", "3", "4", "5", "6"]) {
      const result = await run(
        [
          "evaluate",
          "--offer",
          selected,
          "--record",
          selected,
          "--decision",
          "hold",
          "--reason",
          "Review eligibility",
        ],
        opts,
      );
      assert.equal(result.code, 1, result.text);
      assert.match(result.text, /Did not record/);
      assert.doesNotMatch(result.text, /Saved decision/);
    }
  });

  it("keeps valid peers but blocks a duplicate even when the other copy is malformed", async () => {
    const opts = inboxWorkspace();
    const saved = JSON.parse(opts.body) as { offers: unknown[] };
    saved.offers.push({ transactionId: id, ignored: "omit-this-marker" });
    writeFileSync(opts.path, JSON.stringify(saved));
    const result = await run(["evaluate", "--offers"], opts);
    assert.equal(result.code, 0, result.text);
    assert.match(result.text, /Skipped 1 malformed/);
    assert.match(result.text, /Duplicate transaction ID/);
    assert.match(result.text, /\[OUTGOING\] Manager C/);
    assert.doesNotMatch(result.text, /omit-this-marker/);
    const blocked = await run(
      [
        "evaluate",
        "--offers",
        "--record",
        id,
        "--decision",
        "hold",
        "--reason",
        "Read twice",
      ],
      opts,
    );
    assert.equal(blocked.code, 1);
    assert.match(blocked.text, /Did not record/);
    saved.offers[saved.offers.length - 1] = saved.offers[0];
    writeFileSync(opts.path, JSON.stringify(saved));
    const copies = await run(["evaluate", "--offer", id], opts);
    assert.equal(copies.code, 0, copies.text);
    assert.equal(copies.text.match(/Duplicate transaction ID/g)?.length, 2);
    assert.doesNotMatch(copies.text, /malformed/);
  });
});

describe("decision review", () => {
  it("withholds a verdict when the same player is listed twice or offered by a non-owner", async () => {
    for (const [gets, other] of [
      ["Alpha Runner, Alpha Runner", "2"],
      ["Alpha Runner", "1"],
    ] as const) {
      const { code, text } = await run([
        "evaluate",
        "--give",
        "Bravo Catcher",
        "--get",
        gets,
        "--with",
        other,
      ]);
      assert.equal(code, 1);
      assert.match(text, /duplicate|twice|owner|belongs|owned/i);
      assert.doesNotMatch(text, /Verdict: (Strong|Lean)/);
    }
  });

  it("compares only actionable competing bids against holding the actual asset", async () => {
    const { dir, env } = workspace();
    mkdirSync(join(dir, "sleeper"));
    const offer = (
      id: string,
      other: number,
      receive: string,
      label: string,
    ) => ({
      transactionId: id,
      status: "proposed",
      direction: "incoming",
      partner: "Manager " + String(other),
      participantRosterIds: [6, other],
      consenterRosterIds: [other],
      warnings: [],
      unresolvedFaab: [],
      sends: [
        {
          kind: "player",
          playerId: "102",
          label: "Bravo Catcher",
          senderRosterId: 6,
          recipientRosterId: other,
        },
      ],
      receives: [
        {
          kind: "player",
          playerId: receive,
          label,
          senderRosterId: other,
          recipientRosterId: 6,
        },
      ],
    });
    const offers = [
      offer("11", 2, "101", "Alpha Runner"),
      offer("12", 3, "103", "Charlie Veteran"),
      {
        ...offer("13", 4, "105", "Echo Tight"),
        direction: "outgoing",
        consenterRosterIds: [6],
      },
    ];
    writeFileSync(
      join(dir, "sleeper", "latest.json"),
      JSON.stringify({
        leagueId: LEAGUE,
        userId: USER,
        myRosterId: 6,
        retrievedAt: "2026-11-19T11:58:00Z",
        possiblyTruncated: false,
        warnings: [],
        offers,
      }),
    );
    const result = await run(["evaluate", "--offers"], { env });
    assert.equal(result.code, 0);
    const comparison = result.text.split("Competing incoming offers")[1];
    assert.ok(comparison);
    assert.match(comparison, /Hold.*Bravo Catcher/i);
    assert.match(comparison, /11.*Alpha Runner/);
    assert.match(comparison, /12.*Charlie Veteran/);
    assert.doesNotMatch(comparison, /Echo Tight/);
    const selected = await run(["evaluate", "--offer", "11"], { env });
    assert.match(selected.text, /12.*Charlie Veteran/);
    assert.doesNotMatch(selected.text, /\[INCOMING\] Manager 3/);
    assert.match(selected.text, /revisit.*13|13.*revisit/i);
  });

  it("accepts a stable player ID without a market listing and shows conditional value", async () => {
    const mock = routes();
    const holder = mock[`${SLEEPER}/rosters`].find((r) => r.roster_id === 2);
    assert.ok(holder);
    holder.players.push("108");
    const { code, text } = await run(
      [
        "evaluate",
        "--give",
        "Bravo Catcher",
        "--get",
        "player:108",
        "--with",
        "2",
      ],
      { fetch: fakeFetch(mock) },
    );
    assert.equal(code, 0);
    assert.match(text, /parity|break.even|tie/i);
    assert.doesNotMatch(text, /Verdict: (Strong|Lean)/);
  });

  it("covers K and DEF slots from the ID file and the team abbreviation", async () => {
    const mock = {
      ...routes(["WR", "K", "DEF", "BN"]),
      [raw(SHA_NEW, "db_playerids")]: KICKER_IDS_CSV,
    };
    const mine = mock[`${SLEEPER}/rosters`].find((r) => r.roster_id === 6);
    assert.ok(mine);
    mine.players.push("201", "SEA");
    const trade = ["evaluate", "--give", "Bravo Catcher", "--get"];
    const { code, text } = await run([...trade, "Alpha Runner"], {
      fetch: fakeFetch(mock),
    });
    assert.equal(code, 0);
    assert.match(
      text,
      /^Hold coverage: WR #1 = Bravo Catcher, K #1 = Kilo Kicker, DEF #1 = SEA defense\.$/m,
    );
    assert.doesNotMatch(text, /eligibility missing/);
    // Owning a kicker and a defense does not touch the verdict.
    assert.match(text, /^Verdict: Strong accept/m);
  });
});

it("retains readable snapshot offers while refusing stale, incomplete or misdirected terms", async () => {
  const { dir, env } = workspace();
  mkdirSync(join(dir, "sleeper"));
  const one = {
    transactionId: "71",
    status: "proposed",
    direction: "incoming",
    partner: "Manager A",
    participantRosterIds: [6, 2],
    consenterRosterIds: [2],
    warnings: [],
    unresolvedFaab: [],
    sends: [
      {
        kind: "player",
        label: "Bravo Catcher",
        playerId: "102",
        senderRosterId: 6,
        recipientRosterId: 2,
      },
    ],
    receives: [
      {
        kind: "player",
        label: "Alpha Runner",
        playerId: "101",
        senderRosterId: 2,
        recipientRosterId: 6,
      },
    ],
  };
  const file = join(dir, "sleeper", "latest.json");
  const head = {
    leagueId: LEAGUE,
    userId: USER,
    myRosterId: 6,
    possiblyTruncated: false,
    warnings: [],
  };
  for (const [time, offers] of [
    ["2026-10-01T12:00:00Z", [one]],
    ["2026-11-19T11:00:00Z", [{ ...one, observedAt: "2026-11-19T13:00:00Z" }]],
    [
      "2026-11-19T11:00:00Z",
      [{ ...one, receives: [{ ...one.receives[0], senderRosterId: 4 }] }],
    ],
    [
      "2026-11-19T11:00:00Z",
      [
        {
          ...one,
          receives: [
            { ...one.receives[0], senderRosterId: 6, recipientRosterId: 2 },
          ],
        },
      ],
    ],
  ] as const) {
    writeFileSync(file, JSON.stringify({ ...head, retrievedAt: time, offers }));
    const r = await run(["evaluate", "--offers"], { env });
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.text, /Verdict: Strong accept/);
    assert.match(
      r.text,
      /stale|refresh|direction|transfer|participant|sender/i,
    );
  }
  writeFileSync(
    file,
    JSON.stringify({
      ...head,
      retrievedAt: "2026-11-19T11:00:00Z",
      offers: [{}, one],
    }),
  );
  const r = await run(["evaluate", "--offers"], { env });
  assert.equal(r.code, 0);
  assert.match(r.text, /unreadable|malformed/i);
  assert.match(r.text, /Verdict: Strong accept/);
});

it("saves one explicit decision and reviews its fixed horizon without re-reading the offer", async () => {
  const { dir, env } = workspace();
  env.DYNASTY_GM_JOURNAL_DIR = join(dir, "journal");
  mkdirSync(join(dir, "sleeper"));
  const give = {
    kind: "player",
    label: "Bravo Catcher",
    playerId: "102",
    senderRosterId: 6,
    recipientRosterId: 2,
  };
  const get = {
    kind: "player",
    label: "Alpha Runner",
    playerId: "101",
    senderRosterId: 2,
    recipientRosterId: 6,
  };
  writeFileSync(
    join(dir, "sleeper", "latest.json"),
    JSON.stringify({
      leagueId: LEAGUE,
      userId: USER,
      myRosterId: 6,
      retrievedAt: "2026-11-19T11:58:00Z",
      possiblyTruncated: false,
      warnings: [],
      offers: [
        {
          transactionId: "42",
          observedAt: "2026-11-13T01:15:00Z",
          status: "proposed",
          direction: "incoming",
          partner: "Manager A",
          participantRosterIds: [6, 2],
          consenterRosterIds: [2],
          warnings: [],
          unresolvedFaab: [],
          sends: [give],
          receives: [get],
        },
      ],
    }),
  );
  const snapshotPath = join(dir, "sleeper", "latest.json");
  const additionalOffer = {
    transactionId: "43",
    direction: "incoming",
    partner: "Manager B",
    participantRosterIds: [6, 3],
    warnings: [],
    unresolvedFaab: [{ unexpected: "synthetic-field-must-stay-out" }],
    sends: [give],
    receives: [get],
  };
  const saved = JSON.parse(readFileSync(snapshotPath, "utf8")) as {
    offers: unknown[];
  };
  saved.offers.push(additionalOffer);
  writeFileSync(snapshotPath, JSON.stringify(saved));
  const args = [
    "evaluate",
    "--offers",
    "--record",
    "42",
    "--decision",
    "pass",
    "--reason",
    "Keep WR depth.",
  ];
  const initial = await run(args, { env });
  assert.equal(initial.code, 0, initial.text);
  assert.match(initial.text, /Saved decision/);
  const entries = readdirSync(env.DYNASTY_GM_JOURNAL_DIR, {
    recursive: true,
    encoding: "utf8",
  }).filter((p) => p.endsWith(".json"));
  assert.equal(entries.length, 1);
  assert.ok(entries[0]);
  assert.doesNotMatch(
    readFileSync(join(env.DYNASTY_GM_JOURNAL_DIR, entries[0]), "utf8"),
    /synthetic-field-must-stay-out/,
  );

  assert.match((await run(args, { env })).text, /Already recorded/);
  const result = await run(["review", "--roster", "6", "--days", "30"], {
    env,
    fetch: fakeFetch({}),
  });
  assert.equal(result.code, 0, result.text);
  assert.match(result.text, /Keep WR depth/);
  assert.match(result.text, /Source observation 2026-11-13T01:15:00Z/);
  assert.match(result.text, /retrieved 2026-11-19T11:58:00Z/);
  assert.match(result.text, /not elapsed|immature/i);
  const missed = await run([...args.slice(0, 3), "99", ...args.slice(4)], {
    env,
  });
  assert.equal(missed.code, 1);
  assert.match(missed.text, /did not record|no record|not found/i);
});
it("rejects incompatible flags before reading sources or writing a decision", async () => {
  for (const args of [
    ["evaluate", "--offers", "--give", "Bravo Catcher"],
    ["backtest", "--record", "42"],
    ["prices", "--pick-history"],
    ["review", "--days", "0"],
    ["evaluate", "--offers", "--record", "42", "--decision", "accept"],
  ]) {
    const r = await run(args, { fetch: fakeFetch({}) });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.text, /HTTP 404/);
  }
});

it("rejects a half-given or hypothetical hand-entered decision", async () => {
  const sides = [
    "evaluate",
    "--give",
    "Bravo Catcher",
    "--get",
    "Alpha Runner",
  ];
  const both = ["--decision", "pass", "--reason", "Synthetic."];
  for (const args of [
    [...sides, "--decision", "pass"],
    [...sides, "--reason", "Synthetic."],
    [...sides, "--decision", "maybe", "--reason", "Synthetic."],
    [...sides, "--decision", "pass", "--reason", "  "],
    [...sides, ...both, "--hypothetical"],
    [...sides, ...both, "--record", "42"],
    ["evaluate", "--offers", ...both],
  ]) {
    const fetch = fakeFetch({});
    const r = await run(args, { fetch });
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.text, /decision|Incompatible/i, args.join(" "));
    assert.deepEqual(fetch.calls, []);
  }
});

it("reviews by date and rejects a bad or doubled horizon", async () => {
  for (const args of [
    ["review", "--until", "2031-02-29"],
    ["review", "--until", "2031-1-5"],
    ["review", "--until", "2031-01-05T00:00:00Z"],
    ["review", "--until", ""],
    ["review", "--until", "2031-01-05", "--days", "30"],
    ["evaluate", "--offers", "--until", "2031-01-05"],
  ]) {
    const fetch = fakeFetch({});
    const r = await run(args, { fetch });
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.text, /until|Incompatible/i, args.join(" "));
    assert.deepEqual(fetch.calls, []);
  }
  const { dir, env } = workspace();
  env.DYNASTY_GM_JOURNAL_DIR = join(dir, "journal");
  const saved = await run(
    [
      "evaluate",
      "--give",
      "Bravo Catcher",
      "--get",
      "Alpha Runner",
      "--decision",
      "pass",
      "--reason",
      "Synthetic.",
    ],
    { env },
  );
  assert.equal(saved.code, 0, saved.text);
  for (const [until, detail] of [
    ["2031-01-05", /immature\. Horizon has not elapsed\./],
    ["2026-11-18", /immature\. Decided after the --until date\./],
  ] as const) {
    const r = await run(["review", "--roster", "6", "--until", until], { env });
    assert.equal(r.code, 0, r.text);
    assert.ok(
      r.text.startsWith(
        `Decision review at the end of ${until} UTC · 1 recorded decision(s)`,
      ),
      r.text,
    );
    assert.match(r.text, detail);
    assert.ok(r.text.includes(`cutoff ${until}T23:59:59.999Z`));
  }
});

describe("review after the league moves to a new season", () => {
  const NEXT = "100000000000000002";
  const NEXT_URL = `https://api.sleeper.app/v1/league/${NEXT}`;
  const SHA_JAN = "c".repeat(40);
  const COMMITS =
    "https://api.github.com/repos/dynastyprocess/data/commits?path=files/values-players.csv&per_page=100&page=1";

  /** Next season's league, linked to the one the decision was saved under. */
  function renewed(draft: object = { status: "pre_draft" }) {
    const all = routes();
    return {
      ...all,
      [COMMITS]: [
        {
          sha: SHA_JAN,
          commit: { committer: { date: "2027-01-02T09:00:00Z" } },
        },
        ...all[COMMITS],
      ],
      [raw(SHA_JAN, "db_playerids")]: IDS_CSV,
      [raw(SHA_JAN, "values-players")]: playersCsv("2027-01-02", PLAYERS),
      [raw(SHA_JAN, "values-picks")]: picksCsv("2027-01-02", PICKS),
      [NEXT_URL]: {
        ...all[SLEEPER],
        league_id: NEXT,
        season: "2027",
        status: "pre_draft",
        previous_league_id: LEAGUE,
      },
      // The account holds a different roster number in the new league.
      [`${NEXT_URL}/rosters`]: [{ roster_id: 3, owner_id: USER }],
      [`${NEXT_URL}/drafts`]: [{ draft_id: "789" }],
      "https://api.sleeper.app/v1/draft/789": { season: "2027", ...draft },
    };
  }
  async function recorded() {
    const { dir, env } = workspace();
    env.DYNASTY_GM_JOURNAL_DIR = join(dir, "journal");
    const saved = await run(
      [
        "evaluate",
        "--give",
        "Bravo Catcher",
        "--get",
        "2027 1st from roster 2",
        "--with",
        "2",
        "--decision",
        "pass",
        "--reason",
        "Keep WR depth.",
      ],
      { env },
    );
    assert.equal(saved.code, 0, saved.text);
    const useLeague = (leagueId: string) => {
      writeFileSync(
        join(dir, "league.json"),
        JSON.stringify({ leagueId, userId: USER, account: "manager_l" }),
      );
    };
    return { env, useLeague };
  }
  const args = ["review", "--until", "2027-01-05"];
  const now = "2027-01-10T12:00:00Z";

  it("grades a decision about this year's pick before the league renews", async () => {
    const { env } = await recorded();
    const r = await run(args, { env, now, fetch: fakeFetch(renewed()) });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /1 recorded decision\(s\)/);
    assert.match(r.text, /favorable\..*Assumes the 2027 rookie draft/);
    assert.doesNotMatch(r.text, /^Season /m);
  });

  it("finds decisions saved under the earlier league and reads the new draft", async () => {
    const { env, useLeague } = await recorded();
    useLeague(NEXT);
    const r = await run(args, { env, now, fetch: fakeFetch(renewed()) });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /1 recorded decision\(s\)/);
    assert.match(r.text, /^Season 2026, saved under an earlier league ID:$/m);
    assert.match(r.text, /Reason: Keep WR depth\./);
    assert.match(r.text, /favorable\./);
    assert.doesNotMatch(r.text, /Assumes|No saved decisions/);

    const started = await run(args, {
      env,
      now,
      fetch: fakeFetch(
        renewed({ status: "drafting", start_time: Date.UTC(2027, 0, 3) }),
      ),
    });
    assert.match(started.text, /unavailable\. Pick exercise/);
  });

  it("says when earlier seasons could not be read", async () => {
    const { env, useLeague } = await recorded();
    useLeague(NEXT);
    const fetch = fakeFetch({
      [`${NEXT_URL}/rosters`]: [{ roster_id: 3, owner_id: USER }],
    });
    const r = await run(args, { env, now, fetch });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /Earlier seasons could not be read/);
  });

  const NOTE =
    "Leaguemate names come from each season's roster list, so a team that changed hands shows its later manager.";
  const INCOMPLETE =
    "Earlier seasons could not be read from Sleeper, so decisions saved under them may be missing. Retry later.";
  const MANAGER_B = {
    user_id: "700000000000000002",
    display_name: "Manager B",
  };
  const USERS = `${SLEEPER}/users`;
  const named = () => ({ ...renewed(), [USERS]: [MANAGER_B] });

  async function document(
    extra: readonly string[],
    options: Parameters<typeof run>[1],
  ) {
    const { code, text } = await run([...args, ...extra, "--json"], {
      now,
      ...options,
    });
    assert.equal(code, 0, text);
    assert.equal(text.split("\n").length, 1, text);
    return JSON.parse(text) as ReviewDocument;
  }

  it("prints names", async () => {
    const { env, useLeague } = await recorded();
    useLeague(NEXT);
    // The new league has no user list: names belong to the saved season.
    const fetch = fakeFetch(named());
    const r = await run(args, { env, now, fetch });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /You → Manager B: Bravo Catcher/);
    assert.match(r.text, /Manager B → You: 2027 1st \(Manager B's\)/);
    assert.doesNotMatch(r.text, /player 102/);
    assert.equal(r.text.split(NOTE).length, 2, r.text);
    assert.equal(fetch.calls.filter((u) => u === USERS).length, 1);
  });

  it("prints one JSON document", async () => {
    const { env, useLeague } = await recorded();
    useLeague(NEXT);
    const body = await document([], { env, fetch: fakeFetch(named()) });
    assert.equal(body.version, 1);
    assert.equal(body.reviewedAt, "2027-01-10T12:00:00.000Z");
    assert.deepEqual(body.horizon, { until: "2027-01-05" });
    assert.equal(body.complete, true);
    assert.deepEqual(body.notes, [NOTE]);
    assert.equal(body.rows.length, 1);
    const [row] = body.rows;
    assert.ok(row);
    assert.equal(row.season, 2026);
    assert.equal(row.offerId, "manual-2026-11-19");
    assert.equal(row.decidedAt, "2026-11-19T12:00:00.000Z");
    assert.equal(row.decision, "pass");
    assert.equal(row.reason, "Keep WR depth.");
    assert.deepEqual(row.leaguemates, ["Manager B"]);
    assert.deepEqual(row.give, ["Bravo Catcher"]);
    assert.deepEqual(row.get, ["2027 1st (Manager B's)"]);
    assert.deepEqual(row.cuts, []);
    assert.equal(row.cutoff, "2027-01-05T23:59:59.999Z");
    assert.equal(row.status, "graded");
    assert.equal(row.grade, "favorable");
    assert.ok(row.values);
    assert.ok(row.values.give > row.values.get);
    assert.match(row.detail, /^Market comparison/);

    const later = await run(["review", "--days", "400", "--json"], {
      env,
      now,
      fetch: fakeFetch(named()),
    });
    const immature = JSON.parse(later.text) as ReviewDocument;
    assert.deepEqual(immature.horizon, { days: 400 });
    assert.equal(immature.rows[0]?.grade, null);
    assert.equal(immature.rows[0].values, null);
  });

  it("prints an empty document", async () => {
    const { env } = workspace();
    const fetch = fakeFetch(named());
    env.DYNASTY_GM_JOURNAL_DIR = join(root, "nothing-saved");
    const body = await document([], { env, fetch });
    assert.deepEqual(body.rows, []);
    assert.deepEqual(body.notes, []);
    assert.equal(body.complete, true);
    // Names and values are read only for rows that need them.
    assert.ok(!fetch.calls.includes(USERS));
    assert.ok(!fetch.calls.includes(COMMITS));
    const given = fakeFetch(named());
    await document(["--roster", "6"], { env, fetch: given });
    assert.ok(!given.calls.includes(`${SLEEPER}/rosters`));
  });

  it("falls back to IDs", async () => {
    const { env } = await recorded();
    const body = await document(["--roster", "6"], {
      env,
      fetch: fakeFetch({}),
    });
    const [row] = body.rows;
    assert.deepEqual(row?.give, ["player:102"]);
    assert.deepEqual(row.get, ["2027 1st (roster 2's)"]);
    assert.deepEqual(row.leaguemates, ["roster 2"]);
    assert.equal(row.season, null);
    assert.equal(body.complete, false);
    assert.deepEqual(body.notes, [INCOMPLETE]);

    const text = await run([...args, "--roster", "6"], {
      env,
      now,
      fetch: fakeFetch({}),
    });
    assert.match(text.text, /You → roster 2: player 102$/m);
    assert.ok(!text.text.includes(NOTE));
  });

  it("reads rosters for names when a roster is given", async () => {
    const { env } = await recorded();
    const fetch = fakeFetch(named());
    const body = await document(["--roster", "6"], { env, fetch });
    assert.deepEqual(body.rows[0]?.leaguemates, ["Manager B"]);
    const unread = { ...named(), [`${SLEEPER}/rosters`]: undefined };
    const without = await document(["--roster", "6"], {
      env,
      fetch: fakeFetch(unread),
    });
    assert.deepEqual(without.rows[0]?.leaguemates, ["roster 2"]);
    assert.deepEqual(without.rows[0].give, ["Bravo Catcher"]);
    assert.deepEqual(without.notes, []);
  });

  it("keeps the review when the value file is unreadable", async () => {
    const { env } = await recorded();
    const body = await document([], {
      env,
      fetch: fakeFetch({
        ...named(),
        [raw(SHA_JAN, "values-players")]: "a,b\n1,2\n",
      }),
    });
    assert.deepEqual(body.rows[0]?.give, ["player:102"]);
    assert.deepEqual(body.rows[0].leaguemates, ["Manager B"]);
  });

  it("names cut players", async () => {
    const all = named();
    const rostered = {
      ...all,
      [`${SLEEPER}/rosters`]: routes()[`${SLEEPER}/rosters`].map((r) =>
        r.roster_id === 6 ? { ...r, players: ["102", "104"] } : r,
      ),
    };
    const { dir, env } = workspace();
    env.DYNASTY_GM_JOURNAL_DIR = join(dir, "journal");
    const saved = await run(
      [
        "evaluate",
        "--give",
        "Bravo Catcher",
        "--get",
        "Alpha Runner",
        "--cut",
        "Delta Thrower",
        "--decision",
        "pass",
        "--reason",
        "Synthetic.",
      ],
      { env, fetch: fakeFetch(rostered) },
    );
    assert.equal(saved.code, 0, saved.text);
    const body = await document([], { env, fetch: fakeFetch(rostered) });
    assert.deepEqual(body.rows[0]?.cuts, ["Delta Thrower"]);
    const text = await run(args, { env, now, fetch: fakeFetch(rostered) });
    assert.match(text.text, /retained when holding\): Delta Thrower$/m);

    // A month on, the cached value index is stale and cannot be refreshed.
    const offline = {
      env,
      now: "2027-02-10T12:00:00Z",
      fetch: fakeFetch({}),
    };
    const bare = await document(["--roster", "6"], offline);
    assert.deepEqual(bare.rows[0]?.cuts, ["player:104"]);
    const plain = await run([...args, "--roster", "6"], offline);
    assert.match(plain.text, /retained when holding\): 104$/m);
  });

  it("lists every other side of a three-team trade", async () => {
    const { env } = await recorded();
    const scope = { leagueId: LEAGUE, userId: USER, rosterId: 6 };
    const journal = {
      directory: env.DYNASTY_GM_JOURNAL_DIR ?? "",
      now: new Date(now),
    };
    const [saved] = readDecisions(scope, journal);
    assert.ok(saved);
    const send = (playerId: string, toRosterId: number) => ({
      asset: { kind: "player" as const, playerId },
      toRosterId,
    });
    saveDecision(
      scope,
      {
        trade: {
          leagueId: LEAGUE,
          id: "three-way",
          completedAt: saved.decidedAt,
          sides: [
            { rosterId: 2, sends: [send("101", 4)] },
            { rosterId: 4, sends: [send("104", 6)] },
            { rosterId: 6, sends: [send("102", 2)] },
          ],
        },
        observedAt: null,
        decidedAt: saved.decidedAt,
        decision: "hold",
        reason: "Synthetic.",
        unresolvedFaab: [],
        market: saved.market,
        baseline: saved.baseline as unknown as TradeScore,
        rosterEvidence: saved.rosterEvidence,
        offerEvidence: saved.offerEvidence,
      },
      journal,
    );
    const body = await document([], { env, fetch: fakeFetch(named()) });
    const row = body.rows.find((r) => r.offerId === "three-way");
    assert.deepEqual(row?.leaguemates, ["Manager B", "roster 4"]);
    assert.deepEqual(row.give, ["Bravo Catcher"]);
    assert.deepEqual(row.get, ["Delta Thrower"]);
    assert.deepEqual(body.notes, [NOTE]);
  });

  it("reports an argument error as JSON", async () => {
    const r = await run(["review", "--days", "0", "--json"]);
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.text), {
      version: 1,
      error: "Review days must be a positive whole number.",
    });
  });
});

it("compares legal slots and shows the chosen player's cost after an uneven trade", async () => {
  const fixture = routes(["WR", "FLEX", "BN"]);
  const rs = fixture[`${SLEEPER}/rosters`];
  const players = new Map([
    [6, ["102", "104", "107"]],
    [1, []],
    [4, ["105"]],
    [2, ["101", "106"]],
    [5, []],
  ]);
  for (const r of rs) r.players = players.get(r.roster_id) ?? r.players;
  const args = [
    "evaluate",
    "--with",
    "2",
    "--give",
    "Bravo Catcher",
    "--get",
    "Alpha Runner, Foxtrot Catcher",
  ];
  const a = await run(args, { fetch: fakeFetch(fixture) });
  assert.equal(a.code, 0, a.text);
  assert.match(a.text, /over the active limit/);
  assert.match(a.text, /Package: verified/);
  assert.match(
    a.text,
    /Verdict withheld until the roster remedy and its cost are known/,
  );
  assert.doesNotMatch(a.text, /Verdict: Strong accept/);
  const b = await run([...args, "--cut", "Golf Runner Jr."], {
    fetch: fakeFetch(fixture),
  });
  assert.equal(b.code, 0, b.text);
  assert.match(b.text, /Hypothetical active cuts: Golf Runner Jr/);
  assert.match(b.text, /cut.*market.*1,000|1,000.*cut/i);
  assert.match(b.text, /Hold active: 3\/3/);
  assert.match(b.text, /Offer active: 3\/3/);
  const c = await run([...args, "--cut", "Bravo Catcher"], {
    fetch: fakeFetch(fixture),
  });
  assert.equal(c.code, 1);
  assert.match(c.text, /Invalid hypothetical cut/);
});
it("exposes pick attribution through the historical command", async () => {
  const r = await run(["backtest", "--pick-history"]);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /Draft.right and rookie attribution/i);
  assert.match(r.text, /no traded draft rights/i);
});

it("documents the decision commands without a network request", async () => {
  const r = await run(["evaluate", "--help"], { fetch: fakeFetch({}) });
  assert.equal(r.code, 0);
  for (const token of [
    "--offer",
    "--record",
    "--cut",
    "--pick-history",
    "--days",
    "--hypothetical",
    // \`npm run\` would print lines of its own around the document.
    "node src/cli.ts evaluate --offers --json",
  ])
    assert.ok(r.text.includes(token), token);
});
it("reports a traded draft right and its original companion through fake HTTP", async () => {
  const all = routes();
  const draft = "https://api.sleeper.app/v1/draft/456";
  const fetch = fakeFetch({
    ...all,
    [draft]: {
      season: "2026",
      status: "complete",
      type: "linear",
      settings: { teams: 6, rounds: 1, player_type: 1 },
      start_time: Date.UTC(2026, 3, 1),
      last_picked: Date.UTC(2026, 3, 2),
      slot_to_roster_id: { "1": 6 },
    },
    [draft + "/picks"]: [
      { round: 1, draft_slot: 1, pick_no: 1, player_id: "101" },
    ],
    [SLEEPER + "/transactions/3"]: [
      {
        transaction_id: "9000000000000000001",
        type: "trade",
        status: "complete",
        status_updated: Date.UTC(2026, 0, 10),
        roster_ids: [6, 2],
        adds: { "102": 6 },
        drops: { "102": 2 },
        draft_picks: [
          {
            season: "2026",
            round: 1,
            roster_id: 6,
            owner_id: 2,
            previous_owner_id: 6,
          },
        ],
        waiver_budget: [],
      },
    ],
  });
  const r = await run(["backtest", "--pick-history"], { fetch });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /2026 round 1 origin 6/);
  assert.match(r.text, /draft-right movement/);
  assert.match(r.text, /rookie movement/);
  assert.match(r.text, /Companion 102/);
});

describe("playoff recon", () => {
  const reconRoutes = (
    bracket: unknown[],
    {
      complete = true,
      divisions = 0,
      exactTie = false,
      type = 2,
    }: {
      complete?: boolean;
      divisions?: number | null;
      exactTie?: boolean;
      type?: number;
    } = {},
  ) => ({
    [SLEEPER]: {
      league_id: LEAGUE,
      season: "2026",
      status: "in_season",
      total_rosters: 8,
      settings: {
        type,
        playoff_teams: 8,
        playoff_week_start: 15,
        divisions,
        playoff_type: 0,
        league_average_match: 0,
      },
      roster_positions: ["QB"],
      scoring_settings: { rec: 1 },
    },
    [`${SLEEPER}/rosters`]: Array.from({ length: 8 }, (_, index) => ({
      roster_id: index + 1,
      owner_id: index === 5 ? USER : String(index + 1),
      settings: {
        wins: 7,
        losses: complete ? 7 : 6,
        ties: 0,
        fpts: exactTie && index === 6 ? 95 : 100 - index,
        fpts_decimal: 50,
      },
    })),
    [`${SLEEPER}/users`]: [
      {
        user_id: "3",
        display_name: "Manager",
        metadata: { team_name: "Example Cats" },
      },
    ],
    [`${SLEEPER}/winners_bracket`]: bracket,
  });

  it("confirms only a directly reported winner bracket matchup in the requested round", async () => {
    const fetch = fakeFetch(
      reconRoutes([
        { r: 1, m: 1, t1: 6, t2: 2 },
        { r: 2, m: 5, t1: 3, t2: 6 },
      ]),
    );
    const result = await run(["recon", "--round", "2"], { fetch });
    assert.equal(result.code, 0);
    assert.match(
      result.text,
      /Confirmed · roster 3 \(Example Cats\) · round 2/,
    );
    assert.doesNotMatch(result.text, /Projected/);
  });

  it("strips control characters from a team name, cuts it by grapheme, and works without names", async () => {
    const bracket = [{ r: 1, m: 1, t1: 6, t2: 3 }];
    const base = reconRoutes(bracket);
    const named = await run(["recon"], {
      fetch: fakeFetch({
        ...base,
        [`${SLEEPER}/users`]: [
          {
            user_id: "3",
            display_name: "Manager",
            metadata: { team_name: `\u001b[31mCats\u202e${"🏈".repeat(90)}` },
          },
        ],
      }),
    });
    // The escape and the direction override go; "[31mCats" is 8 of the 80.
    assert.match(
      named.text,
      new RegExp(
        `^Confirmed · roster 3 \\(\\[31mCats${"🏈".repeat(72)}\\) · round 1$`,
        "mu",
      ),
    );
    const withoutUsers = Object.fromEntries(
      Object.entries(base).filter(([url]) => !url.endsWith("/users")),
    );
    const unnamed = await run(["recon"], { fetch: fakeFetch(withoutUsers) });
    assert.equal(unnamed.code, 0);
    assert.match(unnamed.text, /^Confirmed · roster 3 · round 1$/m);
  });

  it("calls a later game a consolation game once the roster has lost", async () => {
    const later = { r: 2, m: 7, t1: 3, t2: 6 };
    // Roster 3, the opponent, lost its own first game too.
    const other = { r: 1, m: 2, t1: 3, t2: 4, w: 4, l: 3 };
    const lost = await run(["recon", "--round", "2"], {
      fetch: fakeFetch(
        reconRoutes([{ r: 1, m: 1, t1: 6, t2: 2, w: 2, l: 6 }, other, later]),
      ),
    });
    assert.equal(lost.code, 0);
    assert.doesNotMatch(lost.text, /Confirmed/);
    assert.match(
      lost.text,
      /^Consolation game · roster 3 \(Example Cats\) · round 2$/m,
    );
    assert.match(lost.text, /lost in round 1/);
    const won = await run(["recon", "--round", "2"], {
      fetch: fakeFetch(
        reconRoutes([
          { r: 1, m: 1, t1: 6, t2: 2, w: 6, l: 2 },
          { ...other, w: 3, l: 4 },
          later,
        ]),
      ),
    });
    assert.match(
      won.text,
      /^Confirmed · roster 3 \(Example Cats\) · round 2$/m,
    );
    // Results still blank, but Sleeper says both sides come from a loss.
    const drawn = await run(["recon", "--round", "2"], {
      fetch: fakeFetch(
        reconRoutes([
          { r: 1, m: 1, t1: 6, t2: 2 },
          { r: 1, m: 2, t1: 3, t2: 4 },
          { ...later, t1_from: { l: 2 }, t2_from: { l: 1 } },
        ]),
      ),
    });
    assert.doesNotMatch(drawn.text, /Confirmed/);
    // Two recorded winners, with sources that are not match numbers: an odd
    // field type is not proof that either was eliminated.
    for (const source of [{ l: false }, { l: {} }, "pending"]) {
      const odd = await run(["recon", "--round", "2"], {
        fetch: fakeFetch(
          reconRoutes([
            { r: 1, m: 1, t1: 6, t2: 2, w: 6, l: 2 },
            { ...other, w: 3, l: 4 },
            { ...later, t1_from: source, t2_from: source },
          ]),
        ),
      });
      assert.equal(odd.code, 0);
      assert.match(odd.text, /^Opponent unavailable/);
      assert.doesNotMatch(odd.text, /Confirmed|Consolation/);
    }
    assert.match(drawn.text, /^Consolation game · roster 3 \(Example Cats\)/m);
  });

  it("never confirms a later game when an earlier loss is unclear", async () => {
    const later = { r: 2, m: 7, t1: 3, t2: 6 };
    // Only the winner is recorded: still a loss for roster 6, and for 3.
    const winnerOnly = await run(["recon", "--round", "2"], {
      fetch: fakeFetch(
        reconRoutes([
          { r: 1, m: 1, t1: 6, t2: 2, w: 2, l: null },
          { r: 1, m: 2, t1: 3, t2: 4, w: 4, l: null },
          later,
        ]),
      ),
    });
    assert.match(
      winnerOnly.text,
      /^Consolation game · roster 3 \(Example Cats\)/m,
    );
    // The lost game's round cannot be read: decline.
    for (const r of ["1", null]) {
      const result = await run(["recon", "--round", "2"], {
        fetch: fakeFetch(
          reconRoutes([{ r, m: 1, t1: 6, t2: 2, w: 2, l: 6 }, later]),
        ),
      });
      assert.equal(result.code, 0);
      assert.match(result.text, /^Opponent unavailable/);
      assert.doesNotMatch(result.text, /Confirmed|Consolation/);
    }
  });

  it("projects standard seeding once complete, exposes the PF margin, and makes no matchups or market reads", async () => {
    const fetch = fakeFetch(reconRoutes([], { type: 0 })); // PPR redraft; no value or draft data.
    const result = await run(["recon"], { fetch });
    assert.equal(result.code, 0);
    assert.match(
      result.text,
      /Projected · No. 6 vs No. 3 roster 3 \(Example Cats\)/,
    );
    assert.match(result.text, /7–7; 1.00 PF ahead of roster 7/);
    assert.deepEqual(
      new Set(fetch.calls),
      new Set([
        SLEEPER,
        `${SLEEPER}/rosters`,
        `${SLEEPER}/users`,
        `${SLEEPER}/winners_bracket`,
      ]),
    );
  });

  it("does not guess with pending bracket slots, placement rows, incomplete play, or unsupported settings or ties", async () => {
    for (const fixture of [
      reconRoutes([{ r: 1, m: 1, t1: 6, t2: null, t2_from: { w: 2 } }]),
      reconRoutes([{ r: 1, m: 1, t1: 6, t2: 2, p: 3 }]),
      reconRoutes([], { complete: false }),
      reconRoutes([], { divisions: 2 }),
      reconRoutes([], { exactTie: true }),
    ]) {
      const result = await run(["recon"], { fetch: fakeFetch(fixture) });
      assert.equal(result.code, 0);
      assert.match(result.text, /^Opponent unavailable/);
    }
  });

  it("declines, and does not fail, when standings or settings are unreadable", async () => {
    const base = reconRoutes([]);
    const rosters = base[`${SLEEPER}/rosters`];
    const league = base[SLEEPER];
    for (const fixture of [
      {
        ...base,
        [`${SLEEPER}/rosters`]: rosters.map((roster) =>
          roster.roster_id === 4
            ? {
                ...roster,
                settings: { ...roster.settings, fpts_decimal: null },
              }
            : roster,
        ),
      },
      {
        ...base,
        [`${SLEEPER}/rosters`]: rosters.map((roster) =>
          roster.roster_id === 4 ? { ...roster, settings: "pending" } : roster,
        ),
      },
      {
        ...base,
        [SLEEPER]: {
          ...league,
          settings: { ...league.settings, divisions: "2" },
        },
      },
    ]) {
      const result = await run(["recon"], { fetch: fakeFetch(fixture) });
      assert.equal(result.code, 0);
      assert.match(result.text, /^Opponent unavailable/);
    }
  });

  it("uses only a proven final regular week, overlays its scores once, and shows a seed flip", async () => {
    const state = "https://api.sleeper.app/v1/state/nfl";
    const matchup = `${SLEEPER}/matchups/14`;
    const scores = Array.from({ length: 8 }, (_, i) => ({
      roster_id: i + 1,
      matchup_id: Math.min(i + 1, 8 - i),
      points: 110 - i,
      custom_points: i === 7 ? 0 : null,
    }));
    const live = fakeFetch({
      ...reconRoutes([], { complete: false }),
      [state]: { season_type: "regular", season: "2026", week: 14, leg: 14 },
      [matchup]: scores,
    });
    const result = await run(["recon"], { fetch: live });
    assert.equal(result.code, 0);
    assert.match(
      result.text,
      /Projected · No. 6 vs No. 3 roster 3 \(Example Cats\)/,
    );
    assert.match(result.text, /Final regular-season week, as scored now/);
    assert.match(
      result.text,
      /remaining players not checked\): if the score for .+ rises by [\d.]+ points/,
    );
    assert.ok(live.calls.includes(matchup));
    for (const fetch of [
      fakeFetch({
        ...reconRoutes([], { complete: false }),
        [state]: { season_type: "regular", season: "2026", week: 15, leg: 15 },
      }),
      fakeFetch({
        ...reconRoutes([], { complete: false }),
        [state]: { season_type: "regular", season: "2026", week: 14, leg: 14 },
        [matchup]: scores.slice(1),
      }),
    ]) {
      const unavailable = await run(["recon"], { fetch });
      assert.match(unavailable.text, /^Opponent unavailable/);
      assert.ok(!fetch.calls.includes(`${SLEEPER}/matchups/15`));
    }
    const rolled = fakeFetch(reconRoutes([]));
    const finished = await run(["recon"], { fetch: rolled });
    assert.doesNotMatch(finished.text, /as scored now/);
    assert.ok(!rolled.calls.includes(state));
  });

  // SYNTHETIC values in the shapes Sleeper sends during the playoffs.
  const withLeague = (
    base: ReturnType<typeof reconRoutes>,
    status: string,
  ) => ({ ...base, [SLEEPER]: { ...base[SLEEPER], status } });
  const withRosterDivisions = (base: ReturnType<typeof reconRoutes>) => ({
    ...base,
    [`${SLEEPER}/rosters`]: base[`${SLEEPER}/rosters`].map((roster, i) => ({
      ...roster,
      settings: { ...roster.settings, division: (i % 2) + 1 },
    })),
  });

  it("confirms a bracket matchup once Sleeper marks the league post_season", async () => {
    const bracket = [
      { r: 1, m: 1, t1: 3, t2: 6, w: null, l: null },
      {
        r: 2,
        m: 5,
        t1: null,
        t2: null,
        t1_from: { w: 1 },
        t2_from: { w: 2 },
        w: null,
        l: null,
      },
    ];
    const result = await run(["recon"], {
      fetch: fakeFetch(withLeague(reconRoutes(bracket), "post_season")),
    });
    assert.equal(result.code, 0);
    assert.match(
      result.text,
      /^Confirmed · roster 3 \(Example Cats\) · round 1$/m,
    );
    // The status alone is not enough: every result must still be in.
    const short = await run(["recon"], {
      fetch: fakeFetch(
        withLeague(reconRoutes(bracket, { complete: false }), "post_season"),
      ),
    });
    assert.match(short.text, /^Opponent unavailable/);
  });

  it("projects from finished standings when a post_season league has no bracket yet", async () => {
    const result = await run(["recon"], {
      fetch: fakeFetch(withLeague(reconRoutes([]), "post_season")),
    });
    assert.match(result.text, /^Projected · No. 6 vs No. 3 roster 3/m);
  });

  it("ignores leftover roster divisions only when the league says it has none", async () => {
    const projected = await run(["recon"], {
      fetch: fakeFetch(withRosterDivisions(reconRoutes([]))),
    });
    assert.match(projected.text, /^Projected · No. 6 vs No. 3 roster 3/m);
    // The live final week is recognised too, so its state is read.
    const live = fakeFetch({
      ...withRosterDivisions(reconRoutes([], { complete: false })),
      "https://api.sleeper.app/v1/state/nfl": {
        season_type: "regular",
        season: "2026",
        week: 14,
        leg: 14,
      },
      [`${SLEEPER}/matchups/14`]: Array.from({ length: 8 }, (_, i) => ({
        roster_id: i + 1,
        matchup_id: Math.min(i + 1, 8 - i),
        points: 110 - i,
      })),
    });
    const overlaid = await run(["recon"], { fetch: live });
    assert.match(overlaid.text, /Final regular-season week, as scored now/);
    // No league-level count: the roster divisions may be real, so decline.
    const unknown = await run(["recon"], {
      fetch: fakeFetch(
        withRosterDivisions(reconRoutes([], { divisions: null })),
      ),
    });
    assert.match(unknown.text, /^Opponent unavailable/);
  });

  it("leaves duplicate opponent bracket rows and later-round projections unresolved", async () => {
    for (const [args, fixture] of [
      [
        ["recon"],
        reconRoutes([
          { r: 1, m: 1, t1: 6, t2: 2 },
          { r: 1, m: 2, t1: 2, t2: 8 },
        ]),
      ],
      [["recon", "--round", "2"], reconRoutes([], { complete: false })],
    ] as const) {
      const fetch = fakeFetch(fixture);
      const result = await run(args, { fetch });
      assert.match(result.text, /^Opponent unavailable/);
      assert.ok(!fetch.calls.includes("https://api.sleeper.app/v1/state/nfl"));
    }
  });
});

describe("evaluate --json", () => {
  const trade = [
    "evaluate",
    "--give",
    "Bravo Catcher",
    "--get",
    "alpha runner, 2027 1st",
  ];

  const scored = () => fakeFetch({ ...routes(), ...matchupRoutes() });

  async function answered(
    args: readonly string[],
    options: Parameters<typeof run>[1] = {},
  ) {
    const { code, text } = await run([...args, "--json"], {
      fetch: scored(),
      ...options,
    });
    assert.equal(text.split("\n").length, 1, text);
    return { code, body: JSON.parse(text) as AnswerEnvelope };
  }

  /** A workspace whose config and offer snapshot are the ones given. */
  function inbox(offers: readonly unknown[], retrievedAt: string) {
    const { dir, env } = workspace();
    mkdirSync(join(dir, "sleeper"));
    writeFileSync(
      join(dir, "sleeper", "latest.json"),
      JSON.stringify({
        leagueId: LEAGUE,
        userId: USER,
        myRosterId: 6,
        retrievedAt,
        possiblyTruncated: false,
        warnings: ["Public player data may be cached."],
        offers,
      }),
    );
    return { dir, env };
  }

  const offer = (transactionId: string) => ({
    transactionId,
    direction: "incoming",
    partner: "Manager A",
    participantRosterIds: [6, 2],
    warnings: ["Synthetic offer warning."],
    unresolvedFaab: [],
    sends: [
      {
        kind: "player",
        label: "Bravo Catcher",
        playerId: "102",
        senderRosterId: 6,
        recipientRosterId: 2,
      },
    ],
    receives: [
      {
        kind: "player",
        label: "Alpha Runner",
        playerId: "101",
        senderRosterId: 2,
        recipientRosterId: 6,
      },
    ],
  });

  it("prints one JSON answer for a hand-entered trade", async () => {
    const { code, body } = await answered(trade);
    assert.equal(code, 0);
    assert.equal(body.version, 1);
    assert.equal(body.evaluatedAt, "2026-11-19T12:00:00.000Z");
    assert.equal(body.snapshot, null);
    assert.deepEqual(body.problems, []);
    assert.deepEqual(body.notes, [ATTRIBUTION]);
    assert.equal(body.answers.length, 1);
    const [answer] = body.answers;
    assert.ok(answer);
    assert.equal(answer.offer, null);
    assert.equal(answer.ownership.status, "verified");
    assert.deepEqual(
      answer.ownership.assets.map((a) => [a.side, a.currentOwnerRosterId]),
      [
        ["give", 6],
        ["get", 2],
        ["get", 2],
      ],
    );
    assert.equal(answer.weeklyPoints.status, "ok");
    assert.ok(answer.report.some((line) => line.startsWith("Verdict: ")));
  });

  it("prints every readable offer and lists the rest as problems", async () => {
    const { env } = inbox(
      [
        offer("71"),
        { ...offer("72"), direction: "outgoing" },
        { ...offer("73"), participantRosterIds: [6, 2, 3] },
        offer("74"),
        offer("74"),
        { transactionId: "75" },
        {},
      ],
      "2026-10-01T12:00:00Z",
    );
    const { code, body } = await answered(["evaluate", "--offers"], { env });
    assert.equal(code, 0);
    assert.deepEqual(
      body.answers.map((a) => [a.offer?.id, a.offer?.direction]),
      [
        ["71", "incoming"],
        ["72", "outgoing"],
      ],
    );
    assert.deepEqual(
      body.problems.map((p) => p.offerId),
      ["75", "unknown", "73", "74"],
    );
    assert.equal(body.snapshot?.total, 7);
    assert.match(body.snapshot.warnings.join("\n"), /stale/);
    assert.match(body.snapshot.warnings.join("\n"), /2 malformed/);
    assert.ok(
      body.snapshot.warnings.includes("Public player data may be cached."),
    );
    const caveats = body.answers[0]?.caveats.join("\n") ?? "";
    assert.match(caveats, /Synthetic offer warning\./);
    assert.match(caveats, /stale/);
    assert.equal(body.answers[0]?.market.direction, "withheld");

    const one = await answered(["evaluate", "--offer", "72"], { env });
    assert.deepEqual(
      one.body.answers.map((a) => a.offer?.id),
      ["72"],
    );
    assert.deepEqual(
      one.body.problems.map((p) => p.offerId),
      [],
    );
  });

  it("reports a requested offer that is malformed, not missing", async () => {
    const { env } = inbox(
      [offer("71"), { transactionId: "75" }],
      "2026-11-19T11:00:00Z",
    );
    const { code, body } = await answered(["evaluate", "--offer", "75"], {
      env,
    });
    assert.equal(code, 0);
    assert.deepEqual(body.answers, []);
    assert.deepEqual(body.problems, [
      { offerId: "75", reason: "Malformed offer row. Refresh the reader." },
    ]);
    assert.deepEqual(await run(["evaluate", "--offer", "75"], { env }), {
      code: 1,
      text: [
        "2 offer(s) from the snapshot read at 2026-11-19T11:00:00Z. Re-run the reader for current offers.",
        "Skipped 1 malformed offer(s). Refresh the reader.",
        "Warning: Public player data may be cached.",
        "Requested offer was not found in the snapshot.",
      ].join("\n"),
    });

    const recording = await run(
      [
        "evaluate",
        "--offer",
        "75",
        "--record",
        "75",
        "--decision",
        "pass",
        "--reason",
        "Synthetic.",
        "--json",
      ],
      { env, fetch: scored() },
    );
    assert.equal(recording.code, 1);
    assert.match(recording.text, /^\{"version":1,"error":/);
  });

  it("says which cut players the totals include", async () => {
    const all = routes();
    const rostered = {
      ...all,
      [`${SLEEPER}/rosters`]: all[`${SLEEPER}/rosters`].map((r) =>
        r.roster_id === 6 ? { ...r, players: ["102", "104"] } : r,
      ),
    };
    // The cut player needs games, or there are no weekly points to speak of.
    const weeks = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        `${SLEEPER}/matchups/${String(i + 1)}`,
        [{ roster_id: 6, players_points: { "101": 18, "102": 12, "104": 9 } }],
      ]),
    );
    const command = [...trade, "--cut", "Delta Thrower"];
    const { body } = await answered(command, {
      fetch: fakeFetch({ ...rostered, ...matchupRoutes(), ...weeks }),
    });
    const [answer] = body.answers;
    assert.equal(answer?.market.give, 10_000);
    assert.equal(answer.weeklyPoints.status, "ok");
    assert.ok(
      answer.caveats.includes(
        "Includes cutting Delta Thrower: the give total, margin and weekly points count each cut as given up.",
      ),
    );
    const unlisted = await answered([...trade, "--cut", "player:999"], {
      fetch: fakeFetch({
        ...all,
        ...matchupRoutes(),
        [`${SLEEPER}/rosters`]: all[`${SLEEPER}/rosters`].map((r) =>
          r.roster_id === 6 ? { ...r, players: ["102", "999"] } : r,
        ),
      }),
    });
    assert.match(
      unlisted.body.answers[0]?.caveats.join("\n") ?? "",
      /^Includes cutting player:999: /m,
    );
    const uncut = (await answered(trade)).body.answers[0];
    assert.doesNotMatch(uncut?.caveats.join("\n") ?? "", /cutting/);
    const gameless = await answered(command, {
      fetch: fakeFetch({ ...rostered, ...matchupRoutes() }),
    });
    assert.equal(gameless.body.answers[0]?.weeklyPoints.status, "unavailable");
    assert.ok(
      gameless.body.answers[0].caveats.includes(
        "Includes cutting Delta Thrower: the give total and margin count each cut as given up.",
      ),
    );
  });

  it("keeps competing offers, revisit notices and saved decisions", async () => {
    const quiet = { warnings: [], consenterRosterIds: [2] };
    const { dir, env } = inbox(
      [
        { ...offer("71"), ...quiet },
        { ...offer("72"), ...quiet },
        {
          ...offer("73"),
          ...quiet,
          direction: "outgoing",
          consenterRosterIds: [6],
        },
      ],
      "2026-11-19T11:00:00Z",
    );
    env.DYNASTY_GM_JOURNAL_DIR = join(dir, "journal");
    const { body } = await answered(
      [
        "evaluate",
        "--offers",
        "--record",
        "71",
        "--decision",
        "pass",
        "--reason",
        "Keep WR depth.",
      ],
      { env },
    );
    const notes = body.notes.join("\n");
    assert.match(notes, /Competing incoming offers/);
    assert.match(notes, /Revisit outgoing offer 73/);
    assert.equal(body.recorded?.status, "saved");
    assert.doesNotMatch(notes, /Saved decision|Already recorded/);
    assert.ok(body.notes.includes(ATTRIBUTION));
  });

  it("matches the text verdict", async () => {
    const text = (await run(trade, { fetch: scored() })).text;
    const market = (await answered(trade)).body.answers[0]?.market;
    assert.ok(market);
    assert.equal(market.direction, "strong_accept");
    assert.match(text, /^Verdict: Strong accept \(\+40% at market value\)$/m);
    assert.equal(Math.round(market.margin * 100), 40);
    assert.equal(market.give, 6000);
    assert.equal(market.asOf, "2026-11-13");
  });

  it("still answers when matchups cannot be read", async () => {
    const { code, body } = await answered(trade, {
      fetch: fakeFetch(routes()),
    });
    assert.equal(code, 0);
    const [answer] = body.answers;
    assert.equal(answer?.market.direction, "strong_accept");
    assert.deepEqual(answer.weeklyPoints, {
      status: "unavailable",
      reason: "Weekly matchups could not be read. Retry later.",
      missing: [],
    });
  });

  it("warns when the league season is complete", async () => {
    const all = routes();
    const { body } = await answered(trade, {
      fetch: fakeFetch({
        ...all,
        ...matchupRoutes(),
        [SLEEPER]: { ...all[SLEEPER], status: "complete" },
      }),
    });
    assert.ok(
      body.answers[0]?.caveats.includes(
        "This league season is complete. If Sleeper has created next season's league, update leagueId before trusting ownership.",
      ),
    );
  });

  it("adds rule notes for this season and later, not earlier", async () => {
    const { dir, env } = workspace();
    writeFileSync(
      join(dir, "league.json"),
      JSON.stringify({
        leagueId: LEAGUE,
        userId: USER,
        account: "manager_l",
        ruleNotes: [
          { season: 2025, note: "Old synthetic rule." },
          { season: 2026, note: "Current synthetic rule." },
          { season: 2027, note: "Next synthetic rule." },
        ],
      }),
    );
    const { body } = await answered(trade, { env });
    const caveats = body.answers[0]?.caveats.join("\n") ?? "";
    assert.match(caveats, /Current synthetic rule\./);
    assert.match(caveats, /Next synthetic rule\./);
    assert.doesNotMatch(caveats, /Old synthetic rule/);
  });

  it("prints a JSON error and exits 1", async () => {
    for (const [args, message] of [
      [["evaluate"], /^Give both --give and --get, or use --offers\.$/],
      [
        ["evaluate", "--give", "Bravo Catcher"],
        /^Give both --give and --get, or use --offers\.$/,
      ],
      [["evaluate", "--bogus"], /Unknown option '--bogus'/],
      [["evaluate", "--offers"], /No readable offer snapshot/],
      [["recon"], /Incompatible options/],
      [["backtest"], /Incompatible options/],
      [["prices"], /Incompatible options/],
      [["nonsense"], /Unknown command/],
    ] as const) {
      const { code, text } = await run([...args, "--json"]);
      assert.equal(code, 1, args.join(" "));
      assert.equal(text.split("\n").length, 1);
      const body = JSON.parse(text) as { version: number; error: string };
      assert.equal(body.version, 1);
      assert.match(body.error, message);
    }
    assert.match((await run(["evaluate", "--json", "--help"])).text, /^Usage:/);
    assert.match(
      (await run(["evaluate"])).text,
      /^Give both --give and --get, or use --offers\.\n\nUsage:/,
    );
  });

  it("says the value cache could not be written instead of crashing", async () => {
    const { dir, env } = workspace();
    // A file where the cache folder belongs.
    writeFileSync(join(dir, "values"), "");
    const trade = ["--give", "Bravo Catcher", "--get", "Alpha Runner"];
    const { code, text } = await run(["evaluate", ...trade, "--json"], { env });
    assert.equal(code, 1);
    const body = JSON.parse(text) as { version: number; error: string };
    assert.equal(body.version, 1);
    assert.match(body.error, /value cache could not be written \(E[A-Z]+\)/);
    assert.ok(!body.error.includes(dir));
  });

  /** SYNTHETIC saved prices that passed, one day before the test clock. */
  function savePrices(dir: string): void {
    const categories = Object.fromEntries(
      CATEGORIES.map((c) => {
        const factor = c === "RB" ? 1.2 : 1;
        return [c, { factor, low: factor, high: factor, trades: 80 }];
      }),
    ) as LeaguePrices["categories"];
    saveLeaguePrices(join(dir, "league-prices.json"), {
      version: 1,
      producedAt: "2026-11-18T12:00:00.000Z",
      scope: trackRecordScope(LEAGUE),
      format: "1qb",
      trades: 200,
      passed: true,
      improvement: { mean: 0.1, low: 0.05, high: 0.15 },
      unfactoredGap: 0.3,
      categories,
      atLimit: [],
    });
  }

  it("adds the saved league price without moving the market answer", async () => {
    const { dir, env } = workspace();
    const before = (await answered(trade, { env })).body.answers[0];
    assert.equal(before?.leaguePrice.status, "unavailable");
    const text = await run(trade, { env });

    savePrices(dir);
    const after = (await answered(trade, { env })).body.answers[0];
    assert.ok(after?.leaguePrice.status === "ok");
    assert.equal(after.leaguePrice.give, before.market.give);
    assert.ok(after.leaguePrice.get > before.market.get);
    assert.deepEqual(after.market, before.market);
    assert.deepEqual(after.report, before.report);
    assert.deepEqual(await run(trade, { env }), text);

    writeFileSync(join(dir, "league-prices.json"), "{");
    const broken = (await answered(trade, { env })).body.answers[0];
    assert.deepEqual(broken, before);
  });

  it("gives each observed offer the league price", async () => {
    const { dir, env } = inbox(
      [offer("71"), offer("72")],
      "2026-11-19T11:00:00Z",
    );
    savePrices(dir);
    const { body } = await answered(["evaluate", "--offers"], { env });
    assert.deepEqual(
      body.answers.map((a) => a.leaguePrice.status),
      ["ok", "ok"],
    );
  });

  it("reads no matchups without --json", async () => {
    const { env } = inbox([offer("71")], "2026-11-19T11:00:00Z");
    for (const args of [trade, ["evaluate", "--offers"]]) {
      const fetch = scored();
      const { code, text } = await run(args, { env, fetch });
      assert.equal(code, 0, text);
      assert.match(text, /Alpha Runner/);
      assert.ok(!fetch.calls.some((url) => url.includes("/matchups/")));
      assert.ok(!fetch.calls.some((url) => url.includes("/state/nfl")));
    }
  });

  const because = (reason: string, decision = "pass") => [
    "--decision",
    decision,
    "--reason",
    reason,
  ];
  const kept = because("Keep WR depth.");

  function journalled(space = workspace()) {
    space.env.DYNASTY_GM_JOURNAL_DIR = join(space.dir, "journal");
    return space;
  }

  interface Saved {
    offerId: string;
    observedAt: string | null;
    retrievedAt?: string;
    decidedAt: string;
    assessment: { status: string; cuts: string[] };
    sides: { rosterId: number }[];
    rosterEvidence: { retrievedAt: string; rosters: unknown[] };
    offerEvidence: Record<string, unknown>;
  }

  /** Every record in a workspace's journal, oldest first. */
  function records(dir: string): Saved[] {
    const journal = join(dir, "journal");
    if (!existsSync(journal)) return [];
    return readdirSync(journal, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".json"))
      .map(
        (name) =>
          (
            JSON.parse(readFileSync(join(journal, name), "utf8")) as {
              record: Saved;
            }
          ).record,
      )
      .sort((a, b) => a.decidedAt.localeCompare(b.decidedAt));
  }

  it("reports recorded as null when no recording was asked for", async () => {
    const { env } = inbox([offer("71")], "2026-11-19T11:00:00Z");
    assert.equal((await answered(trade)).body.recorded, null);
    assert.equal(
      (await answered(["evaluate", "--offers"], { env })).body.recorded,
      null,
    );
  });

  it("saves a hand-entered trade with the answer it printed", async () => {
    const { dir, env } = journalled();
    const { code, body } = await answered([...trade, ...kept], { env });
    assert.equal(code, 0);
    assert.ok(body.recorded?.status === "saved");
    assert.match(body.recorded.id, /^[0-9a-f]{64}$/);
    assert.deepEqual(body.notes, [ATTRIBUTION]);
    const [saved] = records(dir);
    assert.ok(saved);
    assert.equal(saved.offerId, "manual-2026-11-19");
    assert.equal(saved.observedAt, null);
    assert.equal(saved.retrievedAt, undefined);
    assert.equal(saved.decidedAt, "2026-11-19T12:00:00.000Z");
    const { history, ...answer } = body.answers[0] ?? {};
    assert.equal(history?.status, "ok");
    assert.deepEqual(saved.offerEvidence.answer, answer);
    assert.deepEqual(Object.keys(saved.offerEvidence).sort(), [
      "answer",
      "assessment",
      "priceStatus",
      "sensitivity",
      "source",
    ]);
    assert.equal(saved.offerEvidence.source, "hand-entered");
    assert.equal(saved.offerEvidence.assessment, "strong_accept");
    assert.equal(saved.rosterEvidence.retrievedAt, saved.decidedAt);
    assert.equal(saved.rosterEvidence.rosters.length, 6);

    const review = await run(["review", "--roster", "6"], { env });
    assert.equal(review.code, 0, review.text);
    assert.match(review.text, /Offer manual-2026-11-19 /);
    assert.match(review.text, /Reason: Keep WR depth\./);
  });

  it("records a hand-entered trade in text without changing the report", async () => {
    const { dir, env } = journalled();
    const plain = await run(trade, { env });
    const first = await run([...trade, ...kept], { env });
    assert.equal(first.code, 0, first.text);
    assert.equal(
      first.text,
      plain.text.replace(
        ATTRIBUTION,
        "Saved decision to your private journal.\n" + ATTRIBUTION,
      ),
    );
    const again = await run([...trade, ...kept], { env });
    assert.equal(again.code, 0);
    assert.match(again.text, /^Already recorded this decision\.$/m);
    assert.equal(records(dir).length, 1);
    assert.equal(records(dir)[0]?.offerEvidence.answer, undefined);
  });

  it("reports a repeat as already recorded and a new reason as a failure", async () => {
    const { dir, env } = journalled();
    const first = (await answered([...trade, ...kept], { env })).body;
    assert.ok(first.recorded?.status === "saved");
    const again = await answered([...trade, ...kept], {
      env,
      now: "2026-11-19T23:59:00Z",
    });
    assert.equal(again.code, 0);
    assert.deepEqual(again.body.recorded, {
      status: "already",
      id: first.recorded.id,
    });
    const changed = [...trade, ...because("A different reason.")];
    const conflict = await answered(changed, { env });
    assert.equal(conflict.code, 1);
    assert.deepEqual(conflict.body.recorded, {
      status: "failed",
      reason: "Conflicting reason for an existing immutable decision.",
    });
    // The first run's decision is history by now. Nothing else changed.
    const [before] = first.answers;
    const [after] = conflict.body.answers;
    assert.ok(before && after);
    assert.equal(after.history.decisions[0]?.reason, "Keep WR depth.");
    assert.deepEqual({ ...after, history: before.history }, before);
    const text = await run(changed, { env });
    assert.equal(text.code, 1);
    assert.match(text.text, /^Conflicting reason for an existing/m);
    assert.doesNotMatch(text.text, /Saved decision|Already recorded/);
    assert.equal(records(dir).length, 1);
  });

  it("saves the same hand-entered trade again on a later day", async () => {
    const { dir, env } = journalled();
    await run([...trade, ...kept], { env });
    const later = await answered([...trade, ...because("Second look.")], {
      env,
      now: "2026-11-20T00:30:00Z",
    });
    assert.equal(later.code, 0);
    assert.equal(later.body.recorded?.status, "saved");
    assert.deepEqual(
      records(dir).map((r) => r.offerId),
      ["manual-2026-11-19", "manual-2026-11-20"],
    );
  });

  it("files a hand-entered decision under the local day, not the UTC one", async () => {
    const second = [...trade, ...because("Second look.")];
    process.env.TZ = "America/Denver";
    try {
      // The evening of the 18th and the morning of the 19th, one UTC date.
      const { dir, env } = journalled();
      const evening = "2026-11-19T01:30:00Z";
      await answered([...trade, ...kept], { env, now: evening });
      const next = await answered(second, { env, now: "2026-11-19T15:00:00Z" });
      assert.equal(next.code, 0);
      assert.equal(next.body.recorded?.status, "saved");
      assert.deepEqual(
        records(dir).map((r) => [r.offerId, r.decidedAt]),
        [
          ["manual-2026-11-18", "2026-11-19T01:30:00.000Z"],
          ["manual-2026-11-19", "2026-11-19T15:00:00.000Z"],
        ],
      );

      // One local day is one record, though UTC midnight falls inside it.
      const same = journalled();
      const noon = "2026-11-18T19:00:00Z";
      await answered([...trade, ...kept], { env: same.env, now: noon });
      const again = await answered([...trade, ...kept], {
        env: same.env,
        now: evening,
      });
      assert.equal(again.body.recorded?.status, "already");
    } finally {
      process.env.TZ = "UTC";
    }
  });

  it("gives a sketch its own reason for no verdict", async () => {
    const terms = /Resolve the offer terms or ownership/;
    const sketch = await answered([...trade, "--hypothetical"]);
    const [answer] = sketch.body.answers;
    assert.equal(answer?.ownership.status, "verified");
    assert.equal(answer.market.direction, "withheld");
    const caveats = answer.caveats.join("\n");
    assert.match(
      caveats,
      /^Verdict withheld: --hypothetical marks this trade as a sketch, and a sketch gets no verdict\.$/m,
    );
    assert.doesNotMatch(caveats, terms);
    // The text report keeps its wording.
    const text = await run([...trade, "--hypothetical"]);
    assert.match(text.text, terms);
    // A sketch that also has an ownership problem still says so.
    const backwards = [
      "evaluate",
      "--give",
      "Alpha Runner",
      "--get",
      "Bravo Catcher",
      "--with",
      "2",
      "--hypothetical",
    ];
    const impossible = (await answered(backwards)).body.answers[0];
    assert.equal(impossible?.ownership.status, "impossible");
    assert.match(impossible.caveats.join("\n"), /as a sketch/);
    assert.match(impossible.caveats.join("\n"), terms);
  });

  it("refuses to record a trade whose ownership is not verified", async () => {
    const all = routes();
    // The other roster cannot be read, so its player's owner is unknown.
    const unreadable = fakeFetch({
      ...all,
      ...matchupRoutes(),
      [`${SLEEPER}/rosters`]: all[`${SLEEPER}/rosters`].map((r) =>
        r.roster_id === 2 ? { ...r, players: null } : r,
      ),
    });
    const players = [
      "evaluate",
      "--give",
      "Bravo Catcher",
      "--get",
      "Alpha Runner",
      "--with",
      "2",
    ];
    const backwards = [
      "evaluate",
      "--give",
      "Alpha Runner",
      "--get",
      "Bravo Catcher",
      "--with",
      "2",
    ];
    for (const [args, fetch, status] of [
      [players, unreadable, "hypothetical"],
      [backwards, scored(), "impossible"],
    ] as const) {
      const { dir, env } = journalled();
      const command = [...args, ...kept];
      const { code, body } = await answered(command, { env, fetch });
      assert.equal(code, 1);
      assert.equal(body.answers[0]?.ownership.status, status);
      assert.ok(body.recorded?.status === "failed");
      assert.equal(
        body.recorded.reason,
        "Did not record: ownership is not verified. " +
          body.answers[0].ownership.reasons.join(" "),
      );
      const text = await run(command, { env, fetch });
      assert.equal(text.code, 1);
      assert.match(text.text, /^Did not record: /m);
      assert.deepEqual(records(dir), []);
    }
  });

  it("combines --with and --cut with a recorded decision", async () => {
    const all = routes();
    const { dir, env } = journalled();
    const { code, body } = await answered(
      [...trade, "--with", "2", "--cut", "Delta Thrower", ...kept],
      {
        env,
        fetch: fakeFetch({
          ...all,
          ...matchupRoutes(),
          [`${SLEEPER}/rosters`]: all[`${SLEEPER}/rosters`].map((r) =>
            r.roster_id === 6 ? { ...r, players: ["102", "104"] } : r,
          ),
        }),
      },
    );
    assert.equal(code, 0);
    assert.equal(body.recorded?.status, "saved");
    assert.deepEqual(records(dir)[0]?.assessment.cuts, ["104"]);
    assert.deepEqual(
      records(dir)[0]?.sides.map((s) => s.rosterId),
      [2, 6],
    );
  });

  it("keeps the answers when the journal cannot be written", async () => {
    const hand = workspace();
    const observed = inbox(
      [{ ...offer("71"), warnings: [], consenterRosterIds: [2] }],
      "2026-11-19T11:00:00Z",
    );
    for (const [space, args] of [
      [hand, [...trade, ...kept]],
      [observed, ["evaluate", "--offers", "--record", "71", ...kept]],
    ] as const) {
      // A group-readable journal is refused before anything is written.
      space.env.DYNASTY_GM_JOURNAL_DIR = join(space.dir, "journal");
      mkdirSync(space.env.DYNASTY_GM_JOURNAL_DIR, { mode: 0o755 });
      chmodSync(space.env.DYNASTY_GM_JOURNAL_DIR, 0o755);
      const { code, body } = await answered(args, { env: space.env });
      assert.equal(code, 1);
      assert.equal(body.answers.length, 1);
      assert.ok(body.recorded?.status === "failed");
      assert.match(body.recorded.reason, /permissions/);
      assert.doesNotMatch(body.notes.join("\n"), /Saved decision/);
      const text = await run(args, { env: space.env });
      assert.equal(text.code, 1);
      assert.match(text.text, /permissions/);
      assert.doesNotMatch(text.text, /Saved decision/);
      assert.deepEqual(records(space.dir), []);
    }
  });

  it("stores the printed answer with an observed offer only under --json", async () => {
    const quiet = { ...offer("71"), warnings: [], consenterRosterIds: [2] };
    const record = ["evaluate", "--offers", "--record", "71", ...kept];
    const keys = [
      "alternatives",
      "assessment",
      "offer",
      "priceStatus",
      "sensitivity",
      "snapshotRetrievedAt",
      "truncated",
      "warningCount",
    ];

    const plain = journalled(inbox([quiet], "2026-11-19T11:00:00Z"));
    assert.equal((await run(record, { env: plain.env })).code, 0);
    assert.deepEqual(
      Object.keys(records(plain.dir)[0]?.offerEvidence ?? {}).sort(),
      keys,
    );

    const json = journalled(inbox([quiet], "2026-11-19T11:00:00Z"));
    const first = await answered(record, { env: json.env });
    assert.ok(first.body.recorded?.status === "saved");
    const { history, ...answer } = first.body.answers[0] ?? {};
    assert.equal(history?.status, "ok");
    assert.deepEqual(records(json.dir)[0]?.offerEvidence.answer, answer);
    assert.deepEqual(
      Object.keys(records(json.dir)[0]?.offerEvidence ?? {}).sort(),
      [...keys, "answer"].sort(),
    );
    const again = await answered(record, { env: json.env });
    assert.equal(again.code, 0);
    assert.deepEqual(again.body.recorded, {
      status: "already",
      id: first.body.recorded.id,
    });

    const conflict = await answered(
      ["evaluate", "--offers", "--record", "71", ...because("Other.")],
      { env: json.env },
    );
    assert.equal(conflict.code, 1);
    assert.equal(conflict.body.answers.length, 1);
    assert.equal(conflict.body.recorded?.status, "failed");
    assert.equal(records(json.dir).length, 1);
  });

  it("answers but records nothing for an offer that cannot be verified", async () => {
    const space = journalled(inbox([offer("71")], "2026-10-01T12:00:00Z"));
    const { code, body } = await answered(
      ["evaluate", "--offers", "--record", "71", ...kept],
      { env: space.env },
    );
    assert.equal(code, 1);
    assert.equal(body.answers.length, 1);
    assert.ok(body.recorded?.status === "failed");
    assert.match(body.recorded.reason, /^Did not record: /);
    assert.deepEqual(records(space.dir), []);
  });
});

describe("talk", () => {
  const MATE = "700000000000000002";
  const SAID = "PrivateWords about a 1st";
  const RETRY =
    "Earlier seasons could not be read from Sleeper, so this may belong to an older talk. Retry later, or use --new.";
  const pickRow = (roster_id: number, owner_id: number) => ({
    season: "2027",
    round: 2,
    roster_id,
    owner_id,
  });

  /** You hold Alpha, Manager B holds Bravo, and nobody has traded a pick. */
  function league(over: Record<string, unknown> = {}) {
    return {
      ...routes(),
      [`${SLEEPER}/rosters`]: [
        { roster_id: 1, owner_id: "700000000000000001", players: ["107"] },
        { roster_id: 2, owner_id: MATE, players: ["102"] },
        { roster_id: 3, owner_id: null, players: ["103"] },
        { roster_id: 4, owner_id: "700000000000000004", players: ["104"] },
        { roster_id: 5, owner_id: "700000000000000005", players: ["106"] },
        { roster_id: 6, owner_id: USER, players: ["101"] },
      ],
      [`${SLEEPER}/users`]: [
        { user_id: MATE, display_name: "Manager B" },
        { user_id: "700000000000000004", display_name: "Manager D" },
      ],
      ...over,
    };
  }
  /** The entries in the journal, by path. */
  function files(dir: string): string[] {
    const journal = join(dir, "journal");
    if (!existsSync(journal)) return [];
    return readdirSync(journal, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".json"))
      .map((name) => join(journal, name));
  }
  function setup() {
    const { dir, env } = workspace();
    env.DYNASTY_GM_JOURNAL_DIR = join(dir, "journal");
    let world: Record<string, unknown> = league();
    const text = (args: readonly string[], now?: string) =>
      run(["talk", ...args], {
        env,
        fetch: fakeFetch(world),
        ...(now !== undefined && { now }),
      });
    const json = async (args: readonly string[], now?: string) => {
      const r = await text([...args, "--json"], now);
      assert.equal(r.text.split("\n").length, 1, r.text);
      return { code: r.code, body: JSON.parse(r.text) as TalkResult };
    };
    return {
      dir,
      env,
      text,
      json,
      use: (next: Record<string, unknown>) => {
        world = next;
      },
      /** Runs a command that must work, and returns its result. */
      saved: async (args: readonly string[], now?: string) => {
        const { code, body } = await json(args, now);
        assert.ok(body.status !== "failed", JSON.stringify(body));
        assert.equal(code, 0);
        return body;
      },
      /** Runs a command that must be refused without writing anything. */
      refused: async (args: readonly string[], now?: string) => {
        const before = files(dir).length;
        const { code, body } = await json(args, now);
        assert.ok(body.status === "failed", JSON.stringify(body));
        assert.equal(code, 1);
        assert.equal(files(dir).length, before);
        return body;
      },
    };
  }
  const withB = ["--with", "Manager B"];
  const example = [
    ...withB,
    "--give",
    "Alpha Runner, 2027 2nd",
    "--get",
    "Bravo Catcher",
    "--me",
    "warm",
    "--me-said",
    "would do it without the 2nd",
    "--them",
    "cool",
    "--them-said",
    "wants a 1st to start",
  ];

  it("saves a round from one command", async () => {
    const s = setup();
    const first = await s.saved(example);
    assert.equal(first.status, "saved");
    assert.equal(first.started, true);
    assert.deepEqual(first.notes, [
      'Took "2027 2nd" as 2027 2nd (your own), from roster 6.',
    ]);
    const { talk } = first;
    assert.ok(talk);
    assert.equal(talk.id, first.roundId);
    assert.equal(talk.leaguemate, "Manager B");
    assert.equal(talk.state, "open");
    assert.deepEqual(talk.rounds, [
      {
        id: first.roundId,
        date: "2026-11-19",
        give: { items: ["Alpha Runner", "2027 2nd (your own)"], loose: null },
        get: { items: ["Bravo Catcher"], loose: null },
        carried: false,
        you: { temperature: "warm", said: "would do it without the 2nd" },
        them: { temperature: "cool", said: "wants a 1st to start" },
        ended: null,
        corrected: false,
      },
    ]);
    const again = await s.saved(example);
    assert.equal(again.status, "already");
    assert.equal(again.started, false);
    assert.equal(again.roundId, first.roundId);
    assert.deepEqual(again.talk, talk);
    assert.equal(files(s.dir).length, 1);
  });

  it("stores who a pick came from and files the round under both accounts", async () => {
    const s = setup();
    await s.saved([
      ...withB,
      "--get",
      "2027 1st from roster 4, 2027 3rd from roster 3",
    ]);
    const [path] = files(s.dir);
    assert.ok(path);
    const { record } = JSON.parse(readFileSync(path, "utf8")) as {
      record: TalkEntry;
    };
    assert.deepEqual(record.scope, { leagueId: LEAGUE, userId: USER });
    assert.ok(record.kind === "round");
    assert.deepEqual(record.content.leaguemate, {
      userId: MATE,
      name: "Manager B",
    });
    assert.deepEqual(
      record.content.get?.assets.map((a) => [a.label, a.originalUserId]),
      [
        ["2027 1st (Manager D's)", "700000000000000004"],
        // Nobody manages roster 3.
        ["2027 3rd (roster 3's)", undefined],
      ],
    );
  });

  it("prints one line, then the notes", async () => {
    const s = setup();
    const first = await s.text(example);
    assert.match(
      first.text,
      /^Saved\. Started a talk with Manager B \([0-9a-f]{8}\)\.\nTook "2027 2nd" as 2027 2nd \(your own\), from roster 6\.$/,
    );
    const next = await s.text([...withB, "--them", "warm"]);
    assert.match(
      next.text,
      /^Saved\. Added to your talk with Manager B \([0-9a-f]{8}\), 2 rounds\.$/,
    );
    const again = await s.text([...withB, "--them", "warm"]);
    assert.match(
      again.text,
      /^Already saved in your talk with Manager B \([0-9a-f]{8}\), 2 rounds\.$/,
    );
    assert.equal(again.code, 0);
  });

  it("adds the next round to the same talk", async () => {
    const s = setup();
    const first = await s.saved(example, "2026-11-12T12:00:00Z");
    s.use(
      league({
        [`${SLEEPER}/users`]: [
          {
            user_id: MATE,
            display_name: "Renamed B",
            metadata: { team_name: "New Team" },
          },
        ],
      }),
    );
    // The same words under a new team name are still a rerun.
    const again = await s.saved(
      ["--with", "new team", ...example.slice(2)],
      "2026-11-12T13:00:00Z",
    );
    assert.equal(again.status, "already");
    const next = await s.saved(["--with", "New Team", "--them", "cold"]);
    assert.equal(next.started, false);
    assert.equal(next.talk?.id, first.roundId);
    assert.equal(next.talk.leaguemate, "Renamed B");
    assert.equal(next.talk.rounds.length, 2);
    assert.equal(next.talk.rounds.at(-1)?.carried, true);
  });

  it("asks which talk when several fit", async () => {
    const s = setup();
    const a = await s.saved([...withB, "--me", "warm"]);
    const b = await s.saved([...withB, "--me", "cool", "--new"]);
    assert.equal(b.started, true);
    const next = [...withB, "--them", "cold"];
    const failed = await s.refused(next);
    assert.deepEqual(
      failed.candidates.map((c) => c.id).sort(),
      [a.roundId, b.roundId].sort(),
    );
    assert.deepEqual(failed.candidates[0], {
      id: failed.candidates[0]?.id,
      leaguemate: "Manager B",
      from: "2026-11-19",
      to: "2026-11-19",
    });
    const text = await s.text(next);
    assert.equal(text.code, 1);
    assert.equal(text.text.split("\n").length, 3, text.text);
    assert.ok(text.text.includes(a.roundId.slice(0, 8)), text.text);
    const chosen = await s.saved([...next, "--talk", a.roundId.slice(0, 8)]);
    assert.equal(chosen.talk?.id, a.roundId);
    assert.equal(chosen.talk.rounds.length, 2);
  });

  it("continues a named talk that ended, and only with its leaguemate", async () => {
    const s = setup();
    const ended = await s.saved(
      [...withB, "--ended", "offer"],
      "2026-06-01T12:00:00Z",
    );
    assert.equal(ended.talk?.state, "offer");
    const named = ["--them", "warm", "--talk", ended.roundId];
    const other = await s.refused(["--with", "Manager D", ...named]);
    assert.match(other.reason, /another leaguemate/);
    const revived = await s.saved([...withB, ...named]);
    assert.equal(revived.started, false);
    assert.equal(revived.talk?.state, "open");
    const missing = await s.refused([
      ...withB,
      "--me",
      "hot",
      "--talk",
      "0".repeat(8),
    ]);
    assert.equal(missing.reason, "No saved talk has that ID.");
  });

  it("starts another talk after one ended", async () => {
    const s = setup();
    const died = [...withB, "--ended", "died", "--reason", "Too far apart."];
    const first = await s.saved(died, "2026-11-10T12:00:00Z");
    assert.equal(first.talk?.state, "died");
    assert.equal(
      (await s.saved(died, "2026-11-10T13:00:00Z")).status,
      "already",
    );
    const next = await s.saved([...withB, "--me", "warm"]);
    assert.equal(next.started, true);
    assert.notEqual(next.talk?.id, first.roundId);
  });

  const unclear = (typed: string) =>
    `Saved "${typed}" as said, because it is not clear which pick it is. To save it exactly, correct this round with "${typed} from roster <ID>": yours is roster 6, Manager B's is roster 2.`;

  it("saves a vague pick as said", async () => {
    const held = async (rows: object[], args: readonly string[]) => {
      const s = setup();
      s.use(league({ [`${SLEEPER}/traded_picks`]: rows }));
      const { talk, notes } = await s.saved([...withB, ...args]);
      return { get: talk?.rounds[0]?.get, notes };
    };
    const bare = ["--get", "2027 2nd"];
    const loose = {
      get: { items: [], loose: "2027 2nd" },
      notes: [unclear("2027 2nd")],
    };
    // Manager B also holds roster 4's.
    assert.deepEqual(await held([pickRow(4, 2)], bare), loose);
    assert.deepEqual(await held([], bare), {
      get: { items: ["2027 2nd (Manager B's)"], loose: null },
      notes: ['Took "2027 2nd" as 2027 2nd (Manager B\'s), from roster 2.'],
    });
    // Manager B traded their own away and holds only roster 4's.
    assert.deepEqual(await held([pickRow(4, 2), pickRow(2, 1)], bare), {
      get: { items: ["2027 2nd (Manager D's)"], loose: null },
      notes: ['Took "2027 2nd" as 2027 2nd (Manager D\'s), from roster 4.'],
    });
    assert.deepEqual(await held([], [...bare, "--on", "2026-10-19"]), loose);
    // Manager B traded their only one away.
    assert.deepEqual(await held([pickRow(2, 1)], bare), loose);
    // Two rows for one pick, so who holds it is unknown.
    assert.deepEqual(await held([pickRow(4, 1), pickRow(4, 5)], bare), loose);
    // Two were named and one is held, so neither can be placed.
    assert.deepEqual(await held([], ["--get", "2027 2nd, 2027 round 2"]), {
      get: { items: [], loose: "2027 2nd; 2027 round 2" },
      notes: [unclear("2027 2nd"), unclear("2027 round 2")],
    });
    assert.deepEqual(
      await held(
        [pickRow(4, 2)],
        ["--get", "Bravo Catcher, 2027 2nd", "--get-loose", "maybe a 1st"],
      ),
      {
        get: { items: ["Bravo Catcher"], loose: "2027 2nd; maybe a 1st" },
        notes: [unclear("2027 2nd")],
      },
    );
  });

  it("saves nothing when Sleeper's pick data cannot be read", async () => {
    const s = setup();
    for (const path of ["traded_picks", "drafts"]) {
      s.use(league({ [`${SLEEPER}/${path}`]: undefined }));
      const r = await s.text([...example, "--json"]);
      assert.equal(r.code, 1, path);
      assert.deepEqual(JSON.parse(r.text), {
        version: 1,
        error:
          "Could not check who holds \"2027 2nd\", because Sleeper's pick data could not be read. Retry later, or name the pick's original team.",
      });
      assert.deepEqual(files(s.dir), [], path);
    }
    s.use(league());
    await s.saved(example);
    // Saved loose this time, a rerun would be a second round.
    s.use(league({ [`${SLEEPER}/traded_picks`]: undefined }));
    assert.equal((await s.text(example)).code, 1);
    assert.equal(files(s.dir).length, 1);
    // The answer on an earlier day never depends on today's picks.
    const past = await s.saved([...example, "--on", "2026-11-01"]);
    assert.equal(past.talk?.rounds[0]?.give?.loose, "2027 2nd");
  });

  it("says when correcting a round on a later day makes its pick loose", async () => {
    const s = setup();
    const first = await s.saved(example, "2026-11-12T12:00:00Z");
    const fixed = await s.saved([
      ...example,
      "--ended",
      "offer",
      "--corrects",
      first.roundId,
    ]);
    const [round] = fixed.talk?.rounds ?? [];
    assert.equal(round?.date, "2026-11-12");
    assert.deepEqual(round.give, {
      items: ["Alpha Runner"],
      loose: "2027 2nd",
    });
    assert.deepEqual(fixed.notes, [
      "Corrected the round of 12 Nov 2026.",
      unclear("2027 2nd"),
    ]);
    // What the note says to type saves the pick exactly.
    const exact = await s.saved([
      ...withB,
      "--give",
      "Alpha Runner, 2027 2nd from roster 6",
      "--corrects",
      fixed.roundId,
    ]);
    assert.deepEqual(exact.talk?.rounds[0]?.give, {
      items: ["Alpha Runner", "2027 2nd (your own)"],
      loose: null,
    });
  });

  it("refuses an asset named twice", async () => {
    const s = setup();
    const twice = async (label: string, args: readonly string[]) => {
      const r = await s.text([...withB, ...args, "--json"]);
      assert.equal(r.code, 1, args.join(" "));
      assert.deepEqual(JSON.parse(r.text), {
        version: 1,
        error: `${label} is named twice. Name each player and pick once.`,
      });
    };
    const past = ["--on", "2026-11-01"];
    for (const day of [[], past]) {
      await twice("Alpha Runner", [
        "--give",
        "Alpha Runner, player:101",
        ...day,
      ]);
      await twice("Alpha Runner", [
        "--give",
        "Alpha Runner",
        "--get",
        "Bravo Catcher, alpha runner",
        ...day,
      ]);
    }
    // The bare pick can only be the one already given.
    await twice("2027 2nd (Manager B's)", [
      "--give",
      "2027 2nd from roster 2",
      "--get",
      "2027 2nd",
    ]);
    assert.deepEqual(files(s.dir), []);
  });

  it("reruns and logs again after the clock was set back", async () => {
    const s = setup();
    const late = "2026-11-19T14:00:00Z";
    const early = "2026-11-19T12:00:00Z";
    const a = [...withB, "--me", "warm"];
    const b = [...withB, "--me", "cool"];
    const first = await s.saved(a, late);
    await s.saved(b, early);
    assert.equal((await s.saved(b, early)).status, "already");
    assert.equal((await s.saved(a, early)).status, "saved");
    assert.equal(files(s.dir).length, 3);

    const t = setup();
    const { roundId } = await t.saved(a, late);
    assert.equal(roundId, first.roundId);
    await t.saved(["--retract", roundId, "--reason", "Wrong."], early);
    const again = await t.saved(a, early);
    assert.equal(again.status, "saved");
    assert.equal(again.talk?.rounds.length, 1);
  });

  it("refuses a pick from a roster outside the league", async () => {
    const s = setup();
    for (const [id, ...day] of [["99"], ["0"], ["99", "--on", "2026-11-01"]]) {
      const r = await s.text([
        ...withB,
        "--get",
        `2027 1st from roster ${String(id)}`,
        ...day,
        "--json",
      ]);
      assert.equal(r.code, 1);
      assert.deepEqual(JSON.parse(r.text), {
        version: 1,
        error: `No roster ${String(id)} is in this league, so no pick comes from it. The rosters are 1 (roster 1), 2 (Manager B), 3 (roster 3), 4 (Manager D), 5 (roster 5), 6 (You).`,
      });
    }
    assert.deepEqual(files(s.dir), []);
  });

  it("notes a player ID with no name and no roster", async () => {
    const s = setup();
    const args = [...withB, "--get", "player:99999, player:102"];
    const unknown =
      "The value source has no name for player:99999, so it was saved by ID. Check the ID.";
    const past = await s.saved([...args, "--on", "2026-11-01"]);
    assert.deepEqual(past.notes, [unknown]);
    assert.deepEqual(past.talk?.rounds[0]?.get?.items, [
      "player:99999",
      "Bravo Catcher",
    ]);
    const now = await s.saved(args);
    assert.deepEqual(now.notes, [
      unknown,
      "player:99999 is not on that side's roster now. Check the name.",
    ]);
  });

  it("does not question an unranked player on a roster", async () => {
    const s = setup();
    const world = league();
    s.use({
      ...world,
      [`${SLEEPER}/rosters`]: (
        world[`${SLEEPER}/rosters`] as { roster_id: number }[]
      ).map((r) =>
        r.roster_id === 2 ? { ...r, players: ["102", "99999"] } : r,
      ),
    });
    for (const day of [[], ["--on", "2026-11-01"]]) {
      const { talk, notes } = await s.saved([
        ...withB,
        "--get",
        "player:99999",
        ...day,
      ]);
      assert.deepEqual(notes, [], day.join(" "));
      assert.deepEqual(talk?.rounds[0]?.get?.items, ["player:99999"]);
    }
  });

  it("refuses an unknown player", async () => {
    const s = setup();
    const r = await s.text([...withB, "--give", "Nobody Atall", "--json"]);
    assert.equal(r.code, 1);
    const body = JSON.parse(r.text) as { version: number; error: string };
    assert.equal(body.version, 1);
    assert.match(body.error, /No valued player is named "Nobody Atall"/);
    const who = await s.text(["--with", "Nobody", "--me", "hot"]);
    assert.equal(who.code, 1);
    assert.match(who.text, /Available: .*Manager B \(roster 2\)/);
    assert.deepEqual(files(s.dir), []);
  });

  it("refuses to save without the league's names", async () => {
    const s = setup();
    s.use(league({ [`${SLEEPER}/users`]: undefined }));
    const r = await s.text(["--with", "2", "--me", "hot"]);
    assert.equal(r.code, 1);
    assert.match(r.text, /HTTP 404/);
    assert.deepEqual(files(s.dir), []);
  });

  it("warns when the giver does not own the player", async () => {
    const s = setup();
    const wrong = [
      ...withB,
      "--give",
      "Bravo Catcher, 2027 1st from roster 4",
      "--get",
      "2027 1st from roster 2",
    ];
    const note = (label: string) =>
      `${label} is not on that side's roster now. Check the name.`;
    const now = await s.saved(wrong);
    assert.deepEqual(now.notes, [
      note("Bravo Catcher"),
      note("2027 1st (Manager D's)"),
    ]);
    // Rosters today say nothing about an earlier day.
    const past = await s.saved([...wrong, "--on", "2026-11-01"]);
    assert.equal(past.status, "saved");
    assert.deepEqual(past.notes, []);
    // Not known is not the same as not owned.
    s.use(league({ [`${SLEEPER}/traded_picks`]: undefined }));
    const unread = await s.saved([...withB, "--get", "2027 1st from roster 2"]);
    assert.deepEqual(unread.notes, [
      "Could not check who holds 2027 1st (Manager B's) now.",
    ]);
  });

  it("dates a round by the local day", async () => {
    const s = setup();
    process.env.TZ = "America/New_York";
    try {
      const now = "2026-11-20T02:00:00Z";
      const { talk } = await s.saved([...withB, "--me", "hot"], now);
      assert.equal(talk?.rounds[0]?.date, "2026-11-19");
      const r = await s.text(
        [...withB, "--me", "cold", "--on", "2026-11-20"],
        now,
      );
      assert.equal(r.code, 1);
      assert.match(r.text, /--on/);
      assert.equal(files(s.dir).length, 1);
    } finally {
      process.env.TZ = "UTC";
    }
  });

  it("stores words as given", async () => {
    const s = setup();
    const said = '-no "deal"\nyet 🙃';
    const { talk } = await s.saved([...withB, `--me-said=${said}`]);
    assert.equal(talk?.rounds[0]?.you.said, said);
    const again = await s.saved([...withB, `--me-said=${said}`]);
    assert.equal(again.status, "already");
  });

  const NEXT = "100000000000000002";
  const NEXT_URL = `https://api.sleeper.app/v1/league/${NEXT}`;
  /** The same league under next season's ID, and the config moved to it. */
  function renew(s: { readonly dir: string }): Record<string, unknown> {
    const old: Record<string, unknown> = league();
    writeFileSync(
      join(s.dir, "league.json"),
      JSON.stringify({ leagueId: NEXT, userId: USER, account: "manager_l" }),
    );
    return {
      ...old,
      [NEXT_URL]: {
        ...(old[SLEEPER] as object),
        league_id: NEXT,
        season: "2027",
        previous_league_id: LEAGUE,
      },
      [`${NEXT_URL}/rosters`]: old[`${SLEEPER}/rosters`],
      [`${NEXT_URL}/users`]: old[`${SLEEPER}/users`],
    };
  }

  it("continues after the league renews", async () => {
    const s = setup();
    const first = await s.saved([...withB, "--me", "warm"]);
    s.use(renew(s));
    const next = await s.saved(
      [...withB, "--me", "cool"],
      "2026-12-01T12:00:00Z",
    );
    assert.equal(next.started, false);
    assert.equal(next.talk?.id, first.roundId);
    assert.equal(next.talk.rounds.length, 2);
    const leagues = files(s.dir).map(
      (path) =>
        (JSON.parse(readFileSync(path, "utf8")) as { record: TalkEntry }).record
          .scope.leagueId,
    );
    assert.deepEqual(leagues.sort(), [LEAGUE, NEXT]);
    assert.equal(new Set(files(s.dir).map((path) => dirname(path))).size, 2);
  });

  it("notes a damaged file from an earlier season and still saves", async () => {
    const s = setup();
    const first = await s.saved([...withB, "--them-said", SAID]);
    const [path] = files(s.dir);
    assert.ok(path);
    writeFileSync(path, "damaged");
    s.use(renew(s));
    const next = await s.saved([...withB, "--me", "cool"]);
    assert.equal(next.started, true);
    assert.deepEqual(next.notes, [
      `A saved entry is damaged and was left out: ${first.roundId.slice(0, 8)}. A corrected or withdrawn round may show in its old form.`,
    ]);
  });

  it("refuses to guess when earlier seasons cannot be read", async () => {
    const s = setup();
    const first = await s.saved([...withB, "--me", "warm"]);
    const id = first.roundId;
    const unread = { ...renew(s), [`${SLEEPER}/rosters`]: undefined };
    s.use(unread);
    const next = [...withB, "--me", "cool"];
    assert.equal((await s.refused(next)).reason, RETRY);
    assert.equal((await s.refused([...next, "--talk", id])).reason, RETRY);
    for (const args of [
      [...next, "--corrects", id],
      ["--retract", id, "--reason", "Wrong."],
    ])
      assert.equal(
        (await s.refused(args)).reason,
        "Earlier seasons could not be read from Sleeper, so this may belong to an older talk. Retry later.",
      );
    const fresh = await s.saved([...next, "--new"]);
    assert.equal(fresh.started, true);
    // It fits a talk of this season now, so there is nothing to guess.
    const joined = await s.saved([...withB, "--them", "cold"]);
    assert.equal(joined.talk?.id, fresh.roundId);
  });

  it("recognizes a rerun once earlier seasons can be read again", async () => {
    const s = setup();
    // Two older rounds, so the earlier league has the higher sequence.
    await s.saved([...withB, "--me", "warm"]);
    await s.saved([...withB, "--me", "cool"]);
    const readable = renew(s);
    s.use({ ...readable, [`${SLEEPER}/rosters`]: undefined });
    const args = [...withB, "--me", "hot", "--new"];
    const fresh = await s.saved(args);
    assert.equal(fresh.status, "saved");
    s.use(readable);
    const again = await s.saved(args);
    assert.equal(again.status, "already");
    assert.equal(again.roundId, fresh.roundId);
    assert.equal(files(s.dir).length, 3);
  });

  it("corrects and retracts", async () => {
    const s = setup();
    const on = ["--on", "2026-11-10"];
    const first = await s.saved([...withB, "--them", "warm", ...on]);
    await s.saved([...withB, "--them", "cool", "--on", "2026-11-12"]);
    const id = first.roundId.slice(0, 8);
    const fix = [...withB, "--them-said", "maybe", "--corrects", id];
    const other = await s.refused(["--with", "Manager D", ...fix.slice(2)]);
    assert.match(other.reason, /Retract it and log it again/);

    const fixed = await s.saved(fix);
    assert.equal(fixed.status, "saved");
    assert.deepEqual(fixed.notes, ["Corrected the round of 10 Nov 2026."]);
    assert.equal(fixed.started, false);
    assert.equal(fixed.talk?.id, first.roundId);
    const [round, second] = fixed.talk.rounds;
    assert.equal(round?.id, fixed.roundId);
    assert.equal(round.date, "2026-11-10");
    assert.equal(round.corrected, true);
    assert.deepEqual(round.them, { temperature: null, said: "maybe" });
    assert.equal(second?.corrected, false);
    // The original stays on disk.
    assert.equal(files(s.dir).length, 3);
    const again = await s.saved(fix);
    assert.equal(again.status, "already");
    assert.equal(again.roundId, fixed.roundId);
    assert.deepEqual(again.notes, [
      "Already corrected the round of 10 Nov 2026.",
    ]);

    const current = fixed.roundId.slice(0, 8);
    for (const args of [
      [...withB, "--them", "hot", "--corrects", id],
      ["--retract", id, "--reason", "Wrong."],
    ])
      assert.equal(
        (await s.refused(args)).reason,
        `That round was corrected. Its current ID is ${current}.`,
      );
    const move = [
      ...withB,
      "--them",
      "hot",
      "--corrects",
      current,
      "--on",
      "2026-11-14",
    ];
    const moved = await s.saved(move);
    assert.equal(moved.talk?.rounds.at(-1)?.date, "2026-11-14");
    assert.deepEqual(moved.notes, [
      "Corrected the round of 10 Nov 2026, now dated 14 Nov 2026.",
    ]);
    const movedAgain = await s.saved(move);
    assert.equal(movedAgain.status, "already");
    assert.deepEqual(movedAgain.notes, [
      "Already corrected the round of 10 Nov 2026, now dated 14 Nov 2026.",
    ]);

    const retract = ["--retract", moved.roundId, "--reason", "Never said."];
    const gone = await s.saved(retract);
    assert.equal(gone.status, "saved");
    assert.equal(gone.started, false);
    assert.equal(gone.roundId, moved.roundId);
    assert.deepEqual(gone.notes, ["Retracted the round of 14 Nov 2026."]);
    assert.deepEqual(
      gone.talk?.rounds.map((r) => r.id),
      [second.id],
    );
    const twice = await s.saved(retract);
    assert.equal(twice.status, "already");
    assert.equal(twice.roundId, moved.roundId);
    assert.deepEqual(twice.notes, [
      "Already retracted the round of 14 Nov 2026.",
    ]);
    const late = await s.refused([
      ...withB,
      "--them",
      "cold",
      "--corrects",
      moved.roundId,
    ]);
    assert.match(late.reason, /was retracted/);

    const last = await s.saved(["--retract", second.id, "--reason", "No."]);
    assert.equal(last.talk, null);
    const unknown = await s.refused([
      "--retract",
      "0".repeat(8),
      "--reason",
      "x",
    ]);
    assert.equal(unknown.reason, "No saved round has that ID.");
  });

  it("says in text what was corrected or retracted", async () => {
    const s = setup();
    const { roundId } = await s.saved([...withB, "--them", "warm"]);
    const fixed = await s.text([
      ...withB,
      "--them",
      "cool",
      "--corrects",
      roundId,
    ]);
    const short = roundId.slice(0, 8);
    assert.equal(
      fixed.text,
      `Saved. Corrected your talk with Manager B (${short}), 1 round.\nCorrected the round of 19 Nov 2026.`,
    );
    const { roundId: id } = await s.saved([
      ...withB,
      "--them",
      "cool",
      "--corrects",
      roundId,
    ]);
    const retract = ["--retract", id, "--reason", "Wrong."];
    assert.equal(
      (await s.text(retract)).text,
      "Saved. Retracted the round. No rounds are left in that talk.\nRetracted the round of 19 Nov 2026.",
    );
    assert.equal(
      (await s.text(retract)).text,
      "Already retracted. No rounds are left in that talk.\nAlready retracted the round of 19 Nov 2026.",
    );
  });

  it("refuses to save over a damaged log", async () => {
    const s = setup();
    const first = await s.saved([...withB, "--them-said", SAID]);
    const second = await s.saved([...withB, "--them", "cold"]);
    const damaged = files(s.dir).find((path) => path.includes(first.roundId));
    assert.ok(damaged);
    writeFileSync(damaged, readFileSync(damaged, "utf8").replace("1st", "2nd"));
    for (const args of [
      [...withB, "--me", "hot"],
      [...withB, "--me", "hot", "--new"],
      [...withB, "--me", "hot", "--corrects", second.roundId],
      ["--retract", second.roundId, "--reason", "Wrong."],
    ]) {
      const { reason } = await s.refused(args);
      assert.ok(reason.includes(first.roundId.slice(0, 8)), reason);
      assert.doesNotMatch(reason, /PrivateWords|Manager B/);
    }
    // A rerun of what is safely saved is still recognized.
    const again = await s.saved([...withB, "--them", "cold"]);
    assert.equal(again.status, "already");

    const decision = await run(
      [
        "evaluate",
        "--give",
        "Alpha Runner",
        "--get",
        "Bravo Catcher",
        "--decision",
        "pass",
        "--reason",
        "Synthetic.",
      ],
      { env: s.env, fetch: fakeFetch(league()) },
    );
    assert.equal(decision.code, 0, decision.text);
    assert.match(decision.text, /Saved decision to your private journal/);
  });

  it("reports a storage failure without names or words", async () => {
    const s = setup();
    mkdirSync(join(s.dir, "journal"), { mode: 0o755 });
    chmodSync(join(s.dir, "journal"), 0o755);
    const { reason, candidates } = await s.refused([
      ...withB,
      "--them-said",
      SAID,
    ]);
    assert.match(reason, /owner-private permissions/);
    assert.deepEqual(candidates, []);
  });

  it("rejects incompatible options", async () => {
    const me = ["--me", "warm"];
    const id = "a".repeat(8);
    for (const args of [
      // --retract takes only a reason.
      ["--retract", id],
      ["--retract", id, "--reason", " "],
      ["--retract", id, "--reason", "Wrong.", ...withB],
      ["--retract", id, "--reason", "Wrong.", ...me],
      ["--retract", id, "--reason", "Wrong.", "--new"],
      // Everything else needs a leaguemate and something said.
      me,
      ["--with", " ", ...me],
      withB,
      [...withB, "--on", "2026-11-01"],
      [...withB, "--new"],
      // A reason goes with an ending or a retraction.
      [...withB, ...me, "--reason", "Why."],
      [...withB, "--ended", "offer", "--reason", "Why."],
      [...withB, "--ended", "died"],
      [...withB, "--ended", "died", "--reason", " "],
      [...withB, "--ended", "paused"],
      // One way to choose the talk.
      [...withB, ...me, "--talk", id, "--new"],
      [...withB, ...me, "--talk", id, "--corrects", id],
      [...withB, ...me, "--new", "--corrects", id],
      // IDs, dates, temperatures and blanks.
      [...withB, ...me, "--talk", "abc1234"],
      [...withB, ...me, "--corrects", "not-an-id"],
      ["--retract", "", "--reason", "Wrong."],
      [...withB, ...me, "--on", "2026-02-30"],
      [...withB, ...me, "--on", "2026-11-20"],
      [...withB, "--me", "lukewarm"],
      [...withB, "--them", "Hot"],
      [...withB, "--me-said", " "],
      [...withB, "--them-said", ""],
      [...withB, "--give-loose", "\n"],
      [...withB, "--get-loose", ""],
      [...withB, "--give", ""],
      [...withB, "--get", " , "],
      // An option given twice would keep only the last value.
      [...withB, "--give", "Alpha Runner", "--give", "2027 2nd"],
      [...withB, "--get", "Bravo Catcher", "--get=2027 2nd"],
      [...withB, "--them-said", "no", "--them-said", "maybe"],
      [...withB, ...withB, ...me],
      [...withB, ...me, "--new", "--new"],
      ["--retract", id, "--retract", id, "--reason", "Wrong."],
      // Other commands' options.
      [...withB, ...me, "--offers"],
      [...withB, ...me, "--decision", "pass"],
    ]) {
      const { dir, env } = workspace();
      env.DYNASTY_GM_JOURNAL_DIR = join(dir, "journal");
      const fetch = fakeFetch(league());
      const r = await run(["talk", ...args, "--json"], { env, fetch });
      const label = args.join(" ");
      assert.equal(r.code, 1, label);
      const body = JSON.parse(r.text) as { version: number; error?: string };
      assert.equal(body.version, 1, label);
      assert.ok(body.error, label);
      assert.deepEqual(fetch.calls, [], label);
      assert.deepEqual(files(dir), [], label);
    }
    for (const args of [
      ["evaluate", "--offers", "--new"],
      ["review", "--them", "warm"],
    ]) {
      const fetch = fakeFetch({});
      const r = await run(args, { fetch });
      assert.match(r.text, /Incompatible/);
      assert.deepEqual(fetch.calls, []);
    }
  });

  it("names the option that was given twice", async () => {
    const twice = async (...args: string[]) => {
      const r = await run(["talk", ...withB, ...args], {
        fetch: fakeFetch({}),
      });
      assert.equal(r.code, 1);
      return r.text;
    };
    for (const side of ["--give", "--get"])
      assert.equal(
        await twice(side, "Alpha Runner", side, "2027 2nd"),
        `${side} was given more than once. Use it once and separate assets with commas.`,
      );
    assert.equal(
      await twice("--them-said", SAID, "--them-said", SAID),
      "--them-said was given more than once. Use it once.",
    );
    // Other commands still take the last one.
    const s = setup();
    const days = ["review", "--days", "0", "--days", "30"];
    const review = await run(days, { env: s.env, fetch: fakeFetch(league()) });
    assert.equal(review.code, 0, review.text);
  });

  describe("talks", () => {
    const withD = ["--with", "Manager D"];
    const DAY_1 = "2026-11-12T12:00:00Z";
    const DAY_2 = "2026-11-15T12:00:00Z";

    function listing() {
      const s = setup();
      let world: Record<string, unknown> = league();
      const calls: string[] = [];
      const text = async (args: readonly string[] = [], now?: string) => {
        const fetch = fakeFetch(world);
        const r = await run(["talks", ...args], {
          env: s.env,
          fetch,
          ...(now !== undefined && { now }),
        });
        calls.push(...fetch.calls);
        return r;
      };
      return {
        ...s,
        calls,
        text,
        use: (next: Record<string, unknown>) => {
          world = next;
          s.use(next);
        },
        /** The IDs listed, from a list that must work. */
        ids: async (...args: string[]) => {
          const r = await text([...args, "--json"]);
          assert.equal(r.code, 0, r.text);
          return (JSON.parse(r.text) as TalksDocument).talks.map((t) => t.id);
        },
        document: async (args: readonly string[] = []) => {
          const r = await text([...args, "--json"]);
          assert.equal(r.code, 0, r.text);
          assert.equal(r.text.split("\n").length, 1, r.text);
          return JSON.parse(r.text) as TalksDocument;
        },
        /** The error from a list that must be refused. */
        error: async (...args: string[]) => {
          const r = await text([...args, "--json"]);
          assert.equal(r.code, 1, r.text);
          assert.equal(r.text.split("\n").length, 1, r.text);
          const body = JSON.parse(r.text) as { version: 1; error: string };
          assert.equal(body.version, 1);
          return body.error;
        },
      };
    }

    it("prints a talk as text", async () => {
      const s = listing();
      const first = await s.saved(
        [
          ...withB,
          "--give",
          "Alpha Runner",
          "--get",
          "Bravo Catcher",
          "--me",
          "warm",
          "--them",
          "cold",
          "--them-said",
          "wants a 1st to start",
        ],
        DAY_1,
      );
      const second = await s.saved(
        [
          ...withB,
          "--give",
          "Alpha Runner, 2027 2nd",
          "--get",
          "Bravo Catcher",
          "--me",
          "warm",
          "--them",
          "cool",
          "--ended",
          "died",
          "--reason",
          "wouldn't move off a 1st",
        ],
        DAY_2,
      );
      const r = await s.text();
      assert.equal(r.code, 0);
      assert.equal(
        r.text,
        [
          `Manager B, 12 Nov to 15 Nov 2026, 2 rounds, died: "wouldn't move off a 1st" [${first.roundId.slice(0, 8)}]`,
          `  12 Nov  you give Alpha Runner; you get Bravo Catcher [${first.roundId.slice(0, 8)}]`,
          '          you: warm    them: cold, "wants a 1st to start"',
          `  15 Nov  you give Alpha Runner + 2027 2nd (your own); you get Bravo Catcher [${second.roundId.slice(0, 8)}]`,
          "          you: warm    them: cool",
        ].join("\n"),
      );
    });

    it("says what was not said, carried or corrected", async () => {
      const s = listing();
      const late = "2026-12-28T12:00:00Z";
      const a = await s.saved([...withB, "--me-said", "maybe"], late);
      const b = await s.saved(
        [
          ...withB,
          "--give",
          "Alpha Runner",
          "--give-loose",
          "a 1st, did not say which",
        ],
        "2027-01-02T12:00:00Z",
      );
      const third = await s.saved(
        [...withB, "--them", "hot"],
        "2027-01-03T12:00:00Z",
      );
      const c = await s.saved(
        [...withB, "--them", "cold", "--corrects", third.roundId],
        "2027-01-03T12:00:00Z",
      );
      const offer = await s.saved(
        [...withD, "--ended", "offer"],
        "2027-01-01T12:00:00Z",
      );
      const sides =
        'you give Alpha Runner + "a 1st, did not say which"; you get not said';
      const r = await s.text([], "2027-01-03T12:00:00Z");
      assert.equal(
        r.text,
        [
          `Manager B, 28 Dec 2026 to 3 Jan 2027, 3 rounds, open [${a.roundId.slice(0, 8)}]`,
          `  28 Dec  no package said [${a.roundId.slice(0, 8)}]`,
          '          you: "maybe"    them: not said',
          `  2 Jan   ${sides} [${b.roundId.slice(0, 8)}]`,
          "          you: not said    them: not said",
          `  3 Jan   ${sides} (corrected) (package not restated) [${c.roundId.slice(0, 8)}]`,
          "          you: not said    them: cold",
          `Manager D, 1 Jan 2027, 1 round, became an offer [${offer.roundId.slice(0, 8)}]`,
          `  1 Jan   no package said [${offer.roundId.slice(0, 8)}]`,
          "          you: not said    them: not said",
        ].join("\n"),
      );
      const quiet = await s.text([], "2027-03-01T12:00:00Z");
      assert.match(quiet.text, /^Manager B, .*, 3 rounds, went quiet \[/);
    });

    it("shows an ending that a later round revived", async () => {
      const s = listing();
      const id = (r: { roundId: string }) => `[${r.roundId.slice(0, 8)}]`;
      const died = await s.saved(
        [...withB, "--them", "cold", "--ended", "died", "--reason", "Too far."],
        DAY_1,
      );
      const named = ["--talk", died.roundId];
      const offer = await s.saved(
        [...withB, "--me", "warm", "--ended", "offer", ...named],
        DAY_2,
      );
      const last = await s.saved([...withB, "--them", "warm", ...named]);
      assert.equal(
        (await s.text()).text,
        [
          `Manager B, 12 Nov to 19 Nov 2026, 3 rounds, open ${id(died)}`,
          `  12 Nov  no package said ${id(died)}`,
          "          you: not said    them: cold",
          '          ended: died, "Too far."',
          `  15 Nov  no package said ${id(offer)}`,
          "          you: warm    them: not said",
          "          ended: became an offer",
          `  19 Nov  no package said ${id(last)}`,
          "          you: not said    them: warm",
        ].join("\n"),
      );
    });

    it("finds a player whose typed name differs from the saved one", async () => {
      const s = listing();
      const { roundId } = await s.saved([...withB, "--get", "Bravo Catcher"]);
      await s.saved([...withD, "--get", "Delta Thrower"]);
      for (const typed of ["Bravo Catcher Jr.", "Bravo Catch'er"])
        assert.deepEqual(await s.ids("--player", typed), [roundId], typed);
    });

    it("narrows the list", async () => {
      const s = listing();
      const open = await s.saved([...withB, "--give", "Alpha Runner"]);
      const offer = await s.saved([
        ...withD,
        "--get",
        "Delta Thrower",
        "--ended",
        "offer",
      ]);
      const died = await s.saved(
        [...withB, "--get", "Bravo Catcher", "--new", "--ended", "died"].concat(
          "--reason",
          "No.",
        ),
        DAY_2,
      );
      const quiet = await s.saved(
        [...withD, "--me", "warm", "--new"],
        "2026-10-01T12:00:00Z",
      );
      const [o, f, d, q] = [open, offer, died, quiet].map((r) => r.roundId);
      // Newest round first, then the one logged last.
      assert.deepEqual(await s.ids(), [f, o, d, q]);
      assert.deepEqual(await s.ids("--with", "manager d"), [f, q]);
      assert.deepEqual(await s.ids("--with", "2"), [o, d]);
      assert.deepEqual(await s.ids("--player", "bravo catcher"), [d]);
      assert.deepEqual(await s.ids("--player", "player:101"), [o]);
      assert.deepEqual(await s.ids("--open"), [o]);
      assert.deepEqual(await s.ids("--open", "--with", "Manager D"), []);
      // Known, with nothing saved about them.
      assert.deepEqual(await s.ids("--player", "Echo Tight"), []);
      assert.deepEqual(await s.ids("--with", "5"), []);
      const none = await s.text(["--player", "Echo Tight"]);
      assert.equal(none.text, "No saved talks match.");
      assert.equal(none.code, 0);
      assert.match(await s.error("--with", "Nobody"), /^No leaguemate matches/);
      assert.match(
        await s.error("--player", "Nobody Atall"),
        /^No valued player is named "Nobody Atall"/,
      );
      assert.match(await s.error("--player", "2027 1st"), /one player/);
    });

    it("prints one JSON document", async () => {
      const s = listing();
      const empty = {
        version: 1,
        listedAt: "2026-11-19T12:00:00.000Z",
        complete: true,
        problems: [],
        talks: [],
      };
      assert.deepEqual(await s.document(), empty);
      assert.deepEqual(await s.document(["--with", "Nobody"]), empty);
      assert.equal((await s.text(["--open"])).text, "No saved talks.");
      assert.deepEqual(s.calls, []);
      const { talk } = await s.saved(example);
      assert.deepEqual(await s.document(), { ...empty, talks: [talk] });
    });

    it("rejects options it does not take", async () => {
      const s = listing();
      for (const args of [
        ["--new"],
        ["--give", "Alpha Runner"],
        ["--with", " "],
        ["--player", ""],
      ])
        await s.error(...args);
      for (const args of [
        ["evaluate", "--offers", "--open"],
        ["talk", "--player", "x"],
      ])
        assert.match((await run(args)).text, /Incompatible/);
      assert.deepEqual(s.calls, []);
    });

    it("shows a talk with someone who left", async () => {
      const s = listing();
      const { roundId } = await s.saved([...withD, "--get", "Delta Thrower"]);
      const rosters = (
        league()[`${SLEEPER}/rosters`] as { roster_id: number }[]
      ).map((r) =>
        r.roster_id === 4 ? { roster_id: 4, owner_id: null, players: [] } : r,
      );
      const unlisted = PLAYERS.filter(([name]) => name !== "Delta Thrower");
      const gone = league({
        [`${SLEEPER}/rosters`]: rosters,
        [`${SLEEPER}/users`]: [{ user_id: MATE, display_name: "Manager B" }],
        [raw(SHA_NEW, "values-players")]: playersCsv("2026-11-13", unlisted),
      });
      s.use(gone);
      for (const args of [
        [],
        ["--with", "MANAGER D"],
        ["--player", "delta thrower"],
      ]) {
        const r = await s.text(args);
        assert.equal(r.code, 0, r.text);
        assert.match(r.text, /^Manager D, /, args.join(" "));
        assert.match(r.text, /you get Delta Thrower/);
      }
      // Saved names still match when nothing else can be read.
      s.use({
        ...gone,
        [`${SLEEPER}/users`]: undefined,
        [raw(SHA_NEW, "values-players")]: undefined,
      });
      rmSync(join(s.dir, "values"), { recursive: true, force: true });
      assert.deepEqual(await s.ids("--with", "manager d"), [roundId]);
      assert.deepEqual(await s.ids("--player", "Delta Thrower"), [roundId]);
      assert.match(await s.error("--with", "Nobody"), /HTTP 404/);
      assert.match(await s.error("--player", "Echo Tight"), /HTTP 404/);
    });

    it("keeps an ambiguous name's refusal unless a saved name settles it", async () => {
      const s = listing();
      const { roundId } = await s.saved([...withB, "--me", "warm"]);
      const users = (second: string) =>
        league({
          [`${SLEEPER}/users`]: [
            { user_id: MATE, display_name: second },
            { user_id: "700000000000000004", display_name: second },
          ],
        });
      s.use(users("Twin"));
      assert.match(await s.error("--with", "Twin"), /fits rosters 2, 4/);
      s.use(users("Manager B"));
      assert.deepEqual(await s.ids("--with", "Manager B"), [roundId]);

      // Players 105 and 107 now share a name.
      const twins = PLAYERS.map((row) =>
        row[4] === "9007"
          ? (["Echo Tight", row[1], row[2], row[3], row[4]] as const)
          : row,
      );
      s.use(
        league({
          [raw(SHA_NEW, "values-players")]: playersCsv("2026-11-13", twins),
        }),
      );
      rmSync(join(s.dir, "values"), { recursive: true, force: true });
      const refusal = /^More than one valued player/;
      assert.match(await s.error("--player", "Echo Tight"), refusal);
      const one = await s.saved([...withD, "--get", "player:105"]);
      assert.deepEqual(await s.ids("--player", "Echo Tight"), [one.roundId]);
      await s.saved([...withD, "--get", "player:107"]);
      assert.match(await s.error("--player", "Echo Tight"), refusal);
    });

    it("finds a talk by the plain name its leaguemate shares", async () => {
      const s = listing();
      const users = (...people: [string, string][]) =>
        league({
          [`${SLEEPER}/users`]: people.map(([user_id, display_name]) => ({
            user_id,
            display_name,
          })),
        });
      const D = "700000000000000004";
      s.use(users([MATE, "Twin"], [D, "Manager D"]));
      const plain = await s.saved(["--with", "Twin", "--me", "warm"]);
      s.use(users([MATE, "Twin"], [D, "Twin"]));
      // Only one of them has a talk, so the name is clear enough.
      assert.deepEqual(await s.ids("--with", "Twin"), [plain.roundId]);
      assert.deepEqual(await s.ids("--with", "Twin (roster 2)"), [
        plain.roundId,
      ]);
      const other = await s.saved(["--with", "4", "--me", "cool"]);
      assert.equal(other.talk?.leaguemate, "Twin (roster 4)");
      assert.match(await s.error("--with", "Twin"), /fits rosters 2, 4/);
      // Neither goes by that name now, but both talks were saved under it.
      s.use(users([MATE, "Manager B"], [D, "Manager D"]));
      assert.deepEqual(await s.ids("--with", "twin"), [
        other.roundId,
        plain.roundId,
      ]);
      const wrongPick = await run(
        ["talk", "--with", "4", "--get", "2027 1st from roster 9"],
        {
          env: s.env,
          fetch: fakeFetch(users([MATE, "Twin"], [D, "Twin"])),
        },
      );
      // That list prints each roster ID itself.
      assert.match(wrongPick.text, / 2 \(Twin\), .* 4 \(Twin\),/);
    });

    it("lists the rest when one file is damaged", async () => {
      const s = listing();
      const bad = await s.saved([...withB, "--them-said", SAID]);
      const good = await s.saved([...withD, "--me", "warm"]);
      const path = files(s.dir).find((file) => file.includes(bad.roundId));
      assert.ok(path);
      writeFileSync(path, "damaged");
      const problem = `A saved entry is damaged and was left out: ${bad.roundId.slice(0, 8)}. A corrected or withdrawn round may show in its old form.`;
      const body = await s.document();
      assert.equal(body.complete, false);
      assert.deepEqual(body.problems, [problem]);
      assert.deepEqual(
        body.talks.map((t) => t.id),
        [good.roundId],
      );
      const r = await s.text();
      assert.equal(r.code, 0);
      assert.ok(r.text.startsWith(`${problem}\nManager D, `), r.text);
    });

    it("says when earlier seasons cannot be read", async () => {
      const s = listing();
      await s.saved([...withB, "--me", "warm"]);
      const readable = renew(s);
      s.use(readable);
      const next = await s.saved(
        [...withB, "--me", "cool"],
        "2026-12-01T12:00:00Z",
      );
      // Both seasons' rounds make one talk.
      const [talk] = (await s.document()).talks;
      assert.equal(talk?.rounds.length, 2);
      s.use({ ...readable, [`${SLEEPER}/rosters`]: undefined });
      const body = await s.document();
      assert.equal(body.complete, false);
      assert.deepEqual(body.problems, [
        "Earlier seasons could not be read from Sleeper, so some rounds may be missing. Retry later.",
      ]);
      assert.deepEqual(
        body.talks.map((t) => t.rounds.map((r) => r.id)),
        [[next.roundId]],
      );
    });

    it("reports a storage failure without names or words", async () => {
      const s = listing();
      mkdirSync(join(s.dir, "journal"), { mode: 0o700 });
      symlinkSync(s.dir, join(s.dir, "journal", "a".repeat(64)));
      assert.match(await s.error("--with", "Manager B"), /link/);
      assert.deepEqual(s.calls, []);
    });

    it("keeps words on one line", async () => {
      const s = listing();
      const said = "no\r\ndeal\tyet\u001b[31m 👨‍👩‍👧\u202e";
      const { talk } = await s.saved([
        ...withB,
        "--them-said",
        said,
        "--ended",
        "died",
        "--reason",
        "too\nfar\u0007",
      ]);
      const r = await s.text();
      assert.equal(r.text.split("\n").length, 3, r.text);
      assert.match(r.text, /them: "no deal yet\[31m 👨‍👩‍👧"/);
      assert.match(r.text, /died: "too far" \[/);
      // JSON keeps the words exactly.
      assert.deepEqual((await s.document()).talks, [talk]);
      assert.equal(talk?.rounds[0]?.them.said, said);
    });
  });

  describe("history in a trade answer", () => {
    const D = "700000000000000004";
    const withD = ["--with", "Manager D"];
    const swap = [
      "evaluate",
      "--give",
      "Alpha Runner",
      "--get",
      "Bravo Catcher",
    ];
    const passed = ["--decision", "pass", "--reason", "Too old."];
    const NOTHING = {
      status: "ok",
      reason: null,
      talks: [],
      decisions: [],
      omitted: { talks: 0, decisions: 0 },
    };
    const EARLIER =
      "Past talks and decisions from earlier seasons could not be read. Retry later.";
    const NAMES =
      "Leaguemate names come from each season's roster list, so a team that changed hands shows its later manager.";
    const talksUnread = (season: string) =>
      `Saved talks for ${season} could not be read, so they are not shown. A corrected or withdrawn round may show in its old form.`;
    const damagedTalk = (id: string) =>
      `A saved entry is damaged and was left out: ${id.slice(0, 8)}. A corrected or withdrawn round may show in its old form.`;

    function evaluating() {
      const s = setup();
      let world: Record<string, unknown> = league();
      const text = (
        args: readonly string[] = swap,
        now?: string,
        fetch = fakeFetch(world),
      ) => run(args, { env: s.env, fetch, ...(now !== undefined && { now }) });
      const json = async (...given: Parameters<typeof text>) => {
        const [args = swap, ...rest] = given;
        const r = await text([...args, "--json"], ...rest);
        assert.equal(r.text.split("\n").length, 1, r.text);
        return { code: r.code, body: JSON.parse(r.text) as AnswerEnvelope };
      };
      return {
        ...s,
        text,
        json,
        world: () => world,
        use: (next: Record<string, unknown>) => {
          world = next;
          s.use(next);
        },
        /** The only answer of a run that must work. */
        answer: async (...given: Parameters<typeof text>) => {
          const { code, body } = await json(...given);
          assert.equal(code, 0);
          const [answer, ...more] = body.answers;
          assert.ok(answer);
          assert.deepEqual(more, []);
          return answer;
        },
        decide: async (args: readonly string[] = swap, now?: string) => {
          const r = await text([...args, ...passed], now);
          assert.equal(r.code, 0, r.text);
          assert.match(r.text, /^Saved decision/m);
        },
        /** The one saved file that holds a decision. */
        decisionFile: () => {
          const [path, ...more] = files(s.dir).filter((file) =>
            readFileSync(file, "utf8").includes('"offerId"'),
          );
          assert.ok(path);
          assert.deepEqual(more, []);
          return path;
        },
      };
    }
    /** The verdict of the same trade with nothing saved. */
    const market = async () => (await evaluating().answer()).market;
    const section = (text: string) => {
      const [, after] = text.split("Past talks and decisions:\n");
      assert.ok(after !== undefined, text);
      return after.split("\n").slice(
        0,
        after.split("\n").findIndex((l) => !l.startsWith("  ")),
      );
    };

    it("shows a past talk without being asked", async () => {
      const s = evaluating();
      const loose = await s.saved([...withB, "--get-loose", "a running back"]);
      const other = await s.saved([...withD, "--get", "Bravo Catcher"]);
      const { history } = await s.answer();
      assert.equal(history.status, "ok");
      assert.deepEqual(
        history.talks.map((t) => [t.id, t.matched]),
        [
          // Logged on one day, so the last one logged comes first.
          [other.roundId, { leaguemate: false, assets: ["Bravo Catcher"] }],
          [loose.roundId, { leaguemate: true, assets: [] }],
        ],
      );
      assert.deepEqual(history.talks[1]?.rounds, loose.talk?.rounds);
      // Neither the leaguemate nor the players came up before.
      const unrelated = await s.answer([
        "evaluate",
        "--give",
        "2027 2nd",
        "--get",
        "Foxtrot Catcher",
      ]);
      assert.deepEqual(unrelated.history, NOTHING);
    });

    it("shows a past decision", async () => {
      const s = evaluating();
      await s.decide(swap, "2026-11-14T12:00:00Z");
      assert.deepEqual((await s.answer()).history, {
        ...NOTHING,
        decisions: [
          {
            season: 2026,
            date: "2026-11-14",
            decision: "pass",
            reason: "Too old.",
            leaguemates: ["Manager B"],
            give: ["Alpha Runner"],
            get: ["Bravo Catcher"],
            matched: {
              leaguemate: true,
              assets: ["Alpha Runner", "Bravo Catcher"],
            },
          },
        ],
      });
      // Names are a courtesy: without them nothing is missing.
      s.use({ ...league(), [`${SLEEPER}/users`]: undefined });
      const { history } = await s.answer();
      assert.equal(history.status, "ok");
      assert.deepEqual(history.decisions[0]?.leaguemates, ["roster 2"]);
    });

    it("shows the later of two decisions made in one day first", async () => {
      const s = evaluating();
      await s.decide(swap, "2026-11-14T12:00:00Z");
      const hold = ["--decision", "hold", "--reason", "Wait."];
      await s.text([...swap, ...hold], "2026-11-14T13:00:00Z");
      const { history } = await s.answer();
      assert.deepEqual(
        history.decisions.map((d) => d.decision),
        ["hold", "pass"],
      );
    });

    it("prints a trade with several assets on a side", async () => {
      const s = evaluating();
      const bigger = [
        "evaluate",
        "--give",
        "Alpha Runner, 2027 2nd",
        "--get",
        "Bravo Catcher",
        "--decision",
        "accept",
        "--reason",
        "Worth it.",
      ];
      const r = await s.text(bigger, "2026-11-14T12:00:00Z");
      assert.match(r.text, /^Saved decision/m);
      assert.deepEqual(section((await s.text()).text), [
        '  You accepted on 14 Nov 2026 (Manager B): 2027 2nd (your own) + Alpha Runner for Bravo Catcher. "Worth it."',
        `  ${NAMES}`,
      ]);
    });

    it("dates a decision by the local day", async () => {
      const s = evaluating();
      process.env.TZ = "America/New_York";
      try {
        await s.decide(swap, "2026-11-15T02:00:00Z");
        const { history } = await s.answer();
        assert.equal(history.decisions[0]?.date, "2026-11-14");
      } finally {
        process.env.TZ = "UTC";
      }
    });

    it("never matches a player who was only a hypothetical cut", async () => {
      const s = evaluating();
      const rosters = (
        league()[`${SLEEPER}/rosters`] as { roster_id: number }[]
      ).map((r) => (r.roster_id === 6 ? { ...r, players: ["101", "105"] } : r));
      s.use(league({ [`${SLEEPER}/rosters`]: rosters }));
      await s.decide([...swap, "--cut", "Echo Tight"]);
      const { history } = await s.answer([
        "evaluate",
        "--give",
        "Echo Tight",
        "--get",
        "Delta Thrower",
      ]);
      assert.deepEqual(history, NOTHING);
    });

    it("finds history after the league renews", async () => {
      const s = evaluating();
      const { roundId } = await s.saved([...withB, "--me", "warm"]);
      const pick = ["2027 1st from roster 4", "--with", "4"];
      await s.decide(["evaluate", "--give", "Alpha Runner", "--get", ...pick]);
      // Manager B holds another roster number now, and roster 4 a new manager.
      const world = {
        ...renew(s),
        [`${NEXT_URL}/rosters`]: [
          { roster_id: 1, owner_id: "700000000000000001", players: ["107"] },
          { roster_id: 2, owner_id: null, players: ["103"] },
          { roster_id: 3, owner_id: MATE, players: ["102"] },
          { roster_id: 4, owner_id: "700000000000000005", players: ["104"] },
          { roster_id: 5, owner_id: D, players: ["106"] },
          { roster_id: 6, owner_id: USER, players: ["101"] },
        ],
      };
      s.use(world);
      const later = "2026-12-01T12:00:00Z";
      const fetch = fakeFetch(world);
      const { history } = await s.answer(swap, later, fetch);
      assert.equal(history.status, "ok");
      assert.deepEqual(
        history.talks.map((t) => [t.id, t.matched.leaguemate]),
        [[roundId, true]],
      );
      assert.deepEqual(
        history.decisions.map((d) => [d.season, d.leaguemates, d.matched]),
        [
          [
            2026,
            ["Manager D"],
            { leaguemate: false, assets: ["Alpha Runner"] },
          ],
        ],
      );
      const times = (url: string) =>
        fetch.calls.filter((call) => call === url).length;
      // Evaluating reads this season's league and rosters, and history reuses them.
      assert.equal(times(NEXT_URL), 1);
      assert.equal(times(`${NEXT_URL}/rosters`), 1);
      assert.equal(times(`${SLEEPER}/rosters`), 1);
      // Nothing was decided this season, so nobody needs naming in it.
      assert.equal(times(`${NEXT_URL}/users`), 0);
      assert.equal(times(`${SLEEPER}/users`), 1);

      const moved =
        "2027 1st (Manager D's) (that team has a different manager now)";
      const again = ["evaluate", "--give", "Alpha Runner", "--get", ...pick];
      const held = await s.answer(again, later);
      assert.deepEqual(held.history.decisions[0]?.matched.assets, [
        "Alpha Runner",
        moved,
      ]);
      assert.deepEqual(section((await s.text(again, later)).text), [
        '  You passed on 19 Nov 2026 (Manager D): Alpha Runner for 2027 1st (Manager D\'s). "Too old."',
        `    ${moved}`,
        `  ${NAMES}`,
      ]);
    });

    it("leaves the verdict alone", async () => {
      const s = evaluating();
      s.use(league(matchupRoutes()));
      const before = await s.answer();
      assert.equal(before.weeklyPoints.status, "ok");
      assert.deepEqual(before.history, NOTHING);
      await s.saved(example);
      await s.decide();
      const { history, ...after } = await s.answer();
      assert.equal(history.talks.length, 1);
      assert.equal(history.decisions.length, 1);
      assert.deepEqual({ ...after, history: NOTHING }, before);
    });

    it("prints history in the text report", async () => {
      const s = evaluating();
      const plain = await s.text();
      assert.doesNotMatch(plain.text, /Past talks/);
      const { roundId } = await s.saved([
        ...withB,
        "--give",
        "Alpha Runner",
        "--them",
        "cold",
        "--them-said",
        "wants\na 1st",
      ]);
      await s.decide(swap, "2026-11-14T12:00:00Z");
      const id = `[${roundId.slice(0, 8)}]`;
      const lines = [
        `  Manager B, 19 Nov 2026, 1 round, open ${id}`,
        `    19 Nov  you give Alpha Runner; you get not said ${id}`,
        '            you: not said    them: cold, "wants a 1st"',
        '  You passed on 14 Nov 2026 (Manager B): Alpha Runner for Bravo Catcher. "Too old."',
        `  ${NAMES}`,
      ];
      const r = await s.text();
      assert.equal(r.code, 0);
      assert.equal(
        r.text,
        plain.text.replace(
          ATTRIBUTION,
          ["Past talks and decisions:", ...lines, ATTRIBUTION].join("\n"),
        ),
      );
      // A trade with nothing in common stays as it was.
      const other = ["--give", "2027 2nd", "--get", "Foxtrot Catcher"];
      const quiet = await s.text(["evaluate", ...other]);
      assert.doesNotMatch(quiet.text, /Past talks/);
    });

    it("keeps a decision's reason on one line", async () => {
      const s = evaluating();
      const reason = "no\ndeal\u001b[31m";
      await s.text([...swap, "--decision", "hold", "--reason", reason]);
      const [line] = section((await s.text()).text);
      assert.equal(
        line,
        '  You held on 19 Nov 2026 (Manager B): Alpha Runner for Bravo Catcher. "no deal[31m"',
      );
    });

    it("counts what it leaves out", async () => {
      const s = evaluating();
      for (const day of [1, 2, 3, 4, 5, 6, 7])
        await s.saved([
          ...withB,
          "--me",
          "warm",
          "--new",
          "--on",
          `2026-11-0${String(day)}`,
        ]);
      const text = async () => section((await s.text()).text).at(-1);
      assert.equal(
        await text(),
        "  Not shown: 2 talks. `talks` and `review` list them all.",
      );
      for (const day of [13, 14, 15, 16, 17, 18])
        await s.decide(swap, `2026-11-${String(day)}T12:00:00Z`);
      const { history } = await s.answer();
      assert.deepEqual(history.omitted, { talks: 2, decisions: 1 });
      assert.equal(history.decisions[0]?.date, "2026-11-18");
      assert.equal(
        await text(),
        "  Not shown: 2 talks and 1 decision. `talks` and `review` list them all.",
      );
    });

    /** Offers 71 from Manager B and 72 from Manager D. */
    function inbox(dir: string) {
      const player = (playerId: string, from: number, to: number) => ({
        kind: "player",
        label: playerId,
        playerId,
        senderRosterId: from,
        recipientRosterId: to,
      });
      const offer = (id: string, rosterId: number, playerId: string) => ({
        transactionId: id,
        direction: "incoming",
        partner: `Partner ${id}`,
        participantRosterIds: [6, rosterId],
        consenterRosterIds: [rosterId],
        warnings: [],
        unresolvedFaab: [],
        sends: [player("101", 6, rosterId)],
        receives: [player(playerId, rosterId, 6)],
      });
      mkdirSync(join(dir, "sleeper"));
      writeFileSync(
        join(dir, "sleeper", "latest.json"),
        JSON.stringify({
          leagueId: LEAGUE,
          userId: USER,
          myRosterId: 6,
          retrievedAt: "2026-11-19T11:00:00Z",
          possiblyTruncated: false,
          warnings: [],
          offers: [offer("71", 2, "102"), offer("72", 4, "104")],
        }),
      );
    }

    it("gives each offer its own history", async () => {
      const s = evaluating();
      inbox(s.dir);
      const b = await s.saved([...withB, "--me", "warm"]);
      const d = await s.saved([...withD, "--me", "cool"]);
      const all = ["evaluate", "--offers"];
      const { body } = await s.json(all);
      assert.deepEqual(
        body.answers.map((a) => [
          a.offer?.id,
          a.history.talks.map((t) => t.id),
        ]),
        [
          ["71", [b.roundId]],
          ["72", [d.roundId]],
        ],
      );
      const { text } = await s.text(all);
      const [, first = "", second = ""] = text.split(/^\[INCOMING\]/mu);
      assert.match(first, /offer 71\n[^]*\nPast talks.*:\n {2}Manager B, /);
      assert.doesNotMatch(first, /Manager D/);
      assert.match(second, /offer 72\n[^]*\nPast talks.*:\n {2}Manager D, /);
      assert.doesNotMatch(second, /Manager B/);
      const one = await s.text(["evaluate", "--offer", "72"]);
      assert.equal(one.text.split("Past talks").length, 2);
      assert.match(one.text, /Manager D, /);
      assert.doesNotMatch(one.text, /Manager B/);
    });

    it("keeps history out of saved decisions", async () => {
      for (const offered of [false, true]) {
        const s = evaluating();
        inbox(s.dir);
        const damaged = await s.saved([...withD, "--me", "warm"]);
        const path = files(s.dir)[0];
        assert.ok(path);
        await s.saved([...withB, "--them-said", SAID]);
        writeFileSync(path, "damaged");
        const { code, body } = await s.json(
          offered
            ? ["evaluate", "--offer", "71", "--record", "71", ...passed]
            : [...swap, ...passed],
        );
        assert.equal(code, 0);
        const [printed] = body.answers;
        assert.ok(printed);
        const { history, ...answer } = printed;
        assert.equal(history.talks[0]?.rounds[0]?.them.said, SAID);
        // Read before saving, so a decision is not its own history.
        assert.deepEqual(history.decisions, []);
        const caveat = damagedTalk(damaged.roundId);
        assert.equal(answer.caveats.filter((c) => c === caveat).length, 1);
        const saved = readFileSync(s.decisionFile(), "utf8");
        assert.doesNotMatch(saved, /"history"|PrivateWords|is damaged/);
        const { record } = JSON.parse(saved) as {
          record: { offerEvidence: { answer: unknown } };
        };
        assert.deepEqual(record.offerEvidence.answer, {
          ...answer,
          caveats: answer.caveats.filter((c) => c !== caveat),
        });
        const next = await s.json(swap);
        assert.equal(next.body.answers[0]?.history.decisions.length, 1);
      }
    });

    it("asks Sleeper for nothing more when nothing was ever saved", async () => {
      const s = evaluating();
      const world = renew(s);
      const fetch = fakeFetch(world);
      const answer = await s.answer(swap, undefined, fetch);
      assert.deepEqual(answer.history, NOTHING);
      assert.deepEqual(answer.market, await market());
      assert.ok(!fetch.calls.some((url) => url.includes("/users")));
      assert.ok(!fetch.calls.some((url) => url.includes(LEAGUE)));
      for (const url of [NEXT_URL, `${NEXT_URL}/rosters`])
        assert.equal(fetch.calls.filter((call) => call === url).length, 1);
    });

    /** What an answer says about history it could not fully read. */
    async function checkProblem(
      s: ReturnType<typeof evaluating>,
      status: string,
      reason: string,
      now?: string,
      fetch?: ReturnType<typeof fakeFetch>,
    ) {
      const answer = await s.answer(swap, now, fetch);
      assert.equal(answer.history.status, status);
      assert.equal(answer.history.reason, reason);
      assert.equal(answer.caveats.filter((c) => c === reason).length, 1);
      assert.deepEqual(answer.market, await market());
      const r = await s.text(swap, now, fetch);
      assert.equal(r.code, 0);
      assert.equal(section(r.text)[0], `  ${reason}`);
      return answer.history;
    }

    it("says when earlier seasons could not be read", async () => {
      const s = evaluating();
      const earlier = await s.saved([...withB, "--me", "warm"]);
      const readable = renew(s);
      s.use(readable);
      const next = await s.saved([...withB, "--me", "cool"]);
      const rounds = async () =>
        (await checkProblem(s, "partial", EARLIER)).talks.map((t) =>
          t.rounds.map((r) => r.id),
        );
      s.use({ ...readable, [`${SLEEPER}/rosters`]: undefined });
      assert.deepEqual(await rounds(), [[next.roundId]]);
      // The rosters were read, so that season's log can still be.
      s.use({ ...readable, [SLEEPER]: undefined });
      assert.deepEqual(await rounds(), [[earlier.roundId, next.roundId]]);
    });

    it("survives a response whose body cannot be closed", async () => {
      const s = evaluating();
      const { roundId } = await s.saved([...withB, "--me", "cool"]);
      await s.decide();
      /** Serves the world, but reading `broken` throws no NetworkError. */
      const except = (broken: string) => {
        const served = fakeFetch(s.world());
        const cancel = () => {
          throw new RangeError("PrivateWords");
        };
        return Object.assign(
          (url: string, init: RequestInit) =>
            url === broken
              ? Promise.resolve(
                  new Response(new ReadableStream({ cancel }), { status: 500 }),
                )
              : served(url, init),
          { calls: served.calls, inits: served.inits },
        );
      };
      const unnamed = await s.answer(
        swap,
        undefined,
        except(`${SLEEPER}/users`),
      );
      assert.equal(unnamed.history.status, "ok");
      assert.deepEqual(unnamed.history.decisions[0]?.leaguemates, ["roster 2"]);

      s.use({ ...renew(s), [`${NEXT_URL}/users`]: undefined });
      const earlier = except(`${SLEEPER}/rosters`);
      const shown = await checkProblem(
        s,
        "partial",
        EARLIER,
        undefined,
        earlier,
      );
      assert.deepEqual([shown.talks, shown.decisions], [[], []]);
      s.use({
        ...s.world(),
        [`${NEXT_URL}/users`]: [{ user_id: MATE, display_name: "Manager B" }],
      });
      const next = await s.saved([...withB, "--me", "warm"]);
      assert.equal(next.talk?.id, roundId);
      const { talks } = await checkProblem(
        s,
        "partial",
        EARLIER,
        undefined,
        earlier,
      );
      assert.deepEqual(
        talks.map((t) => t.rounds.map((r) => r.id)),
        [[next.roundId]],
      );
    });

    it("skips a damaged talk file", async () => {
      const s = evaluating();
      const bad = await s.saved([...withB, "--them-said", SAID]);
      const [path] = files(s.dir);
      assert.ok(path);
      const good = await s.saved([...withB, "--me", "warm", "--new"]);
      writeFileSync(path, "damaged");
      const { talks } = await checkProblem(
        s,
        "partial",
        damagedTalk(bad.roundId),
      );
      assert.deepEqual(
        talks.map((t) => t.id),
        [good.roundId],
      );
    });

    it("prints a problem even when nothing matches", async () => {
      const s = evaluating();
      const { roundId } = await s.saved([...withB, "--me", "warm"]);
      const [path] = files(s.dir);
      assert.ok(path);
      writeFileSync(path, "damaged");
      const { text } = await s.text();
      assert.deepEqual(section(text), [`  ${damagedTalk(roundId)}`]);
    });

    it("leaves out a season whose decisions cannot be read", async () => {
      const reason = (season: string) =>
        `Saved decisions for ${season} could not be read, so they are not shown.`;
      const s = evaluating();
      await s.decide(swap, "2026-11-14T12:00:00Z");
      const { roundId } = await s.saved([...withB, "--me", "warm"]);
      const path = s.decisionFile();
      writeFileSync(path, "damaged");
      const shown = await checkProblem(s, "partial", reason("2026"));
      assert.deepEqual(shown.decisions, []);
      assert.deepEqual(
        shown.talks.map((t) => t.id),
        [roundId],
      );
      // The other season's decisions are still shown.
      const readable = renew(s);
      s.use(readable);
      await s.decide(swap, "2026-11-18T12:00:00Z");
      const both = await checkProblem(s, "partial", reason("2026"));
      assert.deepEqual(
        both.decisions.map((d) => d.season),
        [2027],
      );
      s.use({ ...readable, [SLEEPER]: undefined });
      await checkProblem(s, "partial", `${EARLIER} ${reason("one season")}`);
    });

    it("leaves out a season whose talks cannot be read", async () => {
      const s = evaluating();
      await s.saved([...withB, "--me", "warm"]);
      const [path] = files(s.dir);
      assert.ok(path);
      await s.decide(swap, "2026-11-14T12:00:00Z");
      chmodSync(dirname(path), 0o755);
      const { talks, decisions } = await checkProblem(
        s,
        "partial",
        talksUnread("2026"),
      );
      assert.deepEqual(talks, []);
      assert.equal(decisions.length, 1);
      // With the decisions refused too, nothing was read at all.
      chmodSync(dirname(s.decisionFile()), 0o755);
      await checkProblem(
        s,
        "unavailable",
        "Past talks and decisions could not be read. Journal directory needs owner-private permissions.",
      );
    });

    it("says a withdrawn round may show when its withdrawal is unreadable", async () => {
      const s = evaluating();
      const { roundId } = await s.saved([...withB, "--me", "warm"]);
      const earlier = new Set(files(s.dir));
      s.use(renew(s));
      await s.saved(["--retract", roundId, "--reason", "Misheard."]);
      assert.deepEqual((await s.answer()).history, NOTHING);
      const [withdrawal, ...more] = files(s.dir).filter(
        (path) => !earlier.has(path),
      );
      assert.ok(withdrawal);
      assert.deepEqual(more, []);
      chmodSync(dirname(withdrawal), 0o755);
      const { talks } = await checkProblem(s, "partial", talksUnread("2027"));
      assert.deepEqual(
        talks.map((t) => t.id),
        [roundId],
      );
    });

    it("answers without a caveat where a journal could not be saved", async () => {
      const s = evaluating();
      mkdirSync(join(s.dir, ".git"));
      const answer = await s.answer();
      assert.deepEqual(answer.history, NOTHING);
      assert.doesNotMatch(answer.caveats.join("\n"), /Past talks/);
      const refused = await s.text([...swap, ...passed]);
      assert.equal(refused.code, 1);
      assert.match(refused.text, /outside a Git repository/);
      assert.deepEqual(files(s.dir), []);
    });

    it("answers when the journal is unsafe to read", async () => {
      const s = evaluating();
      mkdirSync(join(s.dir, "journal"), { mode: 0o755 });
      chmodSync(join(s.dir, "journal"), 0o755);
      const fetch = fakeFetch(s.world());
      const history = await checkProblem(
        s,
        "unavailable",
        "Past talks and decisions could not be read. Journal directory needs owner-private permissions.",
        undefined,
        fetch,
      );
      assert.deepEqual([history.talks, history.decisions], [[], []]);
      assert.ok(!fetch.calls.some((url) => url.includes("/users")));
    });
  });
});
