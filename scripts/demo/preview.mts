import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { renderRecon } from "../../src/commands/recon.ts";
import { runOffline } from "../../src/offline.ts";
const labels = new Map([
  [1, "Foxes"],
  [2, "Owls"],
  [3, "Bears"],
  [4, "Lions"],
  [5, "Hounds"],
  [6, "Ravens"],
  [7, "Comets"],
  [8, "Ants"],
]);
const league = {
  league_id: "123",
  season: "2026",
  status: "in_season",
  total_rosters: 8,
  settings: {
    playoff_teams: 8,
    playoff_week_start: 15,
    divisions: 0,
    playoff_type: 0,
    league_average_match: 0,
  },
  roster_positions: ["QB"],
};
const records = [12, 11, 9, 8, 8, 7, 7, 6];
const seedPoints = [1550, 1500, 1460, 1420, 1330, 1310, 1410, 1300];
const rosters = records.map((wins, i) => ({
  roster_id: i + 1,
  settings: {
    wins,
    losses: 13 - wins,
    ties: 0,
    fpts: seedPoints[i]!,
    fpts_decimal: 0,
  },
}));
const scores = [120, 97.2, 115, 110, 105, 100, 90, 101];
const ids = [1, 2, 3, 4, 4, 2, 3, 1];
const projected = Array.from({ length: 61 }, (_, i) => {
  const add = i / 10;
  return renderRecon(
    league,
    rosters,
    [],
    7,
    1,
    labels,
    scores.map((points, k) => ({
      roster_id: k + 1,
      matchup_id: ids[k]!,
      points: points + (k === 1 ? add : 0),
    })),
  );
});
const official = renderRecon(
  league,
  rosters,
  [{ r: 1, m: 2, t1: 2, t2: 7 }],
  7,
  1,
  labels,
);
function output(command: string, file: string) {
  file = fileURLToPath(new URL("../../" + file, import.meta.url));
  const lines: string[] = [];
  if (runOffline([command, file], (line) => lines.push(line)) !== 0)
    throw Error("Example command failed.");
  return lines;
}
const lineup = output("redraft", "tests/fixtures/redraft-ppr.example.json");
const learn = output("learn", "tests/fixtures/decision-review.example.json");
const payload = JSON.stringify({ projected, official, lineup, learn }).replace(
  /</g,
  "\\u003c",
);
const target = process.argv[2];
if (!target || process.argv.length !== 3 || !target.endsWith(".html")) {
  console.error("Usage: npm run demo -- <new-preview.html>");
  process.exitCode = 1;
} else {
  const template = fs.readFileSync(
    new URL("./preview.template.html", import.meta.url),
    "utf8",
  );
  const marker = /\/\* ENGINE_DATA \*\/\s*null/;
  if (!marker.test(template))
    throw new Error("Preview template marker is missing.");
  fs.writeFileSync(
    target,
    template.replace(marker, () => payload),
    { flag: "wx" },
  );
  console.log("Wrote the synthetic, offline Dynasty GM demo.");
}
