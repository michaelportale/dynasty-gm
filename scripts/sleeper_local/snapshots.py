"""Private selected-field snapshots with atomic latest replacement."""

from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import stat
import tempfile
import uuid

from .offers import LEAGUE_ID, USER_ID, ReaderError, positive_int, safe_name, valid_transaction_id


def _timestamp(value):
    try:
        if not isinstance(value, str) or len(value) > 50:
            raise ValueError
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            raise ValueError
    except ValueError:
        raise ReaderError("Snapshot timestamps are invalid; the latest snapshot was not updated.") from None
    return value


def sanitize_report(report, *, allow_legacy_ids=False):
    """Select known non-secret fields, including at nested asset boundaries."""
    try:
        if (report["schemaVersion"] != 1 or report["leagueId"] != LEAGUE_ID
                or report["userId"] != USER_ID or not isinstance(report["offers"], list)):
            raise ValueError
        result = {"schemaVersion": 1, "leagueId": LEAGUE_ID, "userId": USER_ID,
                  "myRosterId": positive_int(report["myRosterId"]),
                  "possiblyTruncated": report.get("possiblyTruncated", False) is True,
                  "retrievedAt": _timestamp(report["retrievedAt"]), "offers": [],
                  "warnings": [safe_name(w, "Warning") for w in report.get("warnings", [])],
                  "sources": {"pendingOffers": "https://sleeper.com/graphql",
                              "publicDecoding": "https://api.sleeper.app/v1"}}
        for offer in report["offers"]:
            if (offer["status"] != "proposed" or offer["direction"] not in
                    ("incoming", "outgoing", "awaiting_execution")
                    or not valid_transaction_id(offer["transactionId"], allow_legacy=allow_legacy_ids)):
                raise ValueError
            selected = {"transactionId": offer["transactionId"], "status": "proposed",
                        "direction": offer["direction"], "partner": safe_name(offer["partner"], "Unknown manager"),
                        "observedAt": _timestamp(offer["observedAt"]),
                        "retrievedAt": _timestamp(offer["retrievedAt"]),
                        "participantRosterIds": [positive_int(r) for r in offer["participantRosterIds"]],
                        "consenterRosterIds": [positive_int(r) for r in offer["consenterRosterIds"]],
                        "warnings": [safe_name(w, "Warning") for w in offer["warnings"]],
                        "unresolvedFaab": [], "sends": [], "receives": []}
            for encoded in offer.get("unresolvedFaab", []):
                if not isinstance(encoded, str) or any(c not in "0123456789,-" for c in encoded):
                    raise ValueError
                selected["unresolvedFaab"].append(encoded)
            for side in ("sends", "receives"):
                for asset in offer[side]:
                    item = {"kind": asset["kind"], "label": safe_name(asset["label"], "Unknown asset"),
                            "senderRosterId": positive_int(asset["senderRosterId"]),
                            "recipientRosterId": positive_int(asset["recipientRosterId"])}
                    if asset["kind"] == "player":
                        if not isinstance(asset["playerId"], str) or not asset["playerId"].isdigit():
                            raise ValueError
                        item["playerId"] = asset["playerId"]
                    elif asset["kind"] == "draft_pick":
                        item.update(originalRosterId=positive_int(asset["originalRosterId"]),
                                    season=positive_int(asset["season"]), round=positive_int(asset["round"]))
                    else:
                        raise ValueError
                    selected[side].append(item)
            result["offers"].append(selected)
        return result
    except (KeyError, TypeError, ValueError):
        raise ReaderError("Snapshot data are invalid; the latest snapshot was not updated.") from None


def _terms(offer):
    return {"direction": offer["direction"], "participantRosterIds": sorted(offer["participantRosterIds"]),
            "consenterRosterIds": sorted(offer["consenterRosterIds"]), "unresolvedFaab": offer["unresolvedFaab"],
            **{side: sorted([{key: value for key, value in asset.items() if key != "label"}
                            for asset in offer[side]], key=lambda asset: json.dumps(asset, sort_keys=True))
               for side in ("sends", "receives")}}


def proposal_diff(current, previous):
    before = {o["transactionId"]: _terms(o) for o in previous["offers"]} if previous else {}
    after = {o["transactionId"]: _terms(o) for o in current["offers"]}
    absent = sorted(before.keys() - after.keys())
    truncated = current.get("possiblyTruncated", False)
    return {"baseline": previous is None, "new": sorted(after.keys() - before.keys()),
            "changed": sorted(key for key in after.keys() & before.keys() if after[key] != before[key]),
            "noLongerProposed": [] if truncated else absent,
            "absenceUndetermined": absent if truncated else [],
            "previousRetrievedAt": previous["retrievedAt"] if previous else None}


def _private_directory(directory):
    missing, cursor = [], directory
    while not cursor.exists():
        if cursor.is_symlink():
            raise ReaderError("Refusing symlinked snapshot storage.")
        missing.append(cursor)
        cursor = cursor.parent
    if cursor.is_symlink() or not cursor.is_dir():
        raise ReaderError("Refusing non-directory or symlinked snapshot storage.")
    for path in reversed(missing):
        path.mkdir(mode=0o700)
    for path in ([directory.parent] if directory.parent.name == ".local" else []) + [directory]:
        if path.is_symlink() or not path.is_dir():
            raise ReaderError("Refusing symlinked snapshot storage.")
        path.chmod(0o700)


def _latest(path):
    if path.is_symlink():
        raise ReaderError("Refusing a symlinked latest snapshot.")
    if not path.exists():
        return None
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(descriptor, "r") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ReaderError("The latest snapshot is not a regular file.")
        os.fchmod(handle.fileno(), 0o600)
        body = handle.read(4 * 1024 * 1024 + 1)
    if len(body) > 4 * 1024 * 1024:
        raise ReaderError("The prior snapshot is oversized; it was not overwritten.")
    try:
        # Prior v1 writers allowed all Python digit strings. Keep those IDs for the diff only.
        return sanitize_report(json.loads(body), allow_legacy_ids=True)
    except (ValueError, UnicodeError, ReaderError):
        raise ReaderError("The prior snapshot is unreadable; it was not overwritten.") from None


def _atomic_json(path, report):
    descriptor, temporary = tempfile.mkstemp(prefix=".pending-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w") as handle:
            json.dump(report, handle, indent=2, ensure_ascii=False, allow_nan=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        if path.is_symlink():
            raise ReaderError("Refusing a symlinked snapshot destination.")
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def publish_snapshot(report, directory):
    """Return this writer's selected report, even if another writer subsequently replaces latest."""
    selected = sanitize_report(report)
    directory = Path(directory).absolute()
    try:
        _private_directory(directory)
        # mkstemp collapses ".." before opening the path. Resolve the parent
        # after the storage link checks so the temporary file stays beside latest.
        directory = directory.parent.resolve(strict=True) / directory.name
        descriptor = os.open(directory / ".lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, "a+") as lock:
            if not stat.S_ISREG(os.fstat(lock.fileno()).st_mode):
                raise ReaderError("Snapshot lock is not a regular file.")
            os.fchmod(lock.fileno(), 0o600)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            previous = _latest(directory / "latest.json")
            if previous and previous["myRosterId"] != selected["myRosterId"]:
                raise ReaderError("The stored roster identity differs; the prior snapshot was not overwritten.")
            selected["changes"] = proposal_diff(selected, previous)
            stamp = selected["retrievedAt"].replace(":", "")
            history = directory / f"snapshot-{stamp}-{uuid.uuid4().hex}.json"
            _atomic_json(history, selected)
            _atomic_json(directory / "latest.json", selected)
            return selected
    except (OSError, ValueError, UnicodeError):
        raise ReaderError("Could not save the private snapshot; the previous latest snapshot was preserved.") from None


def save_snapshot(report, directory):
    """Preserve the changes-only return value for existing callers."""
    return publish_snapshot(report, directory)["changes"]
