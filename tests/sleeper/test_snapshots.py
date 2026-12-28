import copy
import fcntl
import importlib
import json
import multiprocessing
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from fixtures import AS_OF, CMC, PICKS, PLAYERS, BRAVO_OFFER, ROSTERS, USERS, ALPHA_OFFER
from sleeper_local.offers import normalize_offers


def publish_with_pause(report, directory, ready, resume):
    """Hold the real writer lock between history and latest replacement."""
    from sleeper_local import snapshots
    write = snapshots._atomic_json

    def pause_before_latest(inbox, name, payload, **kwargs):
        if name == "latest.json":
            ready.set()
            if not resume.wait(10):
                raise TimeoutError("Timed out waiting for competing writer")
        write(inbox, name, payload, **kwargs)

    with patch.object(snapshots, "_atomic_json", side_effect=pause_before_latest):
        snapshots.save_snapshot(report, directory)


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        try:
            self.module = importlib.import_module("sleeper_local.snapshots")
        except ModuleNotFoundError:
            self.fail("Private snapshots and diffs have not been implemented")
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name) / ".local" / "sleeper"
        self.report = normalize_offers([ALPHA_OFFER, CMC, BRAVO_OFFER], PLAYERS, ROSTERS, USERS, PICKS, 3, AS_OF)

    def test_private_permissions_and_unique_history(self):
        first = self.module.save_snapshot(self.report, self.directory)
        self.assertTrue(first["baseline"])
        self.assertEqual(len(first["new"]), 3)
        second = self.module.save_snapshot(self.report, self.directory)
        self.assertEqual(second["new"], [])
        self.assertEqual(second["changed"], [])
        history = list(self.directory.glob("snapshot-*.json"))
        self.assertEqual(len(history), 2)
        for directory in [self.directory, self.directory.parent]:
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700)
        for file in history + [self.directory / "latest.json", self.directory / ".lock"]:
            self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)

    def test_snapshot_limit_counts_complete_json_in_characters_including_final_newline(self):
        self.report["offers"][0]["partner"] = "Café"
        self.module.publish_snapshot(self.report, self.directory)
        payload = (self.directory / "latest.json").read_text(encoding="utf-8")
        self.assertIn('"changes"', payload)
        self.assertTrue(payload.endswith("\n"))
        self.assertGreater(len(payload.encode("utf-8")), len(payload))

        other = Path(self.temporary.name) / "other" / "sleeper"
        with patch.object(self.module, "MAX_SNAPSHOT_CHARS", len(payload) - 1):
            with self.assertRaisesRegex(self.module.ReaderError, "oversized"):
                self.module.publish_snapshot(self.report, other)
            self.assertFalse(list(other.glob("*.json")))
            self.assertFalse(list(other.glob(".pending-*")))
            with self.assertRaisesRegex(self.module.ReaderError, "prior snapshot is oversized"):
                self.module.publish_snapshot(dict(self.report, offers=[]), self.directory)

        with patch.object(self.module, "MAX_SNAPSHOT_CHARS", len(payload)):
            self.module.publish_snapshot(self.report, other)
            self.assertEqual((other / "latest.json").read_text(encoding="utf-8"), payload)
            removed = self.module.save_snapshot(dict(self.report, offers=[]), other)
            self.assertEqual(len(removed["noLongerProposed"]), 3)

    def test_diff_ignores_fetch_time_but_detects_trade_terms(self):
        self.module.save_snapshot(self.report, self.directory)
        changed = copy.deepcopy(self.report)
        changed["retrievedAt"] = "2026-09-16T22:00:00Z"
        for offer in changed["offers"]:
            offer["retrievedAt"] = changed["retrievedAt"]
        self.assertEqual(self.module.save_snapshot(changed, self.directory)["changed"], [])
        changed["offers"][1]["sends"][-1]["round"] = 2
        diff = self.module.save_snapshot(changed, self.directory)
        self.assertEqual(diff["changed"], ["9000000000000000002"])

    def test_removed_offer_has_no_claim_about_acceptance(self):
        self.module.save_snapshot(self.report, self.directory)
        changed = copy.deepcopy(self.report)
        changed["offers"] = [changed["offers"][0]]
        diff = self.module.save_snapshot(changed, self.directory)
        self.assertEqual(set(diff["noLongerProposed"]), {"9000000000000000002", "9000000000000000003"})
        self.assertNotIn("accepted", diff)
        self.assertNotIn("rejected", diff)

    def test_unknown_credential_fields_are_not_saved(self):
        self.report["authorization"] = "synthetic-secret"
        self.report["offers"][0]["rawRequest"] = {"authorization": "synthetic-secret"}
        self.report["offers"][0]["sends"][0]["token"] = "synthetic-secret"
        self.module.save_snapshot(self.report, self.directory)
        for file in self.directory.glob("*.json"):
            self.assertNotIn("synthetic-secret", file.read_text())

    def test_writer_rejects_incompatible_new_ids_even_after_normalization(self):
        for identifier in ["١٢", "1" * 25]:
            with self.subTest(identifier=identifier):
                self.report["offers"][0]["transactionId"] = identifier
                with self.assertRaises(self.module.ReaderError):
                    self.module.save_snapshot(self.report, self.directory)
                self.assertFalse((self.directory / "latest.json").exists())

    def test_bad_report_preserves_latest(self):
        self.module.save_snapshot(self.report, self.directory)
        prior = (self.directory / "latest.json").read_bytes()
        changed = copy.deepcopy(self.report)
        changed["offers"][0]["sends"][0]["kind"] = "unknown"
        with self.assertRaises(self.module.ReaderError):
            self.module.save_snapshot(changed, self.directory)
        self.assertEqual((self.directory / "latest.json").read_bytes(), prior)

    def fail_latest_replace(self):
        real_replace = self.module.os.replace
        def fail_latest(source, destination, **kwargs):
            if Path(destination).name == "latest.json":
                raise OSError("synthetic-secret")
            return real_replace(source, destination, **kwargs)
        return patch.object(self.module.os, "replace", side_effect=fail_latest)

    def test_atomic_replacement_failure_preserves_prior_latest(self):
        self.module.save_snapshot(self.report, self.directory)
        prior = (self.directory / "latest.json").read_bytes()
        with self.fail_latest_replace():
            with self.assertRaises(self.module.ReaderError) as error:
                self.module.save_snapshot(self.report, self.directory)
        self.assertNotIn("synthetic-secret", str(error.exception))
        self.assertEqual((self.directory / "latest.json").read_bytes(), prior)
        self.assertEqual(list(self.directory.glob(".pending-*")), [])
        self.assertEqual(len(list(self.directory.glob("snapshot-*.json"))), 2)

    def test_failed_history_flush_or_replace_leaves_no_pending_files(self):
        self.module.save_snapshot(self.report, self.directory)
        prior = (self.directory / "latest.json").read_bytes()
        for operation in ("fsync", "replace"):
            with self.subTest(operation=operation), patch.object(self.module.os, operation, side_effect=OSError):
                with self.assertRaises(self.module.ReaderError):
                    self.module.save_snapshot(self.report, self.directory)
            self.assertEqual((self.directory / "latest.json").read_bytes(), prior)
            self.assertEqual(list(self.directory.glob(".pending-*")), [])
            self.assertEqual(len(list(self.directory.glob("snapshot-*.json"))), 1)

    def test_competing_writer_cannot_interleave_publication_and_can_retry(self):
        self.module.save_snapshot(self.report, self.directory)
        latest = self.directory / "latest.json"
        prior = latest.read_bytes()
        ctx = multiprocessing.get_context("spawn")
        ready, resume = ctx.Event(), ctx.Event()
        changed = dict(self.report, offers=[])
        writer = ctx.Process(target=publish_with_pause, args=(changed, self.directory, ready, resume))
        writer.start()
        try:
            self.assertTrue(ready.wait(10))
            with self.assertRaises(self.module.ReaderError):
                self.module.save_snapshot(self.report, self.directory)
            self.assertEqual(latest.read_bytes(), prior)
            self.assertEqual(len(list(self.directory.glob("snapshot-*.json"))), 2)
        finally:
            resume.set()
            writer.join(10)
            if writer.is_alive():
                writer.terminate()
                writer.join()
        self.assertEqual(writer.exitcode, 0)
        self.assertEqual(json.loads(latest.read_text())["offers"], [])
        retried = self.module.save_snapshot(self.report, self.directory)
        self.assertEqual(len(retried["new"]), 3)
        self.assertEqual(len(list(self.directory.glob("snapshot-*.json"))), 3)
        self.assertEqual(list(self.directory.glob(".pending-*")), [])

    def test_profile_swap_under_lock_never_modifies_the_other_account(self):
        for phase in ("after validation", "during history flush", "after history", "during latest flush"):
            with self.subTest(phase=phase):
                root = Path(self.temporary.name) / phase
                profile, other, moved = root / ".local", root / "other", root / "moved"
                inbox = profile / "sleeper"
                self.module.publish_snapshot(self.report, inbox)
                original = (inbox / "latest.json").read_bytes()
                foreign = other / "sleeper"
                foreign.mkdir(parents=True)
                (foreign / "latest.json").write_text(json.dumps(dict(self.report, userId="9")))
                (foreign / ".lock").touch()
                for folder in (other, foreign):
                    folder.chmod(0o750)

                def state(folder):
                    return {p.relative_to(folder): (p.stat().st_mode, p.read_bytes() if p.is_file() else None)
                            for p in [folder, *folder.rglob("*")]}

                def switch_profile():
                    profile.rename(moved)
                    other.rename(profile)

                diff, replace = self.module.proposal_diff, self.module.os.replace
                fsync = self.module.os.fsync
                flushed = 0

                def after_validation(*args):
                    changes = diff(*args)
                    if phase == "after validation":
                        switch_profile()
                    return changes

                def after_history(source, destination, **kwargs):
                    replace(source, destination, **kwargs)
                    if phase == "after history" and Path(destination).name.startswith("snapshot-"):
                        switch_profile()

                def during_flush(descriptor):
                    nonlocal flushed
                    fsync(descriptor)
                    flushed += 1
                    if ((phase == "during history flush" and flushed == 1)
                            or (phase == "during latest flush" and flushed == 2)):
                        switch_profile()

                before = state(other)
                with (open(foreign / ".lock", "r+") as lock,
                      patch.object(self.module, "proposal_diff", after_validation),
                      patch.object(self.module.os, "fsync", during_flush),
                      patch.object(self.module.os, "replace", after_history)):
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    with self.assertRaises(self.module.ReaderError):
                        self.module.publish_snapshot(dict(self.report, offers=[]), inbox)
                self.assertEqual(state(profile), before)
                self.assertEqual((moved / "sleeper/latest.json").read_bytes(), original)
                self.assertFalse(list((moved / "sleeper").glob(".pending-*")))
                expected = 2 if phase in ("after history", "during latest flush") else 1
                self.assertEqual(len(list((moved / "sleeper").glob("snapshot-*.json"))), expected)

    def test_inbox_swap_during_failed_replace_cleans_only_the_original_temp_file(self):
        self.module.publish_snapshot(self.report, self.directory)
        original = (self.directory / "latest.json").read_bytes()
        moved = self.directory.with_name("moved")
        replacement = self.directory.with_name("other")
        replacement.mkdir()

        def fail_after_swap(source, destination, **kwargs):
            self.directory.rename(moved)
            replacement.rename(self.directory)
            (self.directory / Path(source).name).write_text("unrelated")
            raise OSError("synthetic failure")

        with patch.object(self.module.os, "replace", fail_after_swap):
            with self.assertRaises(self.module.ReaderError):
                self.module.publish_snapshot(self.report, self.directory)
        self.assertFalse(list(moved.glob(".pending-*")))
        self.assertEqual((moved / "latest.json").read_bytes(), original)
        self.assertEqual([p.read_text() for p in self.directory.iterdir()], ["unrelated"])

    def test_missing_storage_below_a_symlink_is_not_created(self):
        target = Path(self.temporary.name) / "other"
        target.mkdir()
        self.directory.parent.symlink_to(target, target_is_directory=True)
        with self.assertRaises(self.module.ReaderError):
            self.module.publish_snapshot(self.report, self.directory.parent / "missing" / "sleeper")
        self.assertEqual(list(target.iterdir()), [])

    def test_foreign_latest_replacing_validated_file_cannot_be_overwritten(self):
        self.module.publish_snapshot(self.report, self.directory)
        latest = self.directory / "latest.json"
        other = self.directory.parent / "other.json"
        foreign = json.dumps(dict(self.report, userId="9"))
        other.write_text(foreign)
        replace = self.module.os.replace

        def swap_after_history(source, destination, **kwargs):
            replace(source, destination, **kwargs)
            if Path(destination).name.startswith("snapshot-"):
                replace(other, latest)

        with patch.object(self.module.os, "replace", swap_after_history):
            with self.assertRaises(self.module.ReaderError):
                self.module.publish_snapshot(self.report, self.directory)
        self.assertEqual(latest.read_text(), foreign)
        self.assertFalse(list(self.directory.glob(".pending-*")))

    def test_replacing_lock_after_validation_stops_publication(self):
        self.module.publish_snapshot(self.report, self.directory)
        old = (self.directory / "latest.json").read_bytes()
        diff = self.module.proposal_diff

        def replace_lock(*args):
            lock = self.directory / ".lock"
            lock.rename(self.directory.parent / "old-lock")
            lock.touch()
            return diff(*args)

        with patch.object(self.module, "proposal_diff", replace_lock):
            with self.assertRaises(self.module.ReaderError):
                self.module.publish_snapshot(dict(self.report, offers=[]), self.directory)
        self.assertEqual((self.directory / "latest.json").read_bytes(), old)
        self.assertEqual(len(list(self.directory.glob("snapshot-*.json"))), 1)

    def test_symlinked_storage_refused(self):
        target = Path(self.temporary.name) / "elsewhere"
        target.mkdir()
        self.directory.parent.mkdir()
        self.directory.symlink_to(target, target_is_directory=True)
        with self.assertRaises(self.module.ReaderError):
            self.module.save_snapshot(self.report, self.directory)
        self.assertEqual(list(target.iterdir()), [])

    def test_symlinked_latest_refused_without_overwriting_target(self):
        self.directory.mkdir(parents=True)
        target = Path(self.temporary.name) / "other.json"
        target.write_text("leave me alone")
        (self.directory / "latest.json").symlink_to(target)
        with self.assertRaises(self.module.ReaderError):
            self.module.save_snapshot(self.report, self.directory)
        self.assertEqual(target.read_text(), "leave me alone")

    def test_corrupt_prior_latest_is_not_silently_overwritten(self):
        self.module.save_snapshot(self.report, self.directory)
        latest = self.directory / "latest.json"
        latest.write_text("corrupt synthetic-secret")
        with self.assertRaises(self.module.ReaderError) as error:
            self.module.save_snapshot(self.report, self.directory)
        self.assertNotIn("synthetic-secret", str(error.exception))
        self.assertEqual(latest.read_text(), "corrupt synthetic-secret")

    def test_truncated_snapshot_does_not_claim_omitted_proposals_disappeared(self):
        self.module.save_snapshot(self.report, self.directory)
        partial = copy.deepcopy(self.report)
        partial["possiblyTruncated"] = True
        partial["offers"] = [partial["offers"][0]]
        diff = self.module.save_snapshot(partial, self.directory)
        self.assertEqual(diff["noLongerProposed"], [])
        self.assertEqual(set(diff["absenceUndetermined"]), {"9000000000000000002", "9000000000000000003"})

    def test_rejected_prior_preserves_directory_file_and_lock_permissions(self):
        for name, prior in (
            ("user", json.dumps(dict(self.report, userId="9"))),
            ("roster", json.dumps(dict(self.report, myRosterId=9))),
            ("corrupt", "not JSON"),
        ):
            for has_lock in (False, True):
                with self.subTest(name=name, has_lock=has_lock):
                    directory = Path(self.temporary.name) / f"{name}-{has_lock}" / ".local" / "sleeper"
                    directory.mkdir(parents=True)
                    latest, lock = directory / "latest.json", directory / ".lock"
                    latest.write_text(prior)
                    latest.chmod(0o400)
                    directory.parent.chmod(0o755)
                    directory.chmod(0o750)
                    if has_lock:
                        lock.touch()
                        lock.chmod(0o640)

                    def modes():
                        return {p.name: stat.S_IMODE(p.stat().st_mode)
                                for p in [directory.parent, directory, *directory.iterdir()]}

                    before = modes()
                    with self.assertRaises(self.module.ReaderError):
                        self.module.publish_snapshot(self.report, directory)
                    self.assertEqual(latest.read_text(), prior)
                    self.assertEqual(modes(), before)

    def test_busy_lock_preserves_modes(self):
        self.directory.mkdir(parents=True)
        self.directory.chmod(0o750)
        lock = self.directory / ".lock"
        lock.touch()
        lock.chmod(0o640)
        with patch.object(self.module.fcntl, "flock", side_effect=BlockingIOError):
            with self.assertRaises(self.module.ReaderError):
                self.module.publish_snapshot(self.report, self.directory)
        self.assertEqual(stat.S_IMODE(lock.stat().st_mode), 0o640)
        self.assertEqual(stat.S_IMODE(self.directory.stat().st_mode), 0o750)

    def test_hardlinked_lock_cannot_change_permissions_on_an_unrelated_file(self):
        self.directory.mkdir(parents=True)
        other = Path(self.temporary.name) / "other"
        other.touch()
        other.chmod(0o640)
        (self.directory / ".lock").hardlink_to(other)
        with self.assertRaises(self.module.ReaderError):
            self.module.publish_snapshot(self.report, self.directory)
        self.assertEqual(stat.S_IMODE(other.stat().st_mode), 0o640)
        self.assertFalse((self.directory / "latest.json").exists())

    def test_first_refresh_cannot_take_over_unrelated_storage(self):
        for name in ("reader.py", ".lock"):
            with self.subTest(name=name):
                directory = Path(self.temporary.name) / name / "sleeper"
                directory.mkdir(parents=True)
                directory.chmod(0o750)
                other = directory / name
                other.write_text("unrelated")
                other.chmod(0o640)
                with self.assertRaises(self.module.ReaderError):
                    self.module.publish_snapshot(self.report, directory)
                self.assertEqual(list(directory.iterdir()), [other])
                self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o750)
                self.assertEqual(stat.S_IMODE(other.stat().st_mode), 0o640)
                self.assertEqual(other.read_text(), "unrelated")

    def test_foreign_private_parent_is_rejected_before_creating_an_inbox(self):
        self.directory.parent.mkdir()
        owner = self.directory.parent.stat().st_uid
        with patch.object(self.module.os, "geteuid", return_value=owner + 1):
            with self.assertRaises(self.module.ReaderError):
                self.module.publish_snapshot(self.report, self.directory)
        self.assertEqual(list(self.directory.parent.iterdir()), [])

    def test_interrupted_first_write_only_allows_the_original_account_to_retry(self):
        with self.fail_latest_replace(), self.assertRaises(self.module.ReaderError):
            self.module.publish_snapshot(self.report, self.directory)
        history, = self.directory.glob("snapshot-*.json")
        saved = history.read_bytes()
        with patch.object(self.module, "USER_ID", "9"):
            with self.assertRaises(self.module.ReaderError):
                self.module.publish_snapshot(dict(self.report, userId="9"), self.directory)
        self.assertFalse((self.directory / "latest.json").exists())
        self.assertEqual(list(self.directory.glob("snapshot-*.json")), [history])
        self.assertTrue(self.module.save_snapshot(self.report, self.directory)["baseline"])
        self.assertEqual(history.read_bytes(), saved)

    def test_first_refresh_rejects_unverified_history_without_changing_storage(self):
        for name, data in (
            ("backup", "unrelated"),
            ("league", json.dumps(dict(self.report, leagueId="9"))),
            ("user", json.dumps(dict(self.report, userId="9"))),
            ("roster", json.dumps(dict(self.report, myRosterId=9))),
            ("oversized", " " * (self.module.MAX_SNAPSHOT_CHARS + 1)),
            ("symlink", None),
            ("hardlink", None),
        ):
            with self.subTest(name=name):
                directory = Path(self.temporary.name) / name / "sleeper"
                directory.mkdir(parents=True)
                directory.chmod(0o750)
                compatible = directory / "snapshot-compatible.json"
                compatible.write_text(json.dumps(self.report))
                candidate = directory / f"snapshot-{name}.json"
                if name == "symlink":
                    candidate.symlink_to(compatible)
                elif name == "hardlink":
                    candidate.hardlink_to(compatible)
                else:
                    candidate.write_text(data)
                    candidate.chmod(0o400)
                before = {p.name: (p.lstat().st_mode, p.read_bytes()) for p in directory.iterdir()}
                with self.assertRaises(self.module.ReaderError):
                    self.module.publish_snapshot(self.report, directory)
                self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o750)
                self.assertEqual({p.name: (p.lstat().st_mode, p.read_bytes()) for p in directory.iterdir()}, before)

    def test_rejected_history_directory_releases_all_open_descriptors(self):
        (self.directory / "snapshot-cache.json").mkdir(parents=True)
        opened = []
        real_open = self.module.os.open

        def track(*args, **kwargs):
            descriptor = real_open(*args, **kwargs)
            opened.append(descriptor)
            return descriptor

        with patch.object(self.module.os, "open", track), self.assertRaises(self.module.ReaderError):
            self.module.publish_snapshot(self.report, self.directory)
        self.assertTrue(opened)
        for descriptor in opened:
            with self.assertRaises(OSError):
                self.module.os.fstat(descriptor)

    def test_incompatible_history_appearing_before_lock_is_detected(self):
        self.directory.mkdir(parents=True)
        history = self.directory / "snapshot-interrupted.json"
        flock = fcntl.flock

        def competing_writer(handle, flags):
            history.write_text(json.dumps(dict(self.report, userId="9")))
            flock(handle, flags)

        with patch.object(fcntl, "flock", competing_writer), self.assertRaises(self.module.ReaderError):
            self.module.publish_snapshot(self.report, self.directory)
        self.assertFalse((self.directory / "latest.json").exists())
        self.assertEqual(list(self.directory.glob("snapshot-*.json")), [history])

    def test_pending_names_cannot_disguise_foreign_or_unrelated_storage(self):
        for case in ("directory", "empty", "foreign", "unreadable"):
            with self.subTest(case=case):
                directory = Path(self.temporary.name) / case / "sleeper"
                directory.mkdir(parents=True)
                pending = directory / ".pending-example"
                if case == "directory":
                    pending.mkdir()
                elif case == "empty":
                    pending.touch()
                else:
                    pending.write_text("unrelated" if case == "unreadable" else json.dumps(dict(self.report, userId="9")))
                with self.assertRaises(self.module.ReaderError):
                    self.module.publish_snapshot(self.report, directory)
                self.assertEqual(list(directory.iterdir()), [pending])

    def test_interrupted_first_publication_can_be_retried(self):
        self.directory.mkdir(parents=True)
        history = self.directory / "snapshot-previous.json"
        history.write_text(json.dumps(self.report))
        pending = self.directory / ".pending-example"
        pending.touch()
        self.assertTrue(self.module.save_snapshot(self.report, self.directory)["baseline"])
        self.assertEqual(json.loads(history.read_text()), self.report)
        self.assertTrue(pending.exists())
        self.assertEqual(len(list(self.directory.glob("snapshot-*.json"))), 2)

    def test_successful_refresh_still_secures_compatible_storage(self):
        self.directory.mkdir(parents=True)
        latest = self.directory / "latest.json"
        latest.write_text(json.dumps(self.report))
        for path in (self.directory.parent, self.directory):
            path.chmod(0o755)
        self.module.publish_snapshot(self.report, self.directory)
        for path in (self.directory.parent, self.directory):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o700)
        for path in self.directory.iterdir():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_busy_snapshot_writer_fails_promptly_without_waiting(self):
        self.module.save_snapshot(self.report, self.directory)
        # Mock only the OS lock boundary, otherwise run real validation/storage.
        calls = []
        def busy(descriptor, flags):
            calls.append(flags)
            raise BlockingIOError("writer is busy")
        with patch.object(self.module.fcntl, "flock", side_effect=busy):
            with self.assertRaises(self.module.ReaderError):
                self.module.save_snapshot(self.report, self.directory)
        self.assertTrue(calls[0] & fcntl.LOCK_NB)


if __name__ == "__main__":
    unittest.main()
