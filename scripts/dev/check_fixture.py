#!/usr/bin/env python3
"""Fail if the seeding fixture shares a value with the real league it was shaped on.

Usage: check_fixture.py [fixture] [source]

The source is an untracked folder of raw Sleeper responses, one folder per
season holding league.json, rosters.json and matchups-<week>.json for every
regular-season week. It defaults to .work/*past-seasons. It is never committed,
so CI cannot run this: the pre-commit hook does, whenever the fixture changes.
With no usable source it fails. Matching values are not printed.
"""
import json
import re
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "tests/fixtures/recon-seeding.example.json"


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def add_week(table, rows):
    """Add one week's results to {roster: [wins, losses, ties, cents]}."""
    games = defaultdict(list)
    for row in rows:
        points = row.get("custom_points")
        cents = round((row["points"] if points is None else points) * 100)
        games[row["matchup_id"]].append((row["roster_id"], cents))
    for (a, a_cents), (b, b_cents) in games.values():
        for roster, mine, theirs in ((a, a_cents, b_cents), (b, b_cents, a_cents)):
            entry = table[roster]
            entry[0 if mine > theirs else 1 if mine < theirs else 2] += 1
            entry[3] += mine


def official(rosters):
    for roster in rosters:
        s = roster["settings"]
        yield (s["wins"], s["losses"], s["ties"]), s["fpts"] * 100 + s["fpts_decimal"]


def identifiers(value, key=""):
    """Every ID, name and season label in a Sleeper response."""
    if isinstance(value, dict):
        for name, item in value.items():
            yield from identifiers(item, name)
    elif isinstance(value, list):
        for item in value:
            yield from identifiers(item, key)
    elif isinstance(value, str) and len(value) >= 4 and (key.endswith("_id") or key in ("co_owners", "name", "season")):
        yield value


def real_values(source):
    """Scores, totals, records and identifiers, after every week of every season."""
    scores, totals, records, names = set(), set(), set(), set()
    seasons = sorted(path.parent for path in Path(source).glob("*/league.json"))
    if not seasons:
        raise ValueError("no saved seasons")
    for season in seasons:
        league, rosters = load(season / "league.json"), load(season / "rosters.json")
        weeks = sorted(int(path.stem.split("-")[1]) for path in season.glob("matchups-*.json"))
        last = (league.get("settings") or {}).get("playoff_week_start", len(weeks) + 1) - 1
        if not weeks or weeks != list(range(1, max(last, weeks[-1]) + 1)):
            raise ValueError("a saved season is missing weeks")
        names.update(identifiers(league), identifiers(rosters))
        table = defaultdict(lambda: [0, 0, 0, 0])
        for week in weeks:
            rows = load(season / f"matchups-{week}.json")
            for row in rows:
                scores.update(round(row[key] * 100) for key in ("points", "custom_points") if row.get(key) is not None)
            add_week(table, rows)
            records.update(tuple(entry[:3]) for entry in table.values())
            totals.update(entry[3] for entry in table.values())
        for record, cents in official(rosters):
            records.add(record)
            totals.add(cents)
    return scores, totals, records, names


def shared(text, source):
    """The kinds of value the fixture has in common with the real data."""
    scores, totals, records, names = real_values(source)
    fixture = json.loads(text)
    table = {r["roster_id"]: [*record, cents]
             for r, (record, cents) in zip(fixture["rosters"], official(fixture["rosters"]))}
    entries = [tuple(entry) for entry in table.values()]
    add_week(table, fixture["finalWeek"])
    entries += [tuple(entry) for entry in table.values()]
    found = []
    if any(round(row["points"] * 100) in scores for row in fixture["finalWeek"]):
        found.append("weekly score")
    if any(entry[3] in totals for entry in entries):
        found.append("team total")
    if any(entry[:3] in records for entry in entries):
        found.append("W-L record")
    if any(re.search(rf"(?<!\w){re.escape(name)}(?!\w)", text, re.IGNORECASE) for name in names):
        found.append("ID, name or season")
    return found


def main(argv):
    fixture = argv[0] if argv else FIXTURE
    source = argv[1] if len(argv) > 1 else next(iter(sorted(ROOT.glob(".work/*past-seasons"))), ROOT / ".work/past-seasons")
    text = Path(fixture).read_text(encoding="utf-8")
    try:
        found = shared(text, source)
    except (OSError, ValueError, KeyError) as error:
        print(f"check_fixture: nothing was checked, no usable real data in {source} ({type(error).__name__}).")
        return 1
    if found:
        print(f"check_fixture: the fixture shares a real {', '.join(found)}. Change SEED and regenerate. (Values are not printed.)")
        return 1
    print("check_fixture: no score, total, record, ID, name or season is shared with the real data.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
