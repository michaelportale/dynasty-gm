import base64
import importlib
import io
import getpass
import json
import subprocess
import sys
import unittest
import urllib.error
import urllib.request
import warnings
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from fixtures import CMC, USER_ID


def jwt(payload):
    encoded = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    return "header." + encoded + ".signature"


class Response(io.BytesIO):
    def __init__(self, body):
        super().__init__(body if isinstance(body, bytes) else json.dumps(body).encode())


class CaptureOpener:
    def __init__(self, body):
        self.body = body
        self.requests = []

    def open(self, request, timeout):
        self.requests.append((request, timeout))
        if isinstance(self.body, Exception):
            raise self.body
        return Response(self.body)


class ClientTests(unittest.TestCase):
    def setUp(self):
        try:
            self.module = importlib.import_module("sleeper_local.client")
        except ModuleNotFoundError:
            self.fail("Credential and fixed-read client have not been implemented")
        # Keychain I/O is mocked in every test; pretend to be macOS so the suite runs on Linux CI too.
        platform = patch("sleeper_local.client.sys.platform", "darwin")
        platform.start()
        self.addCleanup(platform.stop)

    def test_prompted_connect_keeps_secret_out_of_arguments(self):
        secret = "synthetic-" + "x" * 600
        with patch.object(self.module.sys.stdin, "isatty", return_value=True), \
                patch("sleeper_local.client.getpass.getpass", return_value=secret), \
                patch("sleeper_local.client.store_session") as store:
            self.module.Keychain(run=lambda *a, **k: self.fail("No writer subprocess")).connect()
        store.assert_called_once_with(secret)

    def test_prompt_refuses_echo_fallback(self):
        def unsafe(*args):
            warnings.warn("fallback", getpass.GetPassWarning)
            return "synthetic-secret"
        with patch.object(self.module.sys.stdin, "isatty", return_value=True), \
                patch("sleeper_local.client.getpass.getpass", side_effect=unsafe), \
                patch("sleeper_local.client.store_session") as store:
            with self.assertRaises(self.module.ReaderError):
                self.module.Keychain().connect()
        store.assert_not_called()

    def test_noninteractive_connect_refuses_without_process(self):
        invocations = []
        with patch.object(self.module.sys.stdin, "isatty", return_value=False):
            with self.assertRaises(self.module.ReaderError):
                self.module.Keychain(run=lambda *a, **k: invocations.append(a)).connect()
        self.assertEqual(invocations, [])

    def test_keychain_output_is_internal_and_errors_are_sanitized(self):
        def good(command, **kwargs):
            self.assertTrue(kwargs["capture_output"])
            self.assertNotIn("synthetic-secret", str(command))
            return subprocess.CompletedProcess(command, 0, "synthetic-secret\n", "")
        self.assertEqual(self.module.Keychain(run=good).read(), "synthetic-secret")
        def bad(command, **kwargs):
            return subprocess.CompletedProcess(command, 1, "synthetic-secret", "synthetic-secret")
        with self.assertRaises(self.module.ReaderError) as error:
            self.module.Keychain(run=bad).read()
        self.assertNotIn("synthetic-secret", str(error.exception))

    def test_keychain_timeout_is_not_reported_as_missing_inbox(self):
        def run(command, **kwargs):
            raise subprocess.TimeoutExpired(command, 1, output=b"synthetic-secret")
        with self.assertRaises(self.module.ReaderError) as error:
            self.module.Keychain(run=run).read()
        self.assertNotIn("synthetic-secret", str(error.exception))

    def test_jwt_hint_matches_account_and_expiry(self):
        hint = self.module.token_hint(jwt({"user_id": USER_ID, "exp": 2000000000}), now=1000)
        self.assertEqual(hint["userIdHint"], USER_ID)
        self.assertEqual(hint["expiresAtHint"], "2033-05-18T03:33:20Z")
        self.assertFalse(hint["verified"])

    def test_expired_mismatched_and_header_injection_tokens_refused(self):
        for token in [jwt({"exp": 10}), jwt({"user_id": "different"}), "a\nb", "", "x" * 20000]:
            with self.subTest(kind=token[:10]):
                with self.assertRaises(self.module.ReaderError):
                    self.module.token_hint(token, now=1000)

    def test_opaque_session_can_be_checked_without_claiming_identity(self):
        hint = self.module.token_hint("synthetic-secret")
        self.assertIsNone(hint["expiresAtHint"])
        self.assertFalse(hint["verified"])

    def test_fixed_query_is_read_only_and_scoped_to_verified_roster(self):
        opener = CaptureOpener({"data": {"league_transactions_filtered": [CMC]}})
        result = self.module.SleeperClient(opener=opener).pending("synthetic-secret", 8)
        self.assertEqual(result[0]["transaction_id"], "9000000000000000002")
        request, timeout = opener.requests[0]
        self.assertEqual(request.full_url, "https://sleeper.com/graphql")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.get_header("Authorization"), "synthetic-secret")
        payload = json.loads(request.data)
        self.assertTrue(payload["query"].strip().startswith("query "))
        self.assertNotIn("mutation", payload["query"])
        self.assertIn("waiver_budget", payload["query"])
        self.assertEqual(payload["variables"]["roster_id_filters"], [8])
        self.assertEqual(payload["variables"]["status_filters"], ["proposed"])
        self.assertEqual(payload["variables"]["type_filters"], ["trade"])
        self.assertEqual(timeout, 30)

    def test_public_decoding_reads_never_receive_authorization(self):
        opener = CaptureOpener([])
        client = self.module.SleeperClient(opener=opener)
        for method in [client.rosters, client.users, client.picks]:
            method()
        opener.body = {}
        client.players()
        for request, _ in opener.requests:
            self.assertIsNone(request.get_header("Authorization"))
            self.assertEqual(request.get_method(), "GET")
            self.assertTrue(request.full_url.startswith("https://api.sleeper.app/v1/"))

    def test_pending_failure_is_never_an_empty_success_or_secret_echo(self):
        bodies = [
            b"not json synthetic-secret", {}, {"data": {"league_transactions_filtered": None}},
            {"data": {"league_transactions_filtered": {}}},
            {"errors": [{"code": "unauthorized", "message": "synthetic-secret"}]},
            {"errors": [{"message": "synthetic-secret"}]},
            urllib.error.URLError("synthetic-secret"),
            urllib.error.HTTPError("url", 401, "synthetic-secret", {}, None),
            TimeoutError("synthetic-secret"),
        ]
        for body in bodies:
            with self.subTest(body_type=type(body).__name__):
                with self.assertRaises(self.module.ReaderError) as error:
                    self.module.SleeperClient(opener=CaptureOpener(body)).pending("synthetic-secret", 3)
                self.assertNotIn("synthetic-secret", str(error.exception))

    def test_empty_pending_list_is_valid(self):
        opener = CaptureOpener({"data": {"league_transactions_filtered": []}})
        self.assertEqual(self.module.SleeperClient(opener=opener).pending("synthetic-secret", 3), [])

    def test_redirect_is_blocked_without_constructing_forwarded_request(self):
        request = urllib.request.Request("https://sleeper.com/graphql", headers={"authorization": "synthetic-secret"})
        with self.assertRaises(self.module.ReaderError):
            self.module.NoRedirect().redirect_request(request, None, 302, "redirect", {}, "https://example.org/")

    def test_invalid_roster_filter_refused_before_network(self):
        opener = CaptureOpener({})
        with self.assertRaises(self.module.ReaderError):
            self.module.SleeperClient(opener=opener).pending("synthetic-secret", "3")
        self.assertEqual(opener.requests, [])

    def test_http_error_response_is_closed_without_leaking_its_body(self):
        body = io.BytesIO(b"synthetic-secret")
        failure = urllib.error.HTTPError("https://sleeper.com/graphql", 401, "denied", {}, body)
        self.addCleanup(failure.close)
        with self.assertRaises(self.module.ReaderError):
            self.module.SleeperClient(opener=CaptureOpener(failure)).pending("synthetic-secret", 3)
        self.assertTrue(body.closed)


if __name__ == "__main__":
    unittest.main()
