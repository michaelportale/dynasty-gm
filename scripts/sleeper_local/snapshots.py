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

MAX_SNAPSHOT_CHARS = 4 * 1024 * 1024


def _instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _timestamp(value):
    try:
        if not isinstance(value, str) or len(value) > 50:
            raise ValueError
        if _instant(value).tzinfo is None:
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


def _prepare_directories(directory):
    missing, cursor = [], directory
    while not cursor.exists():
        if cursor.is_symlink():
            raise ReaderError("Refusing symlinked snapshot storage.")
        missing.append(cursor)
        cursor = cursor.parent
    if cursor.is_symlink() or not cursor.is_dir():
        raise ReaderError("Refusing non-directory or symlinked snapshot storage.")
    managed = (directory.parent, directory) if directory.parent.name == ".local" else (directory,)
    for path in managed:
        if path in missing:
            continue
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
            raise ReaderError("Refusing foreign or symlinked snapshot storage.")
    for path in reversed(missing):
        path.mkdir(mode=0o700)
    return managed


def _owned_file(descriptor, *, lock=False):
    info = os.fstat(descriptor)
    return (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
            and info.st_nlink == 1 and (not lock or info.st_size == 0))


def _latest(path, current):
    if path.is_symlink():
        raise ReaderError("Refusing a symlinked latest snapshot.")
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        # A first refresh must not take over an unrelated sibling directory.
        for entry in path.parent.iterdir():
            if (entry.name != ".lock" and not entry.name.startswith(".pending-")
                    and not entry.match("snapshot-*.json")):
                raise ReaderError("Refusing an unrelated snapshot directory.")
        return None
    with os.fdopen(descriptor, "r", encoding="utf-8") as handle:
        if not _owned_file(handle.fileno()):
            raise ReaderError("Refusing an unsafe latest snapshot.")
        body = handle.read(MAX_SNAPSHOT_CHARS + 1)
    if len(body) > MAX_SNAPSHOT_CHARS:
        raise ReaderError("The prior snapshot is oversized; it was not overwritten.")
    try:
        # Prior v1 writers allowed all Python digit strings. Keep those IDs for the diff only.
        prior = sanitize_report(json.loads(body), allow_legacy_ids=True)
    except (ValueError, UnicodeError, ReaderError):
        raise ReaderError("The prior snapshot is unreadable; it was not overwritten.") from None
    if prior["myRosterId"] != current["myRosterId"]:
        raise ReaderError("The stored roster identity differs; the prior snapshot was not overwritten.")
    # Public decoding can finish out of order after the pending reads.
    if _instant(current["retrievedAt"]) < _instant(prior["retrievedAt"]):
        raise ReaderError("A newer offer snapshot was already saved. Run offers again.")
    return prior


def _atomic_json(path, payload):
    descriptor, temporary = tempfile.mkstemp(prefix=".pending-", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(payload)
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
        managed = _prepare_directories(directory)
        # mkstemp collapses ".." before opening the path. Resolve the parent
        # after the storage link checks so the temporary file stays beside latest.
        directory = directory.parent.resolve(strict=True) / directory.name
        lock_path, latest = directory / ".lock", directory / "latest.json"
        # Avoid leaving a lock in a foreign inbox. Recheck under the lock
        # because another writer may have published since this first look.
        if not lock_path.exists():
            _latest(latest, selected)
        descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(descriptor, "a+") as lock:
            if not _owned_file(lock.fileno(), lock=True):
                raise ReaderError("Refusing an unsafe snapshot lock.")
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            previous = _latest(latest, selected)
            selected["changes"] = proposal_diff(selected, previous)
            # Both files must be readable as the next refresh's baseline.
            payload = json.dumps(selected, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
            if len(payload) > MAX_SNAPSHOT_CHARS:
                raise ReaderError("The new snapshot is oversized. No snapshot was published.")
            for path in managed:
                path.chmod(0o700)
            os.fchmod(lock.fileno(), 0o600)
            stamp = selected["retrievedAt"].replace(":", "")
            history = directory / f"snapshot-{stamp}-{uuid.uuid4().hex}.json"
            _atomic_json(history, payload)
            _atomic_json(latest, payload)
            return selected
    except (OSError, ValueError, UnicodeError):
        raise ReaderError("Could not save the private snapshot; the previous latest snapshot was preserved.") from None


def save_snapshot(report, directory):
    """Preserve the changes-only return value for existing callers."""
    return publish_snapshot(report, directory)["changes"]
