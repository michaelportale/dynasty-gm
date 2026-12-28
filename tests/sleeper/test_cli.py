import contextlib
import importlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from fixtures import CMC, PICKS, PLAYERS, BRAVO_OFFER, ROSTERS, USERS, ALPHA_OFFER
from test_client import Response

ROOT = Path(__file__).resolve().parents[2]


class Routes:
    def __init__(self, trades=None, errors=None, *, players=PLAYERS, rosters=ROSTERS, users=USERS, picks=PICKS):
        self.trades = [ALPHA_OFFER, CMC, BRAVO_OFFER] if trades is None else trades
        self.errors = errors
        self.requests = []
        self.public = {"/players/nfl": players, "/rosters": rosters, "/users": users, "/traded_picks": picks}

    def open(self, request, timeout):
        self.requests.append(request)
        if request.full_url == "https://sleeper.com/graphql":
            return Response({"errors": self.errors} if self.errors else
                            {"data": {"league_transactions_filtered": self.trades}})
        for path, body in self.public.items():
            if request.full_url.endswith(path):
                return Response(body)
        raise AssertionError("Unexpected network endpoint")


class ReaderCliCase(unittest.TestCase):
    def setUp(self):
        self.assertTrue((ROOT / "scripts/sleeper_reader.py").exists(), "Reader CLI has not been implemented")
        self.module = importlib.import_module("sleeper_reader")
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name) / "sleeper"
        # Keychain I/O is mocked in every test; pretend to be macOS so the suite runs on Linux CI too.
        platform = patch("sleeper_local.client.sys.platform", "darwin")
        platform.start()
        self.addCleanup(platform.stop)

    def invoke(self, args, routes=None):
        routes = routes or Routes()
        output, errors = io.StringIO(), io.StringIO()
        def run(command, **kwargs):
            if "find-generic-password" in command:
                return subprocess.CompletedProcess(command, 0, "synthetic-secret\n", "")
            raise AssertionError("Unexpected process")
        with patch("sleeper_local.client.subprocess.run", side_effect=run), \
                patch("sleeper_local.client.getpass.getpass", return_value="synthetic-secret"), \
                patch("sleeper_local.client.store_session"), \
                patch("sleeper_local.client.urllib.request.build_opener", return_value=routes), \
                patch.object(self.module, "SNAPSHOT_DIRECTORY", self.directory), \
                patch.object(self.module.config, "CONFIG_DIRECTORY_STAT", self.directory.parent.stat()), \
                patch.object(sys.stdin, "isatty", return_value=True), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            result = self.module.main(args)
        return result, output.getvalue(), errors.getvalue(), routes


class CliTests(ReaderCliCase):
    def test_offers_runs_real_normalization_and_private_storage(self):
        code, output, errors, routes = self.invoke(["offers"])
        self.assertEqual(code, 0, errors)
        self.assertIn("2 incoming", output)
        self.assertIn("1 outgoing", output)
        self.assertIn("Carnell Tate", output)
        self.assertIn("Manager C's 2027 round 1", output)
        self.assertIn("Christian McCaffrey", output)
        self.assertNotIn("synthetic-secret", output + errors)
        stored = json.loads((self.directory / "latest.json").read_text())
        self.assertEqual(len(stored["offers"]), 3)
        self.assertNotIn("synthetic-secret", str(stored))
        self.assertEqual(len(routes.requests), 5)

    def test_json_output_matches_saved_sanitized_report(self):
        code, output, errors, _ = self.invoke(["offers", "--json"])
        self.assertEqual(code, 0, errors)
        self.assertEqual(json.loads(output), json.loads((self.directory / "latest.json").read_text()))

    def test_filtered_aliases_match_the_published_json_and_text(self):
        for alias, expected in [("\x01\u200b", "Unknown manager"), ("   ", "Unknown manager"),
                                (" " * 150 + "tail", "Unknown manager"), ("a" * 151, "a" * 150)]:
            with self.subTest(alias=alias), patch.dict("sleeper_local.offers.MANAGER_NAMES", {"manager_a": alias}):
                code, output, errors, _ = self.invoke(["offers", "--json"], Routes([ALPHA_OFFER]))
                self.assertEqual(code, 0, errors)
                latest = (self.directory / "latest.json").read_text()
                self.assertEqual(output, latest)
                self.assertEqual(json.loads(output)["offers"][0]["partner"], expected)
                code, text, errors, _ = self.invoke(["offers"], Routes([ALPHA_OFFER]))
                self.assertEqual(code, 0, errors)
                self.assertIn(f"[INCOMING] {expected} - ", text)

    def test_blank_alias_is_replaced_before_composing_a_pick_label(self):
        with patch.dict("sleeper_local.offers.MANAGER_NAMES", {"manager_e": "\x01"}):
            code, output, errors, _ = self.invoke(["offers", "--json"], Routes([ALPHA_OFFER]))
        self.assertEqual(code, 0, errors)
        received = json.loads(output)["offers"][0]["receives"]
        self.assertEqual(received[-1]["label"], "Unknown manager's 2027 round 1")

    def test_publication_selects_fields_for_both_disk_and_cli(self):
        from sleeper_local import snapshots
        normalize = self.module.normalize_offers

        def with_unexpected_fields(*args):
            report = normalize(*args)
            report["ignored"] = "omit-this-marker"
            offer = report["offers"][0]
            offer["ignored"] = "omit-this-marker"
            offer["sends"][0]["ignored"] = "omit-this-marker"
            return report

        with patch.object(self.module, "normalize_offers", side_effect=with_unexpected_fields), \
                patch.object(snapshots, "sanitize_report", wraps=snapshots.sanitize_report) as select:
            code, output, errors, _ = self.invoke(["offers", "--json"])
            select.assert_called_once()
        self.assertEqual(code, 0, errors)
        self.assertNotIn("omit-this-marker", output + errors)
        self.assertEqual(output, (self.directory / "latest.json").read_text())
        self.assertEqual(output, next(self.directory.glob("snapshot-*.json")).read_text())

    def test_cli_reports_its_own_publication_when_latest_is_replaced_after_unlock(self):
        publish = self.module.publish_snapshot

        def publish_then_refresh(report, directory, **kwargs):
            first = publish(report, directory, **kwargs)
            publish(dict(report, offers=[]), directory, **kwargs)
            return first

        with patch.object(self.module, "publish_snapshot", side_effect=publish_then_refresh):
            code, output, errors, _ = self.invoke(["offers", "--json"], Routes([ALPHA_OFFER]))
        self.assertEqual(code, 0, errors)
        self.assertEqual(json.loads((self.directory / "latest.json").read_text())["offers"], [])
        self.assertEqual(len(json.loads(output)["offers"]), 1)
        self.assertIn(output, [p.read_text() for p in self.directory.glob("snapshot-*.json")])

    def test_profile_move_at_latest_replacement_returns_the_saved_changes(self):
        for phase, args in (("before", ["offers"]), ("after", ["offers", "--json"])):
            with self.subTest(phase=phase):
                root = Path(self.temporary.name) / phase
                profile, moved, other = root / "active", root / "moved", root / "other"
                self.directory = profile / "sleeper"
                profile.mkdir(parents=True)
                code, _, errors, _ = self.invoke(["offers"], Routes([ALPHA_OFFER]))
                self.assertEqual(code, 0, errors)
                latest = self.directory / "latest.json"
                foreign = json.dumps(dict(json.loads(latest.read_text()), userId="9"))
                (other / "sleeper").mkdir(parents=True)
                (other / "sleeper/latest.json").write_text(foreign)
                replace = os.replace

                def switch_profile():
                    profile.rename(moved)
                    other.rename(profile)

                def move_at_replace(source, destination, **kwargs):
                    if destination == "latest.json" and phase == "before":
                        switch_profile()
                    replace(source, destination, **kwargs)
                    if destination == "latest.json" and phase == "after":
                        switch_profile()

                with patch.object(os, "replace", move_at_replace):
                    code, output, errors, _ = self.invoke(args, Routes([]))
                original = moved / "sleeper"
                saved = (original / "latest.json").read_text()
                self.assertEqual(json.loads(saved)["changes"]["noLongerProposed"], [ALPHA_OFFER["transaction_id"]])
                self.assertIn(saved, [p.read_text() for p in original.glob("snapshot-*.json")])
                self.assertFalse(list(original.glob(".pending-*")))
                self.assertEqual(latest.read_text(), foreign)
                self.assertEqual(list(self.directory.iterdir()), [latest])
                self.assertEqual(code, 0, errors)
                self.assertIn("saved", errors.lower())
                self.assertIn("profile", errors.lower())
                self.assertNotIn("retry", errors.lower())
                self.assertNotIn(str(latest), output + errors)
                if "--json" in args:
                    self.assertEqual(output, saved)
                else:
                    self.assertIn("No longer proposed: " + ALPHA_OFFER["transaction_id"], output)

    def test_lock_close_error_after_publication_keeps_json_and_reports_success(self):
        close = os.close
        lock = self.directory / ".lock"

        def close_with_error(fd):
            is_lock = lock.exists() and os.path.samestat(os.fstat(fd), lock.stat())
            close(fd)
            if is_lock:
                raise OSError("synthetic-secret")

        with patch.object(os, "close", close_with_error):
            code, output, errors, _ = self.invoke(["offers", "--json"])
        saved = (self.directory / "latest.json").read_text()
        self.assertEqual(code, 0, errors)
        self.assertEqual(output, saved)
        self.assertIn("saved", errors.lower())
        self.assertNotIn("synthetic-secret", output + errors)

    def test_failed_read_preserves_snapshot_and_outputs_no_secret(self):
        self.invoke(["offers"])
        before = (self.directory / "latest.json").read_bytes()
        code, output, errors, _ = self.invoke(["offers"], Routes(errors=[{"code": "unauthorized", "message": "synthetic-secret"}]))
        self.assertEqual(code, 1)
        self.assertEqual(output, "")
        self.assertNotIn("synthetic-secret", errors)
        self.assertEqual((self.directory / "latest.json").read_bytes(), before)

    def test_connect_does_not_claim_success_before_live_validation(self):
        code, output, errors, _ = self.invoke(["connect"], Routes(errors=[{"code": "unauthorized"}]))
        self.assertEqual(code, 1)
        self.assertNotIn("Live API access verified", output)
        self.assertIn("stored", errors.lower())
        self.assertFalse(self.directory.exists())

    def test_connect_verifies_read_access_without_saving_snapshot(self):
        code, output, errors, routes = self.invoke(["connect"])
        self.assertEqual(code, 0, errors)
        self.assertIn("Live API access verified", output)
        self.assertFalse(self.directory.exists())
        self.assertEqual(len(routes.requests), 2)

    def test_status_is_local_and_does_not_claim_live_authentication(self):
        code, output, errors, routes = self.invoke(["status"])
        self.assertEqual(code, 0, errors)
        self.assertIn("not checked", output)
        self.assertEqual(routes.requests, [])
        self.assertFalse(self.directory.exists())

    def test_oversized_publication_preserves_a_refreshable_inbox(self):
        code, _, errors, _ = self.invoke(["offers", "--json"])
        self.assertEqual(code, 0, errors)
        latest = self.directory / "latest.json"
        previous = latest.read_bytes()
        history = set(self.directory.glob("snapshot-*.json"))
        # The response fits the network cap, but the selected, indented report
        # exceeds the limit for reading it back on the next refresh.
        budget = ["2-6-" + "1" * 96] * 192
        rows = [dict(CMC, transaction_id=str(i), waiver_budget=budget) for i in range(200)]
        code, output, errors, _ = self.invoke(["offers", "--json"], Routes(rows))
        self.assertEqual(code, 1)
        self.assertFalse(output)
        self.assertIn("oversized", errors)
        self.assertEqual(latest.read_bytes(), previous)
        self.assertEqual(set(self.directory.glob("snapshot-*.json")), history)
        self.assertFalse(list(self.directory.glob(".pending-*")))
        code, output, errors, _ = self.invoke(["offers", "--json"], Routes([]))
        self.assertEqual(code, 0, errors)
        self.assertFalse(json.loads(output)["changes"]["baseline"])

    def test_possible_truncation_is_visible(self):
        trades = []
        for number in range(200):
            trade = dict(CMC, transaction_id=str(1000 + number))
            trades.append(trade)
        code, output, errors, _ = self.invoke(["offers"], Routes(trades=trades))
        self.assertEqual(code, 0, errors)
        self.assertIn("truncated", output.lower())

    def test_help_is_safe_and_unknown_options_do_not_echo_credentials(self):
        for args, expected in [(["--help"], 0), (["offers", "--token", "synthetic-secret"], 2), (["accept"], 2)]:
            result = subprocess.run([sys.executable, str(ROOT / "scripts/sleeper_reader.py"), *args],
                                    capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, expected)
            self.assertNotIn("synthetic-secret", result.stdout + result.stderr)
        self.assertIn("offers", subprocess.run(
            [sys.executable, str(ROOT / "scripts/sleeper_reader.py"), "--help"],
            capture_output=True, text=True, timeout=10).stdout)


if __name__ == "__main__":
    unittest.main()
