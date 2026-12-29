"""Compare the real offers CLI with the same reviewed reports Node reads."""
import datetime as dt
import json
from unittest.mock import patch

from test_cli import ROOT, ReaderCliCase, Routes

CORPUS = ROOT / "tests" / "parity" / "reader" / "v1"


def fixture(name):
    return json.loads((CORPUS / f"{name}.json").read_text(encoding="utf-8"))


class ReaderContractTests(ReaderCliCase):
    def setUp(self):
        super().setUp()
        self.inputs = fixture("input")
        self.trades = self.inputs.pop("trades")
        self.inputs.pop("description")
        self.latest = self.directory / "latest.json"

    def publish(self, trades, at, limit=200):
        with patch.object(self.module, "datetime") as clock, \
                patch.object(self.module, "LIMIT", limit), patch("sleeper_local.client.LIMIT", limit):
            clock.now.return_value = dt.datetime.fromisoformat(at.replace("Z", "+00:00"))
            code, output, error, _ = self.invoke(["offers", "--json"], Routes(trades, **self.inputs))
        self.assertNotIn("omit-this-marker", output + error)
        return code, output, error

    def test_cli_json_history_and_latest_match_reviewed_reports(self):
        # Use a small query cap for the middle read. test_cli covers the actual 200-row boundary.
        cases = [
            ("offers", self.trades, "2026-11-19T11:54:00.123456Z", 200),
            ("limited", [self.trades[2]], "2026-11-19T11:55:00Z", 1),
            ("empty", [], "2026-11-19T11:56:00Z", 200),
        ]
        history = set()
        for name, trades, at, limit in cases:
            with self.subTest(name=name):
                code, output, error = self.publish(trades, at, limit)
                self.assertEqual((code, error), (0, ""))
                expected = fixture(name)
                self.assertEqual(json.loads(output), expected)
                current = set(self.directory.glob("snapshot-*.json"))
                self.assertTrue(history <= current)
                self.assertEqual(len(current - history), 1)
                for path in [self.latest, *(current - history)]:
                    self.assertEqual(json.loads(path.read_text(encoding="utf-8")), expected)
                history = current

    def test_transaction_ids_round_trip_as_strings_and_incompatible_rows_reject_the_batch(self):
        ids = fixture("transaction-ids")
        rows = [dict(self.trades[0], transaction_id=value) for value in ids["accepted"]]
        code, output, error = self.publish(rows, "2026-11-19T11:55:00Z")
        self.assertEqual(code, 0, error)
        self.assertEqual([row["transactionId"] for row in json.loads(output)["offers"]], ids["accepted"])
        prior = self.latest.read_bytes()
        for value in ids["rejected"]:
            with self.subTest(value=value):
                invalid = dict(self.trades[0], transaction_id=value)
                code, output, error = self.publish([rows[0], invalid], "2026-11-19T11:56:00Z")
                self.assertEqual((code, output), (1, ""))
                self.assertIn("proposal", error)
                self.assertEqual(self.latest.read_bytes(), prior)
        self.assertEqual(len(list(self.directory.glob("snapshot-*.json"))), 1)

    def test_delayed_public_decoding_cannot_publish_an_older_empty_inbox(self):
        from sleeper_local.snapshots import publish_snapshot

        prior = fixture("offers")
        open_route = Routes.open
        saved = []

        def finish_newer_read(routes, request, timeout):
            if request.full_url.endswith("/players/nfl"):
                publish_snapshot(prior, self.directory)
                saved.append(self.latest.read_bytes())
            return open_route(routes, request, timeout)

        # The first reader has already timestamped its empty pending response.
        with patch.object(Routes, "open", finish_newer_read):
            code, output, error = self.publish([], "2026-11-19T11:54:00.123455Z")
        self.assertEqual(len(saved), 1)
        self.assertEqual(code, 1)
        self.assertEqual(output, "")
        self.assertIn("newer", error)
        self.assertEqual(self.latest.read_bytes(), saved[0])
        self.assertEqual(len(list(self.directory.glob("snapshot-*.json"))), 1)
        self.assertFalse(list(self.directory.glob(".pending-*")))

    def test_publication_order_compares_instants_across_offsets(self):
        self.directory.mkdir()
        prior = dict(fixture("empty"), retrievedAt="2026-11-19T13:55:00+02:00")
        self.latest.write_text(json.dumps(prior))
        code, _, error = self.publish([], "2026-11-19T11:54:59Z")
        self.assertEqual(code, 1)
        self.assertIn("newer", error)
        self.assertEqual(list(self.directory.iterdir()), [self.latest])
        self.assertEqual(json.loads(self.latest.read_text()), prior)
        for at in ("2026-11-19T11:55:00Z", "2026-11-19T11:55:01Z"):
            code, _, error = self.publish([], at)
            self.assertEqual(code, 0, error)

    def test_newer_snapshot_between_first_check_and_lock_is_preserved(self):
        from sleeper_local import snapshots

        self.directory.mkdir()
        newer = fixture("offers")
        lock = snapshots.fcntl.flock

        def finish_before_lock(handle, flags):
            self.latest.write_text(json.dumps(newer))
            lock(handle, flags)

        with patch.object(snapshots.fcntl, "flock", finish_before_lock):
            code, output, error = self.publish([], "2026-11-19T11:53:59Z")
        self.assertEqual((code, output), (1, ""))
        self.assertIn("newer", error)
        self.assertEqual(json.loads(self.latest.read_text()), newer)
        self.assertFalse(list(self.directory.glob("snapshot-*.json")))

    def test_old_digit_ids_remain_readable_for_changes_only(self):
        self.directory.mkdir()
        prior = fixture("offers")
        old_ids = ["١٢", "1234567890123456789012345"]
        prior["offers"] = [dict(prior["offers"][0], transactionId=value) for value in old_ids]
        self.latest.write_text(json.dumps(prior))
        code, output, error = self.publish([], "2026-11-19T11:56:00Z")
        self.assertEqual(code, 0, error)
        self.assertEqual(json.loads(output)["changes"]["noLongerProposed"], sorted(old_ids))

    def test_invalid_peer_or_wrong_scope_never_replaces_the_inbox(self):
        self.directory.mkdir()
        first, second = self.trades[:2]
        cases = [
            ([first, first], {}, "duplicate proposal"),
            ([first, dict(second, drops={})], {}, "incomplete player"),
            ([first, dict(second, roster_ids=[6, 6])], {}, "participants"),
            ([first], {"leagueId": "9"}, "different league or account"),
            ([first], {"userId": "9"}, "different league or account"),
            ([first], {"myRosterId": 9}, "roster identity"),
        ]
        for trades, change, reason in cases:
            with self.subTest(change=change, reason=reason):
                prior = json.dumps({**fixture("offers"), **change}).encode()
                self.latest.write_bytes(prior)
                code, output, error = self.publish(trades, "2026-11-19T11:55:00Z")
                self.assertEqual((code, output), (1, ""))
                self.assertIn(reason, error)
                self.assertEqual(self.latest.read_bytes(), prior)
                self.assertFalse(list(self.directory.glob("snapshot-*.json")))

    def test_new_season_league_says_how_to_start_a_new_inbox(self):
        self.directory.mkdir()
        old = json.dumps({**fixture("offers"), "leagueId": "9"})
        self.latest.write_text(old)
        (self.directory / "snapshot-old.json").write_text(old)
        code, _, error = self.publish(self.trades, "2026-11-19T11:55:00Z")
        self.assertEqual(code, 1)
        self.assertIn("move the whole sleeper folder", error)
        # Moving only latest.json aside is the natural wrong turn.
        self.latest.unlink()
        code, _, error = self.publish(self.trades, "2026-11-19T11:55:00Z")
        self.assertEqual(code, 1)
        self.assertIn("move the whole sleeper folder", error)
        self.directory.rename(self.directory.with_name("sleeper-old"))
        code, _, error = self.publish(self.trades, "2026-11-19T11:55:00Z")
        self.assertEqual((code, error), (0, ""))

    def test_a_team_defense_does_not_block_the_batch(self):
        self.inputs["players"] = {**self.inputs["players"],
                                  "DET": {"first_name": "Detroit", "last_name": "Lions", "position": "DEF"}}
        first = self.trades[0]
        sender, recipient = first["roster_ids"]
        offer = dict(first, transaction_id="77", adds={"DET": recipient}, drops={"DET": sender}, draft_picks=[])
        for at in ("2026-11-19T11:55:00Z", "2026-11-19T11:56:00Z"):  # the second read uses the first as its baseline
            code, output, error = self.publish([first, offer], at)
            self.assertEqual((code, error), (0, ""))
        defense = json.loads(output)["offers"][1]
        asset, = defense["sends"] + defense["receives"]
        self.assertEqual((asset["playerId"], asset["label"]), ("DET", "Detroit Lions"))
        self.assertEqual(defense["warnings"], [])

    def test_consumer_only_legacy_files_and_corrupt_ids_cannot_become_diff_baselines(self):
        self.directory.mkdir()
        corrupt = fixture("offers")
        corrupt["offers"][0]["transactionId"] = "not-an-id"
        for saved in (fixture("legacy"), corrupt):
            with self.subTest(version=saved.get("schemaVersion")):
                prior = json.dumps(saved).encode()
                self.latest.write_bytes(prior)
                code, output, error = self.publish([], "2026-11-19T11:56:00Z")
                self.assertEqual((code, output), (1, ""))
                self.assertIn("unreadable", error)
                self.assertEqual(self.latest.read_bytes(), prior)
                self.assertFalse(list(self.directory.glob("snapshot-*.json")))
