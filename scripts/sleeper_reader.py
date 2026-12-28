#!/usr/bin/env python3
"""Repeatable, read-only offer checks for the configured Sleeper league."""

import argparse
from datetime import datetime, timezone
import json
import sys

from sleeper_local.client import Keychain, LIMIT, SleeperClient, token_hint
from sleeper_local import config
from sleeper_local.offers import USER_ID, ReaderError, normalize_offers, resolve_roster
from sleeper_local.snapshots import publish_snapshot

SNAPSHOT_DIRECTORY = config.CONFIG_DIRECTORY / "sleeper"


class SafeParser(argparse.ArgumentParser):
    def error(self, message):
        # argparse's default error echoes unknown arguments, which might be a token.
        self.exit(2, "Unsupported command or options. Use --help; never pass a session token as an argument.\n")


def render_report(report):
    offers = report["offers"]
    changes = report["changes"]
    incoming = sum(o["direction"] == "incoming" for o in offers)
    outgoing = sum(o["direction"] == "outgoing" for o in offers)
    waiting = sum(o["direction"] == "awaiting_execution" for o in offers)
    lines = [f"Sleeper offers checked at {report['retrievedAt']}",
             f"{incoming} incoming | {outgoing} outgoing | {waiting} already consented; still proposed",
             "Read-only snapshot; availability can change after this check."]
    for offer in offers:
        heading = {"incoming": "INCOMING", "outgoing": "OUTGOING", "awaiting_execution": "AWAITING EXECUTION"}[offer["direction"]]
        lines.extend(["", f"[{heading}] {offer['partner']} - {offer['transactionId']}",
                      "You give: " + (" + ".join(a["label"] for a in offer["sends"]) or "(no decoded assets)"),
                      "You get:  " + (" + ".join(a["label"] for a in offer["receives"]) or "(no decoded assets)"),
                      f"Proposed: {offer['observedAt']}"])
        for warning in offer["warnings"]:
            lines.append("Warning: " + warning)
        if offer["unresolvedFaab"]:
            lines.append("Unresolved FAAB encoding: " + ", ".join(offer["unresolvedFaab"]))
    lines.append("")
    if changes["baseline"]:
        lines.append("First saved snapshot; future checks will show changes.")
    else:
        lines.append(f"Since {changes['previousRetrievedAt']}: {len(changes['new'])} new, "
                     f"{len(changes['changed'])} changed, {len(changes['noLongerProposed'])} no longer proposed.")
        if changes["noLongerProposed"]:
            lines.append("No longer proposed: " + ", ".join(changes["noLongerProposed"]) + " (final disposition unknown)")
        if changes["absenceUndetermined"]:
            lines.append("The limited query omitted earlier IDs; their current proposal status is undetermined.")
    lines.extend("Note: " + warning for warning in report["warnings"])
    return "\n".join(lines)


def _run(args):
    keychain = Keychain()
    if args.command == "connect":
        print("At the hidden prompt, paste only the Sleeper authorization value and press Enter.", flush=True)
        print("It will not be displayed or put in shell history.", flush=True)
        keychain.connect()
        try:
            token = keychain.read()
            client = SleeperClient()
            roster_id = resolve_roster(client.rosters(), USER_ID)
            client.pending(token, roster_id)
        except ReaderError as error:
            raise ReaderError(f"Credential stored, but live validation did not finish: {error}") from None
        print("Live API access verified for the configured account. The session is stored in the dedicated Keychain item.")
        print("Use the offers command to retrieve and save a decoded snapshot.")
        return 0

    token = keychain.read()
    hint = token_hint(token)
    if args.command == "status":
        print("The dedicated Sleeper credential is accessible in Keychain.")
        print("Expiry hint (unverified): " + (hint["expiresAtHint"] or "not available"))
        print("Live API access not checked; run offers to verify it.")
        return 0

    # Resolving the config parent must not bypass the storage link checks.
    if config.PARENT_IS_LINK and (config.CONFIG_PATH.parent.name == ".local" or not SNAPSHOT_DIRECTORY.exists()):
        raise ReaderError("Refusing symlinked snapshot storage.")
    client = SleeperClient()
    rosters = client.rosters()
    roster_id = resolve_roster(rosters, USER_ID)
    trades = client.pending(token, roster_id)
    proposal_retrieved_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    players, users, picks = client.players(), client.users(), client.picks()
    report = normalize_offers(trades, players, rosters, users, picks, roster_id, proposal_retrieved_at)
    if len(trades) >= LIMIT:
        report["possiblyTruncated"] = True
        report["warnings"].append("The query limit was reached; the offer list may be truncated.")
    notices = []
    report = publish_snapshot(
        report, SNAPSHOT_DIRECTORY, expected_parent=config.CONFIG_DIRECTORY_STAT, notices=notices
    )
    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(render_report(report))
        if not notices:
            print(f"\nSaved privately: {SNAPSHOT_DIRECTORY / 'latest.json'}")
    for notice in notices:
        print(f"Warning: {notice}", file=sys.stderr)
    return 0


def main(argv=None):
    config.require()
    parser = SafeParser(description="Read-only Sleeper offers using one dedicated macOS Keychain session.")
    commands = parser.add_subparsers(dest="command", required=True, parser_class=SafeParser)
    commands.add_parser("connect", help="Store/replace the session through a local hidden prompt and verify read access")
    commands.add_parser("status", help="Check local credential availability without printing it")
    offers = commands.add_parser("offers", help="Retrieve, decode, and privately save current pending offers")
    offers.add_argument("--json", action="store_true", help="Print the sanitized snapshot as JSON")
    args = parser.parse_args(argv)
    try:
        return _run(args)
    except ReaderError as error:
        print(f"Sleeper reader: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Sleeper reader interrupted; no Sleeper trade or roster was changed.", file=sys.stderr)
        return 130
    except Exception:
        # Do not emit tracebacks with request objects, headers, or credential locals.
        print("Sleeper reader: unexpected local failure. No diagnostic credential data were printed.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
