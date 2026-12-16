import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { CliError, main, parseAssets } from "./cli.ts";
import {
  fakeFetch,
  IDS_CSV,
  PICKS_CSV,
  PLAYERS,
  PLAYERS_CSV,
  playersCsv,
  SHA_NEW,
  SHA_OLD,
  table,
} from "./testing/fixtures.ts";
import { ATTRIBUTION } from "./values/dynastyprocess.ts";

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

const root = mkdtempSync(join(tmpdir(), "dynasty-gm-cli-"));
after(() => {
  rmSync(root, { recursive: true, force: true });
});
let count = 0;

/** A private directory holding a synthetic league config. */
function workspace(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = join(root, String(count++));
  mkdirSync(dir);
  const path = join(dir, "league.json");
  writeFileSync(
    path,
    JSON.stringify({ leagueId: LEAGUE, userId: USER, account: "manager_l" }),
  );
  return { dir, env: { DYNASTY_GM_CONFIG: path } };
}

async function run(
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    fetch?: ReturnType<typeof fakeFetch>;
  } = {},
): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await main(args, {
    env: options.env ?? workspace().env,
    fetch: options.fetch ?? fakeFetch(routes()),
    now: () => new Date("2026-11-19T12:00:00Z"),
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
      /Bravo Catcher \(WR, 25\.0\) +6,000 +5,400 {2}surplus -10%/,
    );
    assert.match(
      text,
      /Alpha Runner \(RB, 23\.4\) +8,000 +8,800 {2}need \+10%/,
    );
    assert.match(text, /2027 Mid 1st +2,027 +2,027/);
    assert.match(
      text,
      /Verdict: Strong accept \(\+50% margin, high confidence\)/,
    );
    assert.match(text, /Need: your RB starters rank 4 of 6/);
    assert.match(
      text,
      /2027 1st: draft slot unknown, valued as a mid-round pick\./,
    );
    assert.ok(text.endsWith(ATTRIBUTION));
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
    assert.match(text, /2028 2nd +193 +193/);
    assert.match(text, /Verdict withheld/);
    assert.doesNotMatch(text, /Verdict: (Strong|Lean)/);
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
        text: "The offer snapshot belongs to a different league, account, or roster. Re-run the reader.",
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
    assert.match(text, /^Evaluator: age curve \+ pick tiers +0 of 1 /m);
    assert.match(text, /6 to 18 months ago +0 of 1/);
    assert.match(text, /under 6 months ago +0 of 0\s*$/m);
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
    ["review", "--days", "0"],
    ["evaluate", "--offers", "--record", "42", "--decision", "accept"],
  ]) {
    const r = await run(args, { fetch: fakeFetch({}) });
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.text, /HTTP 404/);
  }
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
    { complete = true, divisions = 0, exactTie = false, type = 2 } = {},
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
