import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  IDS_CSV,
  kickerTable,
  PICKS_CSV,
  PLAYERS_CSV,
  picksCsv,
  playersCsv,
  table,
} from "../testing/fixtures.ts";
import { ValueDataError } from "./csv.ts";
import { parsePlayerIds, valueFromEcr, ValueTable } from "./dynastyprocess.ts";

describe("valueFromEcr", () => {
  it("is 10500 * e^(-0.0235 * rank), rounded", () => {
    assert.equal(valueFromEcr(0), 10500);
    assert.equal(valueFromEcr(1.4), 10160);
    assert.equal(valueFromEcr(100), 1001);
  });
});

describe("parsePlayerIds", () => {
  it("maps fantasypros_id to sleeper_id and skips rows missing either", () => {
    const ids = parsePlayerIds(IDS_CSV);
    assert.equal(ids.get("9001"), "101");
    assert.equal(ids.has("9999"), false);
    assert.equal(ids.has("NA"), false);
    assert.equal(ids.size, 7);
  });

  it("rejects a file without the ID columns", () => {
    assert.throws(() => parsePlayerIds("name\nAlpha\n"), ValueDataError);
  });
});

describe("kickers and team defenses", () => {
  it("names them with a position and never gives them a value", () => {
    const values = kickerTable();
    assert.deepEqual(values.unpriced("201"), {
      name: "Kilo Kicker",
      position: "K",
    });
    assert.deepEqual(values.unpriced("SEA"), {
      name: "SEA defense",
      position: "DEF",
    });
    for (const id of ["201", "SEA"]) assert.equal(values.player(id), undefined);
  });

  it("claims nothing else: other listed, unlisted and odd IDs", () => {
    const values = kickerTable();
    // 101 is priced, 108 is a listed player with no price, 202 is a punter.
    for (const id of ["101", "108", "202", "999", "sea", "SEAX", "S", "0"])
      assert.equal(values.unpriced(id), undefined, id);
  });
});

describe("ValueTable players", () => {
  it("looks players up by Sleeper ID with name, position, age, and value", () => {
    assert.deepEqual(table().player("101"), {
      name: "Alpha Runner",
      position: "RB",
      age: 23.4,
      value: 8000,
    });
  });

  it("carries the scrape date and the league format", () => {
    assert.equal(table().asOf, "2026-11-13");
    assert.equal(table({ format: "2qb" }).player("101")?.value, 8001);
  });

  it("leaves age undefined when the source has none", () => {
    assert.equal(table().player("107")?.age, undefined);
  });

  it("skips players with no Sleeper ID and reports unknown IDs as undefined", () => {
    assert.deepEqual(table().findByName("Hotel Nobody"), []);
    assert.equal(table().player("999"), undefined);
  });

  it("finds players by name ignoring case, punctuation, and suffixes", () => {
    assert.deepEqual(table().findByName("  alpha RUNNER "), ["101"]);
    assert.deepEqual(table().findByName("Golf Runner"), ["107"]);
    assert.deepEqual(table().findByName("golf runner jr"), ["107"]);
    assert.deepEqual(table().findByName("Nobody Atall"), []);
  });

  it("rejects a players file with no usable rows or a missing column", () => {
    const build = (playersFile: string) =>
      new ValueTable({
        playersCsv: playersFile,
        picksCsv: PICKS_CSV,
        sleeperIdByFpId: parsePlayerIds(IDS_CSV),
        format: "1qb",
      });
    assert.throws(() => build(playersCsv("2026-11-13", [])), ValueDataError);
    assert.throws(() => build('"player","pos"\n"A","RB"\n'), ValueDataError);
    assert.throws(
      () => build(PLAYERS_CSV.replace("8000", "not-a-number")),
      ValueDataError,
    );
  });
});

describe("ValueTable picks", () => {
  const values = table();

  it("uses the round average, and says so, for a class listed slot by slot", () => {
    assert.deepEqual(values.pick(2026, 1), {
      label: "2026 1st",
      value: Math.round(
        (valueFromEcr(20) + valueFromEcr(30) + valueFromEcr(100)) / 3,
      ),
      assumption: "2026 1st: draft slot unknown, valued at the round average.",
    });
  });

  it("assumes a mid-round pick, and says so, for a class listed early/mid/late", () => {
    assert.deepEqual(values.pick(2027, 1), {
      label: "2027 Mid 1st",
      value: valueFromEcr(70),
      assumption: "2027 1st: draft slot unknown, valued as a mid-round pick.",
    });
  });

  it("prices a league's own third, or says it used the source's grid instead", () => {
    // Round one listed by its 12 slots with no overall pick numbers.
    const grid = new ValueTable({
      playersCsv: PLAYERS_CSV,
      picksCsv: picksCsv(
        "2026-11-13",
        Array.from({ length: 12 }, (_, index) => [
          `2026 Pick 1.${String(index + 1).padStart(2, "0")}`,
          (index + 1) * 10,
        ]),
      ),
      sleeperIdByFpId: parsePlayerIds(IDS_CSV),
      format: "1qb",
    });
    const mean = (ecrs: number[]) =>
      Math.round(
        ecrs.map(valueFromEcr).reduce((a, b) => a + b, 0) / ecrs.length,
      );
    // 14 teams: the early third is overall 1 to 5, all quoted.
    assert.deepEqual(grid.pickScenario(2026, 1, "early", 14), {
      label: "2026 Early 1st",
      value: mean([10, 20, 30, 40, 50]),
    });
    // The late third is overall 10 to 14, and 13 and 14 are not quoted: the
    // grid's own late third, with the assumption stated.
    const late = grid.pickScenario(2026, 1, "late", 14);
    assert.equal(late?.value, mean([90, 100, 110, 120]));
    assert.match(late.assumption ?? "", /12-slot grid/);
    // The verdict's price is the same.
    assert.deepEqual(grid.settledPick(2026, 1, "late", 14), late);
  });

  it("values a known tier as the average of that third of the round", () => {
    const slots = Array.from({ length: 12 }, (_, index) => index + 1);
    const full = new ValueTable({
      playersCsv: PLAYERS_CSV,
      picksCsv: picksCsv(
        "2026-11-13",
        slots.map((slot) => [
          `2026 Pick 1.${String(slot).padStart(2, "0")}`,
          slot * 10,
        ]),
      ),
      sleeperIdByFpId: parsePlayerIds(IDS_CSV),
      format: "1qb",
    });
    const mean = (ecrs: number[]) =>
      Math.round(ecrs.map(valueFromEcr).reduce((a, b) => a + b, 0) / 4);
    assert.deepEqual(full.settledPick(2026, 1, "early"), {
      label: "2026 Early 1st",
      value: mean([10, 20, 30, 40]),
    });
    assert.equal(
      full.settledPick(2026, 1, "mid")?.value,
      mean([50, 60, 70, 80]),
    );
    assert.equal(
      full.settledPick(2026, 1, "late")?.value,
      mean([90, 100, 110, 120]),
    );
  });

  it("uses the source's own early, mid, and late rows for next year's class", () => {
    assert.deepEqual(values.settledPick(2027, 1, "early"), {
      label: "2027 Early 1st",
      value: valueFromEcr(35),
    });
    assert.equal(values.settledPick(2027, 1, "late")?.value, valueFromEcr(100));
    // Only a mid row exists for the 2027 second round: no early price, so a
    // settled early pick falls back to the unknown-slot price and says so.
    assert.equal(values.pickScenario(2027, 2, "early"), undefined);
    assert.deepEqual(values.settledPick(2027, 2, "early"), {
      label: "2027 Mid 2nd",
      value: valueFromEcr(160),
      assumption: "2027 2nd: no early quote, valued as a mid-round pick.",
    });
  });

  it("ignores a tier for a class listed by year alone", () => {
    assert.deepEqual(
      values.settledPick(2028, 1, "early"),
      values.pick(2028, 1),
    );
  });

  it("values a class listed by year alone", () => {
    assert.deepEqual(values.pick(2028, 2), {
      label: "2028 2nd",
      value: valueFromEcr(170),
    });
  });

  it("values a class beyond the source's horizon as the furthest listed year", () => {
    const pick = values.pick(2029, 1);
    assert.ok(pick);
    assert.equal(pick.value, valueFromEcr(80));
    assert.match(pick.assumption ?? "", /valued as a 2028 1st/);
  });

  it("has no value for a class already drafted or a round it does not list", () => {
    assert.equal(values.pick(2025, 1), undefined);
    assert.equal(values.pick(2028, 3), undefined);
    assert.equal(values.pick(2028, 6), undefined);
  });

  it("ignores pick rows it does not recognize", () => {
    const odd = new ValueTable({
      playersCsv: PLAYERS_CSV,
      picksCsv: picksCsv("2026-11-13", [["Mystery Pick", 5]]),
      sleeperIdByFpId: parsePlayerIds(IDS_CSV),
      format: "1qb",
    });
    assert.equal(odd.pick(2027, 1), undefined);
  });
});

describe("ValueTable evidence dates", () => {
  const build = (playersFile: string, picksFile: string) =>
    new ValueTable({
      playersCsv: playersFile,
      picksCsv: picksFile,
      sleeperIdByFpId: parsePlayerIds(IDS_CSV),
      format: "1qb",
    });

  it("exposes independent dates for uniformly dated files", () => {
    const values = build(
      PLAYERS_CSV,
      PICKS_CSV.replaceAll("2026-11-13", "2026-11-10"),
    );
    assert.equal(values.asOf, "2026-11-13");
    assert.equal(values.picksAsOf, "2026-11-10");
  });

  it("rejects mixed and invalid player dates", () => {
    for (const date of ["2026-11-10", "2026-02-30"]) {
      assert.throws(
        () => build(PLAYERS_CSV.replace("2026-11-13", date), PICKS_CSV),
        ValueDataError,
      );
    }
  });

  it("rejects mixed or missing pick dates", () => {
    assert.throws(
      () => build(PLAYERS_CSV, PICKS_CSV.replace("2026-11-13", "2026-11-10")),
      ValueDataError,
    );
    assert.throws(
      () => build(PLAYERS_CSV, "player,ecr_1qb\n2027 1st,50"),
      ValueDataError,
    );
  });
});

it("prices local second-round slots by the market's absolute pick number", () => {
  const values = new ValueTable({
    format: "1qb",
    sleeperIdByFpId: parsePlayerIds(IDS_CSV),
    playersCsv: PLAYERS_CSV,
    picksCsv: [
      "scrape_date,player,ecr_1qb,pick",
      "2026-11-13,2026 Pick 1.11,50,11",
      "2026-11-13,2026 Pick 2.01,80,13",
      "2026-11-13,2026 Pick 2.03,100,15",
    ].join("\n"),
  });
  for (const [size, ecr] of [
    [10, 50],
    [12, 80],
    [14, 100],
  ] as const) {
    assert.equal(values.pickSlot(2026, 2, 1, size)?.value, valueFromEcr(ecr));
  }
  assert.equal(values.pickSlot(2026, 2, 1, 16), undefined);
});

it("averages an unsettled pick over the league's own round, not the source's", () => {
  // Two 12-slot rounds at overall picks 1 to 24, ranked 10, 20, 30 and so on.
  const values = new ValueTable({
    format: "1qb",
    sleeperIdByFpId: parsePlayerIds(IDS_CSV),
    playersCsv: PLAYERS_CSV,
    picksCsv: [
      "scrape_date,player,ecr_1qb,pick",
      ...Array.from({ length: 24 }, (_, i) => {
        const slot = String((i % 12) + 1).padStart(2, "0");
        return `2026-11-13,2026 Pick ${i < 12 ? "1" : "2"}.${slot},${String((i + 1) * 10)},${String(i + 1)}`;
      }),
    ].join("\n"),
  });
  const mean = (first: number, last: number) => {
    const quotes = Array.from({ length: last - first + 1 }, (_, i) =>
      valueFromEcr((first + i) * 10),
    );
    return Math.round(quotes.reduce((a, b) => a + b, 0) / quotes.length);
  };
  // Ten teams: round two is overall 11 to 20.
  const ten = values.pick(2026, 2, 10);
  assert.equal(ten?.value, mean(11, 20));
  assert.match(ten.assumption ?? "", /average of the league's own 10 slots/);
  assert.equal(values.pick(2026, 1, 14)?.value, mean(1, 14));
  // The source's own size, or none given, is the average it always was.
  for (const size of [12, undefined])
    assert.deepEqual(values.pick(2026, 2, size), {
      label: "2026 2nd",
      value: mean(13, 24),
      assumption: "2026 2nd: draft slot unknown, valued at the round average.",
    });
  // Fourteen teams: round two runs to overall 28, past the last quote.
  const fourteen = values.pick(2026, 2, 14);
  assert.equal(fourteen?.value, mean(13, 24));
  assert.match(fourteen.assumption ?? "", /source's 12-slot grid/);
});

it("takes an exact name over one that differs only by a suffix", () => {
  const family = new ValueTable({
    format: "1qb",
    sleeperIdByFpId: parsePlayerIds(IDS_CSV),
    playersCsv: playersCsv("2026-11-13", [
      ["Oscar Runner", "RB", 30, 100, "9001"],
      ["Oscar Runner Jr.", "RB", 22, 5000, "9002"],
      ["Papa Catcher Jr.", "WR", 27, 900, "9003"],
      ["Papa Catcher III", "WR", 22, 800, "9004"],
    ]),
    picksCsv: PICKS_CSV,
  });
  assert.deepEqual(family.findByName("Oscar Runner"), ["101"]);
  assert.deepEqual(family.findByName("oscar runner jr"), ["102"]);
  assert.deepEqual(family.findByName("Papa Catcher III"), ["104"]);
  // Neither is listed without a suffix, so this stays ambiguous.
  assert.deepEqual(family.findByName("Papa Catcher"), ["103", "104"]);
});
