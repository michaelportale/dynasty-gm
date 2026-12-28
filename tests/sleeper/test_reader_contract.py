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

    def test_invalid_peer_or_wrong_scope_never_replaces_the_inbox(self):
        self.directory.mkdir()
        first, second = self.trades[:2]
        cases = [
            ([first, first], {}, "duplicate proposal"),
            ([first, dict(second, drops={})], {}, "incomplete player"),
            ([first, dict(second, roster_ids=[6, 6])], {}, "participants"),
            ([first], {"leagueId": "9"}, "unreadable"),
            ([first], {"userId": "9"}, "unreadable"),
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
