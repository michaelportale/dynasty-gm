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
// Wins and points for, by roster, after 13 weeks: 52 games, 52 wins.
const standings = [
  [10, 1550],
  [9, 1500],
  [7, 1460],
  [6, 1420],
  [6, 1330],
  [5, 1310],
  [5, 1410],
  [4, 1300],
] as const;
const rosters = standings.map(([wins, fpts], i) => ({
  roster_id: i + 1,
  settings: { wins, losses: 13 - wins, ties: 0, fpts, fpts_decimal: 0 },
}));
// This week's score and matchup, by roster.
const week = [
  [120, 1],
  [97.2, 2],
  [115, 3],
  [110, 4],
  [105, 4],
  [100, 2],
  [90, 3],
  [101, 1],
] as const;
const projected = Array.from({ length: 61 }, (_, i) => {
  const add = i / 10;
  return renderRecon(
    league,
    rosters,
    [],
    7,
    1,
    labels,
    week.map(([points, matchup_id], k) => ({
      roster_id: k + 1,
      matchup_id,
      points: points + (k === 1 ? add : 0),
    })),
  );
});
// The same league once that week has been played as scored above: the
// bracket is confirmed only when every roster has all 14 results.
const finished = week.map(([points, matchup], i) => {
  const [wins, fpts] = standings[i] ?? [0, 0];
  const won = week.some(
    ([other, m], k) => k !== i && m === matchup && other < points,
  );
  const cents = fpts * 100 + Math.round(points * 100);
  return {
    roster_id: i + 1,
    settings: {
      wins: wins + Number(won),
      losses: 13 - wins + Number(!won),
      ties: 0,
      fpts: Math.floor(cents / 100),
      fpts_decimal: cents % 100,
    },
  };
});
const official = renderRecon(
  league,
  finished,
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
