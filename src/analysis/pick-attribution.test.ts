import assert from "node:assert/strict";
import test from "node:test";
import { pickAttributionLines } from "./pick-attribution.ts";
import { ValueTable } from "../values/dynastyprocess.ts";
import type { LeagueHistory, HistoricalTrade } from "../sleeper/history.ts";

const day = (month: number) =>
  new Date(Date.UTC(2025, month - 1, 1)).toISOString();
function table(
  month: number,
  rookie: number,
  pickMonth = month,
  preSelectionName = "2025 Pick 1.01",
) {
  return new ValueTable({
    format: "1qb",
    sleeperIdByFpId: new Map([
      ["1", "rookie"],
      ["2", "veteran"],
    ]),
    playersCsv:
      "scrape_date,fp_id,age,player,pos,value_1qb\n" +
      day(month).slice(0, 10) +
      ",1,21,Rookie,WR," +
      String(rookie) +
      "\n" +
      day(month).slice(0, 10) +
      ",2,27,Veteran,QB,200",
    picksCsv: [
      "scrape_date,player,ecr_1qb",
      `${day(pickMonth).slice(0, 10)},2025 1st,120`,
      `${day(pickMonth).slice(0, 10)},${preSelectionName},20`,
    ].join("\n"),
  });
}
const historicalTrade: HistoricalTrade = {
  hasFaab: false,
  trade: {
    id: "demo",
    leagueId: "1",
    completedAt: day(1),
    sides: [
      {
        rosterId: 1,
        sends: [
          {
            toRosterId: 2,
            asset: {
              kind: "draft_pick",
              season: 2025,
              round: 1,
              originalRosterId: 1,
            },
          },
        ],
      },
      {
        rosterId: 2,
        sends: [
          { toRosterId: 1, asset: { kind: "player", playerId: "veteran" } },
        ],
      },
    ],
  },
};
const history: LeagueHistory = {
  seasons: [],
  trades: [],
  drafts: new Map(),
  finishes: new Map(),
  seasonByLeague: new Map(),
  attributionDrafts: new Map([
    [
      2025,
      [
        {
          rookie: true,
          start: day(4),
          end: day(5),
          leagueSize: 12,
          selections: new Map([["1.1", { slot: 1, playerId: "rookie" }]]),
        },
      ],
    ],
  ]),
};
test("separates pre-draft appreciation and rookie decline, marks every original transfer", async () => {
  const output = (
    await pickAttributionLines({
      history,
      historicalTrade,
      evaluationAt: day(8),
      evaluationValues: table(8, 700),
      valuesAt: (at) => Promise.resolve(table(Number(at.slice(5, 7)), 1000)),
    })
  ).join("\n");
  assert.match(output, /class.*626/);
  assert.match(output, /exact slot.*6563/);
  assert.match(output, /draft-right movement \+5937/);
  assert.match(output, /rookie movement -300/);
  assert.match(output, /draft start proxy/);
  assert.match(output, /last pick proxy/);
  assert.match(output, /veteran/);
});
test("missing draft and future quotes retain unavailable comparisons", async () => {
  const output = (
    await pickAttributionLines({
      history: { ...history, attributionDrafts: new Map() },
      historicalTrade,
      evaluationAt: day(8),
      evaluationValues: table(9, 700),
      valuesAt: () => Promise.resolve(table(10, 1000)),
    })
  ).join("\n");
  assert.match(output, /unavailable/);
  assert.doesNotMatch(output, /\b(626|700|1000|6563)\b/);
});

test("uses a supported tier without treating it as exact, and shows individual timestamps", async () => {
  const draft = {
    leagueSize: 12,
    rookie: true,
    selections: new Map([["1.1", { slot: 1, at: day(5), playerId: "rookie" }]]),
  };
  const queried: string[] = [];
  const report = await pickAttributionLines({
    history: { ...history, attributionDrafts: new Map([[2025, [draft]]]) },
    historicalTrade,
    evaluationAt: day(8),
    evaluationValues: table(8, 700),
    valuesAt: (time) => {
      queried.push(time);
      return Promise.resolve(
        table(
          Number(time.slice(5, 7)),
          1000,
          Number(time.slice(5, 7)),
          "2025 Early 1st",
        ),
      );
    },
  });
  assert.deepEqual(queried, [day(1), day(5)]);
  assert.match(report.join("\n"), /selection time.*tier fallback/);
  assert.doesNotMatch(report.join("\n"), /exact slot|proxy/);
});

test("rejects future pick scrape dates even with an earlier player scrape", async () => {
  const report = (
    await pickAttributionLines({
      history,
      historicalTrade,
      evaluationAt: day(8),
      evaluationValues: table(8, 700),
      valuesAt: (time) =>
        Promise.resolve(table(Number(time.slice(5, 7)), 1000, 9)),
    })
  ).join("\n");
  assert.match(report, /draft-right movement unavailable/);
  assert.match(report, /rookie movement -300/);
});
test("two plausible drafts leave the selection unresolved", async () => {
  const draft = {
    leagueSize: 12,
    selections: new Map([["1.1", { slot: 1, at: day(5), playerId: "rookie" }]]),
  };
  const output = (
    await pickAttributionLines({
      history: {
        ...history,
        attributionDrafts: new Map([[2025, [draft, draft]]]),
      },
      historicalTrade,
      evaluationAt: day(8),
      evaluationValues: table(8, 700),
      valuesAt: () => Promise.resolve(table(1, 1000)),
    })
  ).join("\n");
  assert.match(output, /missing or ambiguous draft/);
  assert.match(output, /rookie movement unavailable/);
});
