"""Private selected-field snapshots with atomic latest replacement."""

from contextlib import contextmanager, suppress
from datetime import datetime
import fcntl
from functools import partial
import json
import os
from pathlib import Path
import stat
import uuid

from .config import open_directory, open_text_at
from .offers import LEAGUE_ID, USER_ID, ReaderError, positive_int, safe_name, valid_player_id, valid_transaction_id

MAX_SNAPSHOT_CHARS = 4 * 1024 * 1024
NEW_SEASON = ("If the league moved to a new season, move the whole sleeper folder beside the config "
              "somewhere else, then run offers again.")


class _OtherScope(ReaderError):
    """A readable snapshot that belongs to another league or account."""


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
                        if not valid_player_id(asset["playerId"]):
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


def _stat_at(directory_fd, name):
    try:
        return os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


@contextmanager
def _open_inbox(directory, expected_parent):
    # Standalone callers may supply a new directory. The CLI's config
    # directory must already exist and must be the one that supplied the ID.
    if expected_parent is None:
        missing, cursor = [], directory.parent
        while not cursor.exists():
            if cursor.is_symlink():
                raise ReaderError("Refusing symlinked snapshot storage.")
            missing.append(cursor)
            cursor = cursor.parent
        if cursor.is_symlink():
            raise ReaderError("Refusing symlinked snapshot storage.")
        for path in reversed(missing):
            path.mkdir(mode=0o700)
    with open_directory(directory.parent) as parent:
        info = os.fstat(parent)
        if expected_parent is not None and not os.path.samestat(expected_parent, info):
            raise ReaderError("The league config directory changed during retrieval. Run offers again.")
        if directory.parent.name == ".local" and info.st_uid != os.geteuid():
            raise ReaderError("Refusing foreign snapshot storage.")
        if _stat_at(parent, directory.name) is None:
            os.mkdir(directory.name, 0o700, dir_fd=parent)
        with open_directory(directory.name, dir_fd=parent) as inbox:
            if os.fstat(inbox).st_uid != os.geteuid():
                raise ReaderError("Refusing foreign snapshot storage.")
            yield parent, inbox


def _check_location(directory, parent, inbox, lock):
    # All writes use descriptors. Check the displayed path too, so the CLI
    # does not announce success at a location that has changed hands.
    try:
        if (os.path.samestat(directory.parent.lstat(), os.fstat(parent))
                and os.path.samestat(directory.lstat(), os.fstat(inbox))
                and os.path.samestat(os.stat(".lock", dir_fd=inbox, follow_symlinks=False), os.fstat(lock))):
            return
    except OSError:
        pass
    raise ReaderError("The snapshot directory changed during publication. Check the profile and retry.")


def _owned_file(descriptor, *, lock=False):
    info = os.fstat(descriptor)
    return (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
            and info.st_nlink == 1 and (not lock or info.st_size == 0))


def _read_snapshot(inbox, name, current):
    with open_text_at(inbox, name, extra_flags=os.O_NOFOLLOW | os.O_NONBLOCK) as handle:
        if not _owned_file(handle.fileno()):
            raise ReaderError("Refusing an unsafe snapshot file.")
        body = handle.read(MAX_SNAPSHOT_CHARS + 1)
    if not body and name.startswith(".pending-"):
        return None
    if len(body) > MAX_SNAPSHOT_CHARS:
        raise ReaderError("The prior snapshot is oversized; it was not overwritten.")
    try:
        # Prior v1 writers allowed all Python digit strings. Keep those IDs for the diff only.
        saved = json.loads(body)
        if isinstance(saved, dict) and saved.get("schemaVersion") == 1:
            owner = saved.get("leagueId"), saved.get("userId")
            if all(isinstance(value, str) for value in owner) and owner != (LEAGUE_ID, USER_ID):
                raise _OtherScope("The saved offers belong to a different league or account; "
                                  f"they were not overwritten. {NEW_SEASON}")
        prior = sanitize_report(saved, allow_legacy_ids=True)
    except _OtherScope:
        raise
    except (ValueError, UnicodeError, ReaderError):
        raise ReaderError("The prior snapshot is unreadable; it was not overwritten.") from None
    if prior["myRosterId"] != current["myRosterId"]:
        raise ReaderError("The stored roster identity differs; the prior snapshot was not overwritten.")
    return prior


def _validate_history(inbox, current):
    # An interrupted first publication may have history but no latest.
    # Check every remaining report for scope without using any as a baseline.
    names = [name for name in os.listdir(inbox) if name != ".lock"]
    verified = False
    for name in names:
        if not name.startswith(".pending-") and not Path(name).match("snapshot-*.json"):
            raise ReaderError("Refusing an unrelated snapshot directory.")
        try:
            if _read_snapshot(inbox, name, current) is not None:
                verified = True
        except _OtherScope:
            raise
        except (OSError, UnicodeError, ReaderError):
            raise ReaderError(
                "Snapshot history is unreadable or belongs to another league, account or roster."
            ) from None
    if names and not verified:
        raise ReaderError("Cannot verify snapshot storage from empty temporary files.")


def _latest(inbox, current):
    try:
        prior = _read_snapshot(inbox, "latest.json", current)
    except FileNotFoundError:
        _validate_history(inbox, current)
        return None
    # Public decoding can finish out of order after the pending reads.
    if _instant(current["retrievedAt"]) < _instant(prior["retrievedAt"]):
        raise ReaderError("A newer offer snapshot was already saved. Run offers again.")
    return prior


@contextmanager
def _writer_lock(inbox, selected):
    # Avoid leaving a lock in a foreign inbox. Recheck under the lock
    # because another writer may have published since this first look.
    if _stat_at(inbox, ".lock") is None:
        _latest(inbox, selected)
    lock = os.open(".lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=inbox)
    try:
        if not _owned_file(lock, lock=True):
            raise ReaderError("Refusing an unsafe snapshot lock.")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield lock
    finally:
        os.close(lock)


def _file_version(inbox, name):
    info = _stat_at(inbox, name)
    if info is None:
        return None
    return info.st_dev, info.st_ino, info.st_ctime_ns


def _atomic_json(inbox, name, payload, *, verify, expected=None):
    # Keep creation, replacement and failure cleanup in the locked directory
    # even if it is renamed while a write is in flight.
    temporary = f".pending-{uuid.uuid4().hex}"
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=inbox)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        verify()
        if _file_version(inbox, name) != expected:
            raise ReaderError("The snapshot destination changed during publication. Check the profile and retry.")
        os.replace(temporary, name, src_dir_fd=inbox, dst_dir_fd=inbox)
    except BaseException:
        with suppress(FileNotFoundError):
            os.unlink(temporary, dir_fd=inbox)
        raise


def publish_snapshot(report, directory, *, expected_parent=None, notices: list[str] | None = None):
    """Return this writer's report and keep post-save notices out of the snapshot."""
    selected = sanitize_report(report)
    directory = Path(directory).absolute()
    committed = False
    notice = None
    try:
        with (_open_inbox(directory, expected_parent) as (parent, inbox),
              _writer_lock(inbox, selected) as lock):
            version = _file_version(inbox, "latest.json")
            previous = _latest(inbox, selected)
            selected["changes"] = proposal_diff(selected, previous)
            # Both files must be readable as the next refresh's baseline.
            payload = json.dumps(selected, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
            if len(payload) > MAX_SNAPSHOT_CHARS:
                raise ReaderError("The new snapshot is oversized. No snapshot was published.")
            verify = partial(_check_location, directory, parent, inbox, lock)
            verify()
            if directory.parent.name == ".local":
                os.fchmod(parent, 0o700)
            os.fchmod(inbox, 0o700)
            os.fchmod(lock, 0o600)
            stamp = selected["retrievedAt"].replace(":", "")
            _atomic_json(inbox, f"snapshot-{stamp}-{uuid.uuid4().hex}.json", payload, verify=verify)
            _atomic_json(inbox, "latest.json", payload, verify=verify, expected=version)
            # The baseline has advanced. Retrying would hide this report's changes.
            committed = True
            verify()
    except ReaderError:
        if not committed:
            raise
        notice = "Snapshot saved in the original inbox. Check the selected profile before using latest.json."
    except (OSError, ValueError):
        if not committed:
            raise ReaderError(
                "Could not save the private snapshot. The previous latest snapshot was preserved."
            ) from None
        notice = "Snapshot saved, but the reader could not finish closing the inbox."

    if notice and notices is not None:
        notices.append(notice)
    return selected


def save_snapshot(report, directory):
    """Preserve the changes-only return value for existing callers."""
    return publish_snapshot(report, directory)["changes"]
