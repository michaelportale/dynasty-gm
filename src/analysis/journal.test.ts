import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { ValueTable, parsePlayerIds } from "../values/dynastyprocess.ts";
import {
  table,
  SHA_NEW,
  PLAYERS,
  PICKS,
  playersCsv,
  picksCsv,
  IDS_CSV,
} from "../testing/fixtures.ts";
import type { Trade } from "../domain/types.ts";
import { scoreTrade } from "./evaluator.ts";
import {
  saveDecision,
  readDecisions,
  reviewDecisions,
  renderDecisionReview,
} from "./journal.ts";

const scope = { leagueId: "demo-league", userId: "demo-user", rosterId: 1 };
const decidedAt = "2026-11-14T12:00:00.000Z";
const snapshot = { sha: SHA_NEW, committedAt: "2026-11-13T12:00:00.000Z" };
const trade: Trade = {
  leagueId: scope.leagueId,
  id: "offer/1",
  completedAt: decidedAt,
  sides: [
    {
      rosterId: 1,
      sends: [{ asset: { kind: "player", playerId: "102" }, toRosterId: 2 }],
    },
    {
      rosterId: 2,
      sends: [{ asset: { kind: "player", playerId: "101" }, toRosterId: 1 }],
    },
  ],
};
const input = {
  trade,
  observedAt: decidedAt,
  decidedAt,
  decision: "pass" as const,
  reason: "Keep a starting receiver.",
  unresolvedFaab: [],
  market: { snapshot, format: "1qb" as const, asOf: "2026-11-13" },
  baseline: scoreTrade(trade, {
    rosterId: 1,
    evaluationTime: decidedAt,
    values: table(),
  }),
  rosterEvidence: { starters: ["102"] },
  offerEvidence: { direction: "incoming" },
};
function sandbox(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "journal-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return {
    directory: join(root, "journal"),
    now: new Date("2026-11-30T00:00:00Z"),
  };
}
test("keeps immutable terms, context and decision, dedupes retries and isolates accounts", (t) => {
  const o = sandbox(t);
  const first = saveDecision(scope, input, o);
  assert.ok(first.created);
  const later = {
    ...input,
    decidedAt: "2026-11-15T12:00:00Z",
    trade: { ...trade, sides: [trade.sides[1], trade.sides[0]] as const },
  };
  assert.deepEqual(saveDecision(scope, later, o), {
    id: first.id,
    created: false,
  });
  assert.throws(
    () => saveDecision(scope, { ...later, reason: "A conflicting reason" }, o),
    /conflict/i,
  );
  assert.equal(readDecisions({ ...scope, userId: "other" }, o).length, 0);
  assert.throws(
    () => saveDecision({ ...scope, leagueId: "other" }, input, o),
    /scope|league/i,
  );
  const [saved] = readDecisions(scope, o);
  assert.equal(saved?.decidedAt, decidedAt);
  assert.deepEqual(saved.rosterEvidence, input.rosterEvidence);
  assert.deepEqual(saved.baseline, input.baseline);
  assert.ok(
    saveDecision(scope, { ...input, unresolvedFaab: [{ amount: 10 }] }, o)
      .created,
  );
  assert.ok(saveDecision(scope, { ...input, decision: "hold" }, o).created);
  assert.equal(statSync(o.directory).mode & 0o777, 0o700);
});
test("competing processes cannot overwrite the winning reason", async (t) => {
  const o = sandbox(t);
  const js =
    "import { saveDecision } from " +
    JSON.stringify(new URL("./journal.ts", import.meta.url).href) +
    ";const [scope,input,dir,now]=JSON.parse(process.argv[1]);saveDecision(scope,input,{directory:dir,now:new Date(now)})";
  const results = await Promise.allSettled(
    ["alpha", "beta"].map((reason) =>
      promisify(execFile)(process.execPath, [
        "--input-type=module",
        "-e",
        js,
        JSON.stringify([scope, { ...input, reason }, o.directory, o.now]),
      ]),
    ),
  );
  assert.deepEqual(results.map((x) => x.status).sort(), [
    "fulfilled",
    "rejected",
  ]);
  assert.equal(readDecisions(scope, o).length, 1);
});
test("rejects future or invalid times, insecure paths, linked files and damaged evidence", (t) => {
  const o = sandbox(t);
  for (const time of [
    "2026-12-02T00:00:00Z",
    "2026-02-30T00:00:00Z",
    "yesterday",
  ])
    assert.throws(() => saveDecision(scope, { ...input, decidedAt: time }, o));
  for (const retrievedAt of ["2026-01-01T00:00:00Z", "2027-01-01T00:00:00Z"]) {
    assert.throws(
      () => saveDecision(scope, { ...input, retrievedAt }, o),
      /time/i,
    );
  }
  assert.throws(
    () =>
      saveDecision(scope, input, {
        ...o,
        directory: join(process.cwd(), ".local", "journal"),
      }),
    /git|repository/i,
  );
  mkdirSync(o.directory, { mode: 0o755 });
  chmodSync(o.directory, 0o755);
  assert.throws(() => saveDecision(scope, input, o), /private|permission/i);
  chmodSync(o.directory, 0o700);
  const link = o.directory + "-link";
  symlinkSync(o.directory, link);
  assert.throws(
    () => saveDecision(scope, input, { ...o, directory: join(link, "child") }),
    /link/i,
  );
  saveDecision(scope, input, o);
  const name = readdirSync(o.directory, {
    recursive: true,
    encoding: "utf8",
  }).find((x) => x.endsWith(".json"));
  assert.ok(name);
  const path = join(o.directory, name);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const data = readFileSync(path, "utf8");
  writeFileSync(path, data.replace(input.reason, "silently changed"));
  assert.throws(() => readDecisions(scope, o), /integrity|corrupt/i);
  rmSync(path);
  symlinkSync(link, path);
  assert.throws(() => readDecisions(scope, o));
});
test("reads past the files macOS leaves, and still refuses anything else", (t) => {
  const o = sandbox(t);
  saveDecision(scope, input, o);
  const [folder] = readdirSync(o.directory);
  assert.ok(folder);
  for (const name of [".DS_Store", "._.DS_Store"])
    writeFileSync(join(o.directory, folder, name), "finder");
  assert.equal(readDecisions(scope, o).length, 1);
  writeFileSync(join(o.directory, folder, "notes.txt"), "stray");
  assert.throws(() => readDecisions(scope, o), /Unexpected file/);
});
test("compares the fixed horizon using only dated quotes; holds and passes keep the given side", async (t) => {
  const o = sandbox(t);
  for (const decision of ["pass", "hold", "accept"] as const)
    saveDecision(scope, { ...input, decision }, o);
  const cutoffs: string[] = [];
  const source = {
    asOf: (at: string) => {
      cutoffs.push(at);
      return Promise.resolve({
        ...snapshot,
        committedAt: "2026-11-20T00:00:00Z",
      });
    },
    table: () => Promise.resolve(table({ date: "2026-11-20" })),
  };
  const immature = await reviewDecisions(scope, 30, source, o);
  assert.ok(immature.every((r) => r.status === "immature"));
  assert.deepEqual(cutoffs, []);
  const rows = await reviewDecisions(scope, 7, source, o);
  assert.ok(cutoffs.every((c) => c === "2026-11-21T12:00:00.000Z"));
  assert.deepEqual(rows.map((r) => r.grade).sort(), [
    "favorable",
    "unfavorable",
    "unfavorable",
  ]);
  assert.match(renderDecisionReview(rows).join("\n"), /outcome unknown/i);
  for (const committedAt of ["2026-11-22T12:00:00Z", "2026-11-01T00:00:00Z"]) {
    const gaps = await reviewDecisions(
      scope,
      7,
      { ...source, asOf: () => Promise.resolve({ ...snapshot, committedAt }) },
      o,
    );
    assert.ok(gaps.every((r) => r.status === "unavailable"));
  }
  await assert.rejects(reviewDecisions(scope, 0, source, o));
});
test("used, unquoted, extrapolated picks and unsupported FAAB leave a gap", async (t) => {
  const o = sandbox(t);
  for (const season of [2026, 2033])
    saveDecision(
      scope,
      {
        ...input,
        trade: {
          ...trade,
          sides: [
            trade.sides[0],
            {
              rosterId: 2,
              sends: [
                {
                  asset: {
                    kind: "draft_pick",
                    season,
                    round: 1,
                    originalRosterId: 2,
                  },
                  toRosterId: 1,
                },
              ],
            },
          ],
        },
      },
      o,
    );
  saveDecision(scope, { ...input, unresolvedFaab: [{ amount: 7 }] }, o);
  const rows = await reviewDecisions(
    scope,
    7,
    {
      asOf: () =>
        Promise.resolve({ ...snapshot, committedAt: "2026-11-20T00:00:00Z" }),
      table: () => Promise.resolve(table({ date: "2026-11-20" })),
    },
    o,
  );
  assert.ok(
    rows.every((r) => r.status === "unavailable" && r.grade === undefined),
  );
});

test("review readback identifies the original baseline, observation and market; ignores future-dated scrapes", async (t) => {
  const o = sandbox(t);
  saveDecision(scope, input, o);
  const rows = await reviewDecisions(
    scope,
    7,
    {
      asOf: () =>
        Promise.resolve({ ...snapshot, committedAt: "2026-11-19T00:00:00Z" }),
      table: () => Promise.resolve(table({ date: "2026-11-20" })),
    },
    o,
  );
  assert.equal(rows[0]?.status, "unavailable");
  const text = renderDecisionReview(rows).join("\n");
  assert.match(text, /^Roster 1 → Roster 2: player 102$/m);
  for (const detail of [
    input.baseline.direction,
    input.market.asOf,
    input.observedAt,
    "6000",
    "8000",
  ])
    assert.ok(text.includes(detail));
});

test("withheld and incomplete legacy baselines never present directions or partial market totals", async (t) => {
  const cases = [
    { assessment: { status: "withheld" as const, cuts: [] } },
    { baseline: { ...input.baseline, confidence: "low" as const } },
    { offerEvidence: { assessment: "withheld" } },
    { unresolvedFaab: [{ amount: 3 }] },
    { market: { ...input.market, asOf: "2026-10-20" } },
  ];
  for (const evidence of cases) {
    const o = sandbox(t);
    saveDecision(scope, { ...input, ...evidence }, o);
    const rows = await reviewDecisions(
      scope,
      60,
      {
        asOf: () => Promise.resolve(undefined),
        table: () => Promise.resolve(table()),
      },
      o,
    );
    const text = renderDecisionReview(rows).join("\n");
    assert.match(text, /initial baseline.*withheld/i);
    assert.ok(!text.includes(input.baseline.direction));
    assert.ok(!text.includes("market receive 8000"));
  }
});
test("explicit cut assets affect only the hold side, are deduped and can block grading", async (t) => {
  const o = sandbox(t);
  const record = (cuts: string[]) =>
    saveDecision(
      scope,
      { ...input, assessment: { status: "supported", cuts } },
      o,
    );
  assert.ok(record([]).created);
  assert.ok(record(["103", "104"]).created);
  assert.equal(record(["104", "103"]).created, false);
  assert.ok(record(["unknown"]).created);
  const source = {
    asOf: () =>
      Promise.resolve({ ...snapshot, committedAt: "2026-11-20T00:00:00Z" }),
    table: () => Promise.resolve(table({ date: "2026-11-20" })),
  };
  const rows = await reviewDecisions(scope, 7, source, o);
  const cost = rows.find((r) => r.record.assessment?.cuts.length === 2);
  assert.ok(cost);
  assert.equal(cost.grade, "favorable");
  assert.equal(cost.give, 13000);
  assert.deepEqual(cost.record.sides, trade.sides);
  assert.match(
    renderDecisionReview([cost]).join("\n"),
    /hypothetical cuts.*103.*104/i,
  );
  assert.equal(
    rows.find((r) => r.record.assessment?.cuts.includes("unknown"))?.status,
    "unavailable",
  );
});
test("pick-only horizons check the pick scrape independently of the player file", async (t) => {
  const o = sandbox(t);
  const pick = (originalRosterId: number, round: number) => ({
    kind: "draft_pick" as const,
    season: 2028,
    round,
    originalRosterId,
  });
  saveDecision(
    scope,
    {
      ...input,
      trade: {
        ...trade,
        sides: [
          { rosterId: 1, sends: [{ asset: pick(1, 1), toRosterId: 2 }] },
          { rosterId: 2, sends: [{ asset: pick(2, 2), toRosterId: 1 }] },
        ],
      },
    },
    o,
  );
  for (const [date, pickDate, status] of [
    ["2026-11-20", "2026-11-24", "unavailable"],
    ["2026-11-20", "2026-10-24", "unavailable"],
    ["2026-10-01", "2026-11-20", "graded"],
  ] as const) {
    const values = new ValueTable({
      playersCsv: playersCsv(date, PLAYERS),
      picksCsv: picksCsv(pickDate, PICKS),
      format: "1qb",
      sleeperIdByFpId: parsePlayerIds(IDS_CSV),
    });
    const [result] = await reviewDecisions(
      scope,
      7,
      {
        asOf: () =>
          Promise.resolve({ ...snapshot, committedAt: "2026-11-20T00:00:00Z" }),
        table: () => Promise.resolve(values),
      },
      o,
    );
    assert.equal(result?.status, status);
  }
});

test("this year's pick is graded until its rookie draft starts", async (t) => {
  const o = { ...sandbox(t), now: new Date("2027-09-01T00:00:00Z") };
  const pick = {
    kind: "draft_pick" as const,
    season: 2027,
    round: 1,
    originalRosterId: 2,
  };
  saveDecision(
    scope,
    {
      ...input,
      trade: {
        ...trade,
        sides: [
          trade.sides[0],
          { rosterId: 2, sends: [{ asset: pick, toRosterId: 1 }] },
        ],
      },
    },
    o,
  );
  const assumed = "Assumes the 2027 rookie draft had not started";
  for (const [until, draft, status, assumes] of [
    // Last year's cutoff needs no draft state at all.
    ["2026-12-31", undefined, "graded", false],
    ["2027-01-05", undefined, "graded", true],
    ["2027-03-31", undefined, "graded", true],
    ["2027-04-01", undefined, "unavailable", false],
    ["2027-05-01", { started: false }, "graded", false],
    [
      "2027-05-01",
      { started: true, at: "2027-05-02T00:00:00.000Z" },
      "graded",
      false,
    ],
    [
      "2027-05-02",
      { started: true, at: "2027-05-02T00:00:00.000Z" },
      "unavailable",
      false,
    ],
    // A known draft beats the calendar, even in January.
    [
      "2027-01-05",
      { started: true, at: "2027-01-04T00:00:00.000Z" },
      "unavailable",
      false,
    ],
    ["2027-01-05", { started: true }, "unavailable", false],
  ] as const) {
    const asked: number[] = [];
    const [row] = await reviewDecisions(
      scope,
      { until },
      {
        asOf: () =>
          Promise.resolve({ ...snapshot, committedAt: until + "T00:00:00Z" }),
        table: () => Promise.resolve(table({ date: until })),
      },
      {
        ...o,
        rookieDraft: (season) => {
          asked.push(season);
          return Promise.resolve(draft);
        },
      },
    );
    const label = `${until} ${JSON.stringify(draft)}`;
    assert.equal(row?.status, status, label);
    assert.equal(row.detail.includes(assumed), assumes, label);
    assert.deepEqual(asked, until.startsWith("2026") ? [] : [2027], label);
  }
});

test("a pick listed by third is graded only when every third agrees", async (t) => {
  // 2027 firsts are quoted at 4,613 early, 2,027 middle and 1,001 late.
  for (const [value, status, detail] of [
    [6000, "graded", /early, middle and late prices all give this grade/],
    [500, "graded", /early, middle and late prices all give this grade/],
    [3000, "unavailable", /depends on where in the round/],
  ] as const) {
    const o = sandbox(t);
    saveDecision(
      scope,
      {
        ...input,
        trade: {
          ...trade,
          sides: [
            trade.sides[0],
            {
              rosterId: 2,
              sends: [
                {
                  asset: {
                    kind: "draft_pick",
                    season: 2027,
                    round: 1,
                    originalRosterId: 2,
                  },
                  toRosterId: 1,
                },
              ],
            },
          ],
        },
      },
      o,
    );
    const [row] = await reviewDecisions(
      scope,
      7,
      {
        asOf: () =>
          Promise.resolve({ ...snapshot, committedAt: "2026-11-20T00:00:00Z" }),
        table: () =>
          Promise.resolve(
            table({
              date: "2026-11-20",
              players: [["Bravo Catcher", "WR", 25, value, "9002"]],
            }),
          ),
      },
      o,
    );
    assert.equal(row?.status, status, String(value));
    assert.match(row.detail, detail);
    if (status === "graded") {
      assert.equal(row.get, 2027);
      assert.equal(row.grade, value > 2027 ? "favorable" : "unfavorable");
    }
  }
});

/** The review text for whatever is saved in `o`, with no later prices. */
async function reviewText(o: ReturnType<typeof sandbox>): Promise<string> {
  const rows = await reviewDecisions(
    scope,
    7,
    {
      asOf: () => Promise.resolve(undefined),
      table: () => Promise.resolve(table()),
    },
    o,
  );
  assert.equal(rows.length, 1);
  return renderDecisionReview(rows).join("\n");
}

test("a baseline saved now is labelled market value only", async (t) => {
  const o = sandbox(t);
  assert.equal(input.baseline.basis, "market");
  saveDecision(scope, input, o);
  assert.match(
    await reviewText(o),
    /Initial baseline \(market value only\): strong_accept; market receive 8000, give 6000\. /,
  );
});

test("a baseline saved before the change is labelled as including age and need", async (t) => {
  // An entry from before the change has no `basis`; anything that is not
  // exactly "market" must never be read as market value only.
  const without = Object.fromEntries(
    Object.entries(input.baseline).filter(([key]) => key !== "basis"),
  );
  for (const baseline of [
    without,
    { ...without, basis: null },
    { ...without, basis: "MARKET" },
  ]) {
    const o = sandbox(t);
    saveDecision(
      scope,
      { ...input, baseline: baseline as unknown as typeof input.baseline },
      o,
    );
    const [saved] = readDecisions(scope, o);
    assert.notEqual(saved?.baseline.basis, "market");
    const text = await reviewText(o);
    assert.match(
      text,
      /Initial baseline \(included the old age and need adjustments\): strong_accept; /,
    );
    assert.doesNotMatch(text, /market value only/);
  }
});

test("a baseline that counted age and need is never labelled market value only", async (t) => {
  const o = sandbox(t);
  const counted = scoreTrade(trade, {
    rosterId: 1,
    evaluationTime: decidedAt,
    values: table(),
    countUnproven: true,
  });
  assert.equal(counted.basis, "market_with_unproven");
  saveDecision(scope, { ...input, baseline: counted }, o);
  const text = await reviewText(o);
  assert.match(
    text,
    /Initial baseline \(included the old age and need adjustments\): /,
  );
  assert.doesNotMatch(text, /market value only/);
});

test("a baseline with picks and unknown ages saves and reads back", async (t) => {
  const o = sandbox(t);
  const offer: Trade = {
    ...trade,
    sides: [
      {
        rosterId: 1,
        sends: [
          {
            asset: {
              kind: "draft_pick",
              season: 2027,
              round: 1,
              originalRosterId: 1,
            },
            toRosterId: 2,
          },
        ],
      },
      {
        rosterId: 2,
        sends: [{ asset: { kind: "player", playerId: "107" }, toRosterId: 1 }],
      },
    ],
  };
  const baseline = scoreTrade(offer, {
    rosterId: 1,
    evaluationTime: decidedAt,
    values: table(),
  });
  assert.equal(baseline.shape.get.averageAge, null);
  assert.equal(baseline.shape.give.averageAge, null);
  const assessment = {
    status: "supported" as const,
    cuts: [],
    picksAsOf: "2026-11-13",
  };
  saveDecision(scope, { ...input, trade: offer, baseline, assessment }, o);
  const [saved] = readDecisions(scope, o);
  assert.deepEqual(saved?.baseline, baseline);
  assert.match(await reviewText(o), /Initial baseline \(market value only\): /);
});

test("a date horizon grades every decision at the end of that UTC day", async (t) => {
  const o = { ...sandbox(t), now: new Date("2031-01-06T00:00:00Z") };
  saveDecision(scope, input, o);
  saveDecision(
    scope,
    { ...input, decidedAt: "2030-12-01T12:00:00Z", decision: "accept" },
    o,
  );
  const cutoffs: string[] = [];
  const source = {
    asOf: (at: string) => {
      cutoffs.push(at);
      return Promise.resolve({
        ...snapshot,
        committedAt: "2031-01-05T23:59:59.999Z",
      });
    },
    table: () => Promise.resolve(table({ date: "2031-01-05" })),
  };
  const rows = await reviewDecisions(scope, { until: "2031-01-05" }, source, o);
  assert.deepEqual(cutoffs, [
    "2031-01-05T23:59:59.999Z",
    "2031-01-05T23:59:59.999Z",
  ]);
  assert.deepEqual(
    rows.map((r) => [r.status, r.cutoff]),
    [
      ["graded", "2031-01-05T23:59:59.999Z"],
      ["graded", "2031-01-05T23:59:59.999Z"],
    ],
  );

  const late = await reviewDecisions(
    scope,
    { until: "2031-01-05" },
    {
      ...source,
      asOf: () =>
        Promise.resolve({
          ...snapshot,
          committedAt: "2031-01-06T00:00:00Z",
        }),
    },
    o,
  );
  assert.ok(late.every((r) => r.status === "unavailable"));

  const early = await reviewDecisions(scope, { until: "2031-01-05" }, source, {
    ...o,
    now: new Date("2031-01-05T23:59:59.998Z"),
  });
  assert.ok(
    early.every(
      (r) => r.status === "immature" && r.detail === "Horizon has not elapsed.",
    ),
  );
});

test("a decision made after the date is immature and says why", async (t) => {
  const o = sandbox(t);
  saveDecision(scope, input, o);
  const [row] = await reviewDecisions(
    scope,
    { until: "2026-11-13" },
    {
      asOf: () => assert.fail("No market is read for a later decision."),
      table: () => Promise.resolve(table()),
    },
    o,
  );
  assert.equal(row?.status, "immature");
  assert.equal(row.detail, "Decided after the --until date.");
});

test("a date horizon needs a real calendar date", async (t) => {
  const o = sandbox(t);
  const source = {
    asOf: () => Promise.resolve(undefined),
    table: () => Promise.resolve(table()),
  };
  for (const until of ["2031-02-29", "2031-13-01", "2031-1-5", "soon", ""])
    await assert.rejects(
      reviewDecisions(scope, { until }, source, o),
      /calendar date/,
      until,
    );
});

test("reads a decision saved before this change", async (t) => {
  // Bytes written by the code as it was before hand-entered recording, kept
  // literal so that a change to identity, checksum or schema shows up here.
  const folder =
    "136aa76d2b53def68403876ce4dd4d5a0752d68657247b16a8719d08c4754efc";
  const id = "1bfb2737e1960bf6e03a0b9d49bb194cc66aaef708a15b4c2981d7f6c7b93625";
  const stored = `{"checksum":"15f7bdb2f5173c7b339bc9783505db1f5ddc3b1540f9039fafeb34c428b89750","record":{"assessment":{"cuts":[],"status":"supported"},"baseline":{"basis":"market","confidence":"high","direction":"strong_accept","gets":[{"market":8000,"notes":[]}],"gives":[{"market":6000,"notes":[]}],"marketGet":8000,"marketGive":6000,"summary":"Strong accept: you get 8,000 for 6,000 at market value (+25%)."},"decidedAt":"2026-11-14T12:00:00.000Z","decision":"pass","market":{"asOf":"2026-11-13","format":"1qb","snapshot":{"committedAt":"2026-11-13T12:00:00.000Z","sha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}},"observedAt":"2026-11-13T01:15:00Z","offerEvidence":{"assessment":"strong_accept","priceStatus":"stable"},"offerId":"41","outcome":"unknown","reason":"Keep a starting receiver.","retrievedAt":"2026-11-14T11:58:00Z","rosterEvidence":{"retrievedAt":"2026-11-14T12:00:00.000Z"},"scope":{"leagueId":"demo-league","rosterId":1,"userId":"demo-user"},"sides":[{"rosterId":1,"sends":[{"asset":{"kind":"player","playerId":"102"},"toRosterId":2}]},{"rosterId":2,"sends":[{"asset":{"kind":"player","playerId":"101"},"toRosterId":1}]}],"unresolvedFaab":[],"version":1}}`;
  const o = sandbox(t);
  mkdirSync(o.directory, { mode: 0o700 });
  mkdirSync(join(o.directory, folder), { mode: 0o700 });
  writeFileSync(join(o.directory, folder, id + ".json"), stored, {
    mode: 0o600,
  });
  const [saved] = readDecisions(scope, o);
  assert.equal(saved?.offerId, "41");
  assert.deepEqual(saved.offerEvidence, {
    assessment: "strong_accept",
    priceStatus: "stable",
  });
  const text = await reviewText(o);
  assert.match(text, /Offer 41 • pass/);
  assert.match(text, /Initial baseline \(market value only\): strong_accept;/);
  assert.deepEqual(
    saveDecision(scope, { ...input, trade: { ...trade, id: "41" } }, o),
    { id, created: false },
  );
});

for (const [step, method, failing] of [
  ["the directory sync", "fsyncSync", 2],
  ["removing the temporary file", "unlinkSync", 1],
] as const)
  test(`says a decision may have been saved when ${step} fails`, (t) => {
    const o = sandbox(t);
    const real = fs[method] as (target: unknown) => void;
    let calls = 0;
    const mocked = t.mock.method(fs, method, (target: unknown) => {
      if (++calls === failing)
        throw Object.assign(new Error("Synthetic fault."), { code: "EIO" });
      real(target);
    });
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => saveDecision(scope, input, o),
        (e) =>
          e instanceof Error &&
          // A code would turn the reason into the generic journal message.
          !("code" in e) &&
          e.message ===
            "The decision may have been saved. Run the same command again to check. For a hand-entered trade, do it the same day.",
      );
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(saveDecision(scope, input, o).created, false);
  });

test("keeps the cause of a failure that happened before anything was saved", (t) => {
  const o = sandbox(t);
  const mocked = t.mock.method(fs, "fsyncSync", () => {
    throw new Error("Synthetic fault.");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => saveDecision(scope, input, o),
      /^Error: Synthetic fault/,
    );
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readDecisions(scope, o).length, 0);
});

test("review says a hand-entered record had no observed offer", async (t) => {
  const o = sandbox(t);
  saveDecision(
    scope,
    { ...input, observedAt: null, offerEvidence: { source: "hand-entered" } },
    o,
  );
  const text = await reviewText(o);
  assert.match(text, /^Hand-entered; no offer was observed\.$/m);
  assert.doesNotMatch(text, /Recorded observation|retrieval time/);
});

test("prices a slot-listed pick at the size of the league saved with the decision", async (t) => {
  const o = sandbox(t);
  const values = new ValueTable({
    format: "1qb",
    sleeperIdByFpId: parsePlayerIds(IDS_CSV),
    playersCsv: playersCsv("2026-11-20", PLAYERS),
    picksCsv: [
      "scrape_date,player,ecr_1qb,pick",
      ...Array.from({ length: 24 }, (_, i) => {
        const slot = String((i % 12) + 1).padStart(2, "0");
        return `2026-11-20,2027 Pick ${i < 12 ? "1" : "2"}.${slot},${String(100 + i)},${String(i + 1)}`;
      }),
    ].join("\n"),
  });
  const pick = {
    kind: "draft_pick",
    season: 2027,
    round: 2,
    originalRosterId: 2,
  } as const;
  const mine = trade.sides[0];
  saveDecision(
    scope,
    {
      ...input,
      trade: {
        ...trade,
        sides: [
          mine,
          {
            rosterId: trade.sides[1].rosterId,
            sends: [{ asset: pick, toRosterId: mine.rosterId }],
          },
        ],
      },
      rosterEvidence: { rosters: Array.from({ length: 10 }, () => ({})) },
    },
    o,
  );
  const [row] = await reviewDecisions(
    scope,
    14,
    {
      asOf: () =>
        Promise.resolve({ ...snapshot, committedAt: "2026-11-20T00:00:00Z" }),
      table: () => Promise.resolve(values),
    },
    o,
  );
  assert.equal(row?.status, "graded", row?.detail);
  assert.equal(row.get, values.pick(2027, 2, 10)?.value);
  assert.notEqual(row.get, values.pick(2027, 2)?.value);
});
