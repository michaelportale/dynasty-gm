import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/seeding"))
sys.path.insert(0, str(ROOT / "scripts/dev"))
import check_fixture
import generate_seeding

FIXTURE = ROOT / "tests/fixtures/recon-seeding.example.json"


def cents(settings):
    return settings["fpts"] * 100 + settings["fpts_decimal"]


class SeedingFixtureTests(unittest.TestCase):
    def setUp(self):
        self.season = json.loads(FIXTURE.read_text(encoding="utf-8"))

    def test_fixture_is_exactly_what_the_generator_makes(self):
        self.assertEqual(self.season, generate_seeding.build())

    def test_final_week_decides_ties_on_points(self):
        """Places are by final standing. Tied records in brackets, best points first."""
        self.assertEqual(self.groups(final=False), [[1], [2], [3, 5, 4], [8, 6], [7, 9], [10], [11, 12]])
        self.assertEqual(self.groups(final=True), [[1], [2, 3, 4, 5], [6], [7, 8], [9], [10], [11, 12]])

    def test_records_add_up(self):
        settings = [r["settings"] for r in self.season["rosters"]]
        self.assertEqual({s["wins"] + s["losses"] for s in settings}, {15})
        self.assertEqual(sum(s["wins"] for s in settings), sum(s["losses"] for s in settings))

    def groups(self, final):
        points = {row["roster_id"]: row for row in self.season["finalWeek"]}
        table = {False: {}, True: {}}
        for roster in self.season["rosters"]:
            mine = points[roster["roster_id"]]
            other = next(r for r in points.values() if r["matchup_id"] == mine["matchup_id"] and r is not mine)
            wins, total = roster["settings"]["wins"], cents(roster["settings"])
            table[False][roster["roster_id"]] = (wins, total)
            table[True][roster["roster_id"]] = (wins + (mine["points"] > other["points"]),
                                                total + round(mine["points"] * 100))
        place = {i: n for n, i in enumerate(sorted(table[True], key=table[True].get, reverse=True), 1)}
        chosen, out = table[final], {}
        for i in sorted(chosen, key=chosen.get, reverse=True):
            out.setdefault(chosen[i][0], []).append(place[i])
        return list(out.values())


class CheckFixtureTests(unittest.TestCase):
    """The comparison with a real season, tried on an invented "real" season."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name) / "source"
        season = self.source / "1998"
        season.mkdir(parents=True)
        self.save(season / "league.json", {"league_id": "555000111", "name": "Pretend League", "season": "1998"})
        self.save(season / "rosters.json", [
            {"roster_id": 1, "owner_id": "555000222", "co_owners": ["555000444"],
             "settings": {"wins": 1, "losses": 1, "ties": 0, "fpts": 190, "fpts_decimal": 75}},
            {"roster_id": 2, "owner_id": "555000333", "co_owners": None,
             "settings": {"wins": 1, "losses": 1, "ties": 0, "fpts": 185, "fpts_decimal": 50}}])
        for week, (a, b) in enumerate([(100.5, 90.25), (90.25, 95.25)], 1):
            self.save(season / f"matchups-{week}.json", [
                {"roster_id": 1, "matchup_id": 1, "points": a, "custom_points": None},
                {"roster_id": 2, "matchup_id": 1, "points": b, "custom_points": None}])
        self.fixture = Path(tmp.name) / "fixture.json"
        self.season = {
            "league": {"league_id": "1", "season": "2099"},
            "rosters": [
                {"roster_id": 1, "owner_id": "2",
                 "settings": {"wins": 2, "losses": 1, "ties": 0, "fpts": 300, "fpts_decimal": 0}},
                {"roster_id": 2, "owner_id": "3",
                 "settings": {"wins": 1, "losses": 2, "ties": 0, "fpts": 280, "fpts_decimal": 0}}],
            "finalWeek": [{"roster_id": 1, "matchup_id": 1, "points": 120.5},
                          {"roster_id": 2, "matchup_id": 1, "points": 80.5}]}

    def save(self, path, value):
        path.write_text(json.dumps(value), encoding="utf-8")

    def run_check(self, source=None):
        self.save(self.fixture, self.season)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = check_fixture.main([str(self.fixture), str(source or self.source)])
        return code, out.getvalue()

    def rejects(self, kind, secret):
        code, out = self.run_check()
        self.assertEqual(code, 1, out)
        self.assertIn(kind, out)
        self.assertNotIn(secret, out)

    def test_passes_a_fixture_that_shares_nothing(self):
        code, out = self.run_check()
        self.assertEqual(code, 0, out)

    def test_rejects_a_real_weekly_score(self):
        self.season["finalWeek"][0]["points"] = 100.5
        self.rejects("weekly score", "100.5")

    def test_rejects_a_real_season_total(self):
        self.season["rosters"][0]["settings"].update(fpts=190, fpts_decimal=75)
        self.rejects("team total", "190")

    def test_rejects_a_real_total_reached_after_the_final_week(self):
        self.season["rosters"][0]["settings"].update(fpts=70, fpts_decimal=25)
        self.rejects("team total", "190")

    def test_rejects_a_real_total_from_partway_through_the_season(self):
        self.season["rosters"][1]["settings"].update(fpts=90, fpts_decimal=25)
        self.rejects("team total", "90.25")

    def test_rejects_a_real_record(self):
        self.season["rosters"][0]["settings"].update(wins=1, losses=1)
        self.rejects("W-L record", "1-1")

    def test_rejects_a_real_record_reached_after_the_final_week(self):
        self.season["rosters"][0]["settings"].update(wins=0, losses=1)
        self.rejects("W-L record", "1-1")

    def test_rejects_a_real_id_name_or_season(self):
        for value in ("555000111", "555000222", "555000444", "Pretend League", "1998"):
            with self.subTest(value):
                self.season["note"] = f"from {value}."
                self.rejects("ID, name or season", value)

    def test_fails_when_there_is_no_real_data_to_compare(self):
        code, out = self.run_check(source=self.source / "missing")
        self.assertEqual(code, 1)
        self.assertIn("nothing was checked", out)

    def test_fails_when_a_season_is_missing_weeks(self):
        (self.source / "1998/matchups-1.json").unlink()
        code, out = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("nothing was checked", out)


if __name__ == "__main__":
    unittest.main()
