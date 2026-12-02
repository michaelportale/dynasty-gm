"""One dedicated credential and fixed read endpoints; no Sleeper write API."""

import base64
import getpass
from datetime import datetime, timezone
import json
import math
import subprocess
import sys
import time
import urllib.error
import urllib.request
import warnings

from .offers import ACCOUNT, LEAGUE_ID, USER_ID, ReaderError, positive_int
from .keychain_store import store_session

SERVICE = "dynasty-gm.sleeper"
LIMIT = 200
GRAPHQL_URL = "https://sleeper.com/graphql"
PUBLIC_ROOT = "https://api.sleeper.app/v1"
MAX_RESPONSE_BYTES = 32 * 1024 * 1024
PENDING_QUERY = """
query league_transactions_filtered(
  $league_id: Snowflake!, $type_filters: [String], $status_filters: [String],
  $roster_id_filters: [Int], $limit: Int
) {
  league_transactions_filtered(
    league_id: $league_id, type_filters: $type_filters,
    status_filters: $status_filters, roster_id_filters: $roster_id_filters,
    limit: $limit
  ) {
    transaction_id status creator consenter_ids roster_ids created
    adds drops draft_picks waiver_budget
  }
}
"""


class Keychain:
    def __init__(self, run=None):
        self._run = run or subprocess.run

    def connect(self):
        if sys.platform != "darwin":
            raise ReaderError("Keychain setup requires macOS.")
        if not sys.stdin.isatty():
            raise ReaderError("Run connect yourself in Terminal; the token prompt must be interactive.")
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                token = getpass.getpass("Sleeper session token (hidden): ")
        except (getpass.GetPassWarning, EOFError, OSError):
            raise ReaderError("A hidden token prompt was unavailable. Retry connect yourself in Terminal.") from None
        token_hint(token)
        store_session(token)

    def read(self):
        if sys.platform != "darwin":
            raise ReaderError("Credential access requires macOS Keychain.")
        command = ["/usr/bin/security", "find-generic-password", "-a", ACCOUNT, "-s", SERVICE, "-w"]
        try:
            result = self._run(command, capture_output=True, text=True, timeout=45, check=False)
        except (OSError, subprocess.SubprocessError):
            raise ReaderError("Keychain access did not finish. Unlock/allow the dedicated item, then retry.") from None
        if result.returncode != 0 or not isinstance(result.stdout, str):
            raise ReaderError("The dedicated Sleeper session is missing or inaccessible. Run connect locally.")
        token = result.stdout.rstrip("\n")
        token_hint(token)
        return token


def token_hint(token, now=None):
    """Reject unsafe/expired/mismatched hints; decoding is NOT signature verification."""
    if (not isinstance(token, str) or not token or len(token) > 16384
            or any(ord(c) <= 32 or ord(c) > 126 for c in token)):
        raise ReaderError("Invalid session value. Run connect and paste only the authorization header value.")
    payload = {}
    if token.count(".") == 2:
        try:
            body = token.split(".")[1]
            decoded = base64.urlsafe_b64decode(body + "=" * (-len(body) % 4))
            payload = json.loads(decoded)
            if not isinstance(payload, dict):
                raise ValueError
        except (ValueError, UnicodeError):
            raise ReaderError("The session has invalid identity hints. Replace it through connect.") from None
    user_hint = payload.get("user_id")
    if user_hint is not None and str(user_hint) != USER_ID:
        raise ReaderError("The session appears to belong to a different account. Sign in as the configured account and reconnect.")
    expiry = payload.get("exp")
    expiry_hint = None
    if expiry is not None:
        if type(expiry) not in (float, int) or not math.isfinite(expiry):
            raise ReaderError("The session has an invalid expiry hint. Replace it through connect.")
        if expiry <= (time.time() if now is None else now):
            raise ReaderError("The saved session has expired. Obtain a new session and run connect locally.")
        try:
            expiry_hint = datetime.fromtimestamp(expiry, timezone.utc).isoformat().replace("+00:00", "Z")
        except (ValueError, OverflowError, OSError):
            raise ReaderError("The session has an invalid expiry hint. Replace it through connect.") from None
    return {"userIdHint": str(user_hint) if user_hint is not None else None,
            "expiresAtHint": expiry_hint, "verified": False}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ReaderError("Sleeper redirected the read; no credentials were forwarded.")


class SleeperClient:
    def __init__(self, opener=None):
        self._opener = opener or urllib.request.build_opener(NoRedirect())

    def _json(self, request):
        try:
            with self._opener.open(request, timeout=30) as response:
                body = response.read(MAX_RESPONSE_BYTES + 1)
            if len(body) > MAX_RESPONSE_BYTES:
                raise ReaderError("Sleeper returned an oversized response; the read was stopped.")
            return json.loads(body)
        except urllib.error.HTTPError as error:
            error.close()
            if error.code in (401, 403):
                raise ReaderError("Sleeper refused access. The session may need replacement through connect.") from None
            raise ReaderError("Sleeper returned an HTTP error. Retry the read later.") from None
        except (urllib.error.URLError, OSError, TimeoutError):
            raise ReaderError("Could not reach Sleeper. Check the connection and retry.") from None
        except (ValueError, UnicodeError):
            raise ReaderError("Sleeper returned a non-JSON response; no snapshot was updated.") from None

    def pending(self, token, roster_id):
        positive_int(roster_id)
        token_hint(token)
        payload = {
            "operationName": "league_transactions_filtered", "query": PENDING_QUERY,
            "variables": {"league_id": LEAGUE_ID, "type_filters": ["trade"],
                          "status_filters": ["proposed"], "roster_id_filters": [roster_id], "limit": LIMIT},
        }
        request = urllib.request.Request(
            GRAPHQL_URL, data=json.dumps(payload).encode(),
            headers={"authorization": token, "Content-Type": "application/json",
                     "User-Agent": "dynasty-gm-readonly/0.1"},
        )
        result = self._json(request)
        if not isinstance(result, dict):
            raise ReaderError("Sleeper returned invalid pending-trade data.")
        errors = result.get("errors")
        if errors:
            items = errors if isinstance(errors, list) else [errors]
            if any(isinstance(e, dict) and e.get("code") == "unauthorized" for e in items):
                raise ReaderError("Sleeper rejected the saved session. Obtain a new session and run connect locally.")
            raise ReaderError("Sleeper could not complete the pending-trade query; no snapshot was updated.")
        data = result.get("data")
        rows = data.get("league_transactions_filtered") if isinstance(data, dict) else None
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ReaderError("Sleeper returned invalid pending-trade data; no snapshot was updated.")
        return rows

    def _public(self, path, shape):
        allowed = {"/players/nfl", f"/league/{LEAGUE_ID}/rosters",
                   f"/league/{LEAGUE_ID}/users", f"/league/{LEAGUE_ID}/traded_picks"}
        if path not in allowed:
            raise ReaderError("This reader only supports its fixed league-decoding endpoints.")
        request = urllib.request.Request(PUBLIC_ROOT + path, headers={"User-Agent": "dynasty-gm-readonly/0.1"})
        result = self._json(request)
        if not isinstance(result, shape):
            raise ReaderError("Sleeper returned invalid public decoding data; no snapshot was updated.")
        return result

    def players(self):
        return self._public("/players/nfl", dict)

    def rosters(self):
        return self._public(f"/league/{LEAGUE_ID}/rosters", list)

    def users(self):
        return self._public(f"/league/{LEAGUE_ID}/users", list)

    def picks(self):
        return self._public(f"/league/{LEAGUE_ID}/traded_picks", list)
