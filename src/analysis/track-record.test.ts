// SYNTHETIC: invented tallies and an invented league ID. No real league data.
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  LONG_HORIZON_DAYS,
  MIN_TOTAL_VALUE,
  wilson,
  type BacktestResult,
} from "./backtest.ts";
import { LEAN_MARGIN, STRONG_MARGIN } from "./evaluator.ts";
import {
  loadTrackRecord,
  MIN_TRADES_PER_CELL,
  saveTrackRecord,
  STALE_SUMMARY_DAYS,
  summarize,
  trackRecordLines,
  trackRecordScope,
  type TrackRecordSummary,
} from "./track-record.ts";

const LEAGUE_ID = "100000000000000001";
const summary = (
  over: Partial<TrackRecordSummary> = {},
): TrackRecordSummary => ({
  version: 1,
  producedAt: "2026-12-01T00:00:00.000Z",
  scope: trackRecordScope(LEAGUE_ID),
  format: "1qb",
  valuesAsOf: "2026-11-27",
  leanMargin: LEAN_MARGIN,
  strongMargin: STRONG_MARGIN,
  longHorizonDays: LONG_HORIZON_DAYS,
  minTotalValue: MIN_TOTAL_VALUE,
  bands: [
    {
      band: "close",
      longHorizon: { calls: 12, hits: 6 },
      anyAge: { calls: 40, hits: 21 },
    },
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
const expected = {
  scope: trackRecordScope(LEAGUE_ID),
  format: "1qb" as const,
};
const now = new Date("2026-12-10T00:00:00Z");
const ok = (over: Partial<TrackRecordSummary> = {}) =>
  ({ status: "ok", summary: summary(over) }) as const;

/** The rate and its 95% interval, built the way the report must build them. */
function parts(hits: number, calls: number) {
  const [low, high] = wilson(hits, calls);
  const p = (x: number) => `${String(Math.round(x * 100))}%`;
  return { rate: p(hits / calls), interval: `(${p(low)} to ${p(high)})` };
}
/** "P% of the time (L% to H%)", the tail of a long-horizon line. */
function ofTheTime(hits: number, calls: number): string {
  const { rate, interval } = parts(hits, calls);
  return `${rate} of the time ${interval}.`;
}
/** The any-age line. */
function anyAge(hits: number, calls: number): string {
  const { rate, interval } = parts(hits, calls);
  return `  Judged at any age: ${rate} ${interval}. Recent trades can lift this figure, because prices barely move in a few months.`;
}
const CAVEAT =
  "  This is agreement with the same price source later, not fantasy points, and it comes from trades both managers accepted, not from offers.";
const COIN_FLIP =
  "  At 18 months or more this is not distinguishable from a coin flip. Read the verdict, however strong, as the price gap today, not as a forecast.";

const dirs: string[] = [];
function file(): string {
  const dir = mkdtempSync(join(tmpdir(), "track-record-"));
  dirs.push(dir);
  return join(dir, "values", "track-record.json");
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true });
});

describe("the saved track record", () => {
  it("fixes the minimum cell and the stale age", () => {
    assert.equal(MIN_TRADES_PER_CELL, 30);
    assert.equal(STALE_SUMMARY_DAYS, 30);
  });

  it("round-trips a saved summary", () => {
    const path = file();
    saveTrackRecord(path, summary());
    assert.deepEqual(loadTrackRecord(path, expected, now), ok());
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);
    // The temporary file was renamed, not left behind.
    assert.deepEqual(readdirSync(join(path, "..")), ["track-record.json"]);
  });

  it("treats a missing, corrupt or foreign file as missing", () => {
    const missing = { status: "missing" };
    assert.deepEqual(loadTrackRecord(file(), expected, now), missing);

    const corrupt = file();
    saveTrackRecord(corrupt, summary());
    writeFileSync(corrupt, "{");
    assert.deepEqual(loadTrackRecord(corrupt, expected, now), missing);

    const foreign: unknown[] = [
      summary({ format: "2qb" }),
      summary({ scope: trackRecordScope("100000000000000002") }),
      summary({ leanMargin: 0.05 }),
      summary({ strongMargin: 0.25 }),
      summary({ longHorizonDays: 365 }),
      summary({ minTotalValue: 100 }),
      // Produced after "now".
      summary({ producedAt: "2026-12-11T00:00:00.000Z" }),
      { ...summary(), version: 2 },
      { ...summary(), producedAt: "last week" },
      { ...summary(), bands: summary().bands.slice(0, 2) },
      // More hits than calls cannot come from a backtest.
      {
        ...summary(),
        bands: summary().bands.map((row) => ({
          ...row,
          anyAge: { calls: 3, hits: 4 },
        })),
      },
    ];
    const tallies = (tally: { calls: number; hits: number }) => ({
      ...summary(),
      bands: summary().bands.map((row) => ({ ...row, anyAge: tally })),
    });
    foreign.push(
      tallies({ calls: 2.5, hits: 1 }),
      tallies({ calls: 3, hits: 1.5 }),
      tallies({ calls: -1, hits: -1 }),
      tallies({ calls: 3, hits: -1 }),
      { ...summary(), valuesAsOf: "last Friday" },
    );
    for (const contents of foreign) {
      const path = file();
      saveTrackRecord(path, summary());
      writeFileSync(path, JSON.stringify(contents));
      assert.deepEqual(loadTrackRecord(path, expected, now), missing);
    }
  });

  it("refuses to save a summary it would not load", () => {
    const path = file();
    const bad = {
      ...summary(),
      bands: summary().bands.toReversed(),
    };
    assert.throws(() => {
      saveTrackRecord(path, bad);
    });
    assert.deepEqual(loadTrackRecord(path, expected, now), {
      status: "missing",
    });
  });

  it("accepts a summary produced at this very moment", () => {
    const path = file();
    saveTrackRecord(path, summary({ producedAt: now.toISOString() }));
    assert.equal(loadTrackRecord(path, expected, now).status, "ok");
  });

  it("marks a summary older than 30 days as stale", () => {
    const path = file();
    const old = summary({ producedAt: "2026-11-01T00:00:00.000Z" });
    saveTrackRecord(path, old);
    assert.deepEqual(loadTrackRecord(path, expected, now), {
      status: "stale",
      summary: old,
    });
    // Exactly 30 days old is still current.
    saveTrackRecord(path, summary({ producedAt: "2026-11-10T00:00:00.000Z" }));
    assert.equal(loadTrackRecord(path, expected, now).status, "ok");
  });

  it("the scope never contains the league ID", () => {
    assert.match(trackRecordScope(LEAGUE_ID), /^[a-f0-9]{64}$/);
    const path = file();
    saveTrackRecord(path, summary());
    assert.doesNotMatch(readFileSync(path, "utf8"), new RegExp(LEAGUE_ID));
  });

  it("summarize copies the bands and the current thresholds", () => {
    const { bands } = summary();
    const result = { trackRecord: bands } as BacktestResult;
    assert.deepEqual(
      summarize(result, {
        leagueId: LEAGUE_ID,
        format: "1qb",
        valuesAsOf: "2026-11-27",
        producedAt: "2026-12-01T00:00:00.000Z",
      }),
      summary(),
    );
  });
});

describe("the track record under a verdict", () => {
  it("prints the lean record, the coin-flip warning and the caveat", () => {
    assert.deepEqual(trackRecordLines(ok(), ["lean"], 9000), [
      `Track record: completed trades in this league at a 7% to 20% margin, judged 18 or more months later, matched the later market ${ofTheTime(44, 80)}`,
      COIN_FLIP,
      anyAge(81, 130),
      CAVEAT,
    ]);
    // The fixture is only useful if the interval really does include 50%.
    const [low, high] = wilson(44, 80);
    assert.ok(low <= 0.5 && 0.5 <= high);
  });

  it("omits the coin-flip line when the interval is clear of 50%", () => {
    assert.deepEqual(trackRecordLines(ok(), ["strong"], 9000), [
      `Track record: completed trades in this league at a 20% or more margin, judged 18 or more months later, matched the later market ${ofTheTime(60, 85)}`,
      anyAge(90, 120),
      CAVEAT,
    ]);
    assert.ok(wilson(60, 85)[0] > 0.5);
  });

  it("says too few trades for a thin cell", () => {
    assert.deepEqual(trackRecordLines(ok(), ["close"], 9000), [
      "Track record: completed trades in this league this close (under 7%), judged 18 or more months later: too few trades to say.",
      anyAge(21, 40),
      CAVEAT,
    ]);
  });

  it("words the close band as the side slightly ahead, not as a verdict", () => {
    const bands = summary().bands.map((row) =>
      row.band === "close"
        ? { ...row, longHorizon: { calls: 30, hits: 16 } }
        : row,
    );
    assert.deepEqual(trackRecordLines(ok({ bands }), ["close"], 9000), [
      `Track record: completed trades in this league this close (under 7%), judged 18 or more months later: the side slightly ahead on price was ahead later ${ofTheTime(16, 30)}`,
      COIN_FLIP,
      anyAge(21, 40),
      CAVEAT,
    ]);
  });

  it("reports a cell at exactly 30 trades and not one at 29", () => {
    const thin = (calls: number) =>
      trackRecordLines(
        ok({
          bands: summary().bands.map((row) => ({
            ...row,
            longHorizon: { calls, hits: calls },
            anyAge: { calls, hits: calls },
          })),
        }),
        ["lean"],
        9000,
      );
    assert.match(thin(30)[0] ?? "", /matched the later market 100% of/);
    assert.match(thin(30)[1] ?? "", /Judged at any age: 100% \(/);
    assert.deepEqual(thin(29), [
      "Track record: completed trades in this league at a 7% to 20% margin, judged 18 or more months later: too few trades to say.",
      "  Judged at any age: too few trades to say.",
      CAVEAT,
    ]);
  });

  it("says recent trades lift the any-age rate only when it is above 50%", () => {
    const anyAgeLine = (hits: number) =>
      trackRecordLines(
        ok({
          bands: summary().bands.map((row) => ({
            ...row,
            longHorizon: { calls: 0, hits: 0 },
            anyAge: { calls: 100, hits },
          })),
        }),
        ["close"],
        9000,
      )[1] ?? "";
    assert.match(anyAgeLine(51), /51% \(.*\)\. Recent trades can lift/);
    for (const hits of [50, 48])
      assert.match(
        anyAgeLine(hits),
        /^ {2}Judged at any age: \d+% \([^)]*\)\.$/,
      );
  });

  it("shows the weaker band when scenarios span two", () => {
    const lines = trackRecordLines(ok(), ["strong", "lean"], 9000);
    assert.equal(
      lines[0],
      "Track record: unsettled picks put this margin in more than one band; the weaker band's record is shown.",
    );
    assert.equal(
      lines[1],
      `  Completed trades in this league at a 7% to 20% margin, judged 18 or more months later, matched the later market ${ofTheTime(44, 80)}`,
    );
    assert.deepEqual(
      lines.slice(2),
      trackRecordLines(ok(), ["lean"], 9000).slice(1),
    );
  });

  it("treats a repeated band as one band", () => {
    assert.deepEqual(
      trackRecordLines(ok(), ["lean", "lean"], 9000),
      trackRecordLines(ok(), ["lean"], 9000),
    );
  });

  it("warns when a bound only prints as 50%", () => {
    // 21 of 31: the lower bound is just above one half and prints as 50%.
    const [low] = wilson(21, 31);
    assert.ok(low > 0.5 && Math.round(low * 100) === 50);
    const bands = summary().bands.map((row) => ({
      ...row,
      longHorizon: { calls: 31, hits: 21 },
    }));
    const lines = trackRecordLines(ok({ bands }), ["strong"], 9000);
    assert.match(lines[0] ?? "", /\(50% to \d+%\)\.$/);
    assert.equal(lines[1], COIN_FLIP);
  });

  it("says so when there is no band to look up, and fails closed on a bad total", () => {
    assert.deepEqual(trackRecordLines(ok(), [], 9000), [
      "Track record: none. This margin could not be placed in a band.",
    ]);
    assert.deepEqual(trackRecordLines(ok(), ["lean"], Number.NaN), [
      "Track record: none. Trades worth under 500 in total were not scored.",
    ]);
  });

  it("says there is none when missing or when the trade is too small", () => {
    assert.deepEqual(trackRecordLines({ status: "missing" }, ["lean"], 9000), [
      "Track record: none yet. Run `npm run backtest` to produce one.",
    ]);
    assert.deepEqual(trackRecordLines(ok(), ["lean"], 499), [
      "Track record: none. Trades worth under 500 in total were not scored.",
    ]);
    assert.notDeepEqual(trackRecordLines(ok(), ["lean"], 500), [
      "Track record: none. Trades worth under 500 in total were not scored.",
    ]);
  });

  it("adds the refresh prompt when stale", () => {
    const stale = {
      status: "stale",
      summary: summary({ producedAt: "2026-11-01T00:00:00.000Z" }),
    } as const;
    const lines = trackRecordLines(stale, ["lean"], 9000);
    assert.equal(
      lines.at(-1),
      "  Produced 2026-11-01; rerun `npm run backtest` to refresh.",
    );
    assert.deepEqual(
      lines.slice(0, -1),
      trackRecordLines(ok(), ["lean"], 9000),
    );
  });

  it("never prints a rate without its interval", () => {
    for (const bands of [["close"], ["lean"], ["strong"]] as const) {
      for (const line of trackRecordLines(ok(), bands, 9000)) {
        if (/\d+%/.test(line.replace(/under 7%|7% to 20%|20% or more/, ""))) {
          assert.match(line, /\d+% .*\(\d+% to \d+%\)/);
        }
      }
    }
  });
});
