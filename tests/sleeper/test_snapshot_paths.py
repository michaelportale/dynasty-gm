"""Exercise config-at-import and the CLI with both possible destinations isolated."""
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]

# Use fresh interpreter state for each account. Stub only credential and HTTP I/O.
READ_EMPTY = """
import sys
from pathlib import Path
sys.path.insert(0, 'scripts')
from unittest.mock import patch
import sleeper_reader as reader

def switch_profile(phase):
    if len(sys.argv) > 1 and sys.argv[2] == phase:
        current = Path("current")
        if not current.is_symlink():
            current.rename("previous")
        Path(sys.argv[1]).replace(current)

def players():
    switch_profile("retrieval")
    return {}

publish = reader.publish_snapshot
def publish_after_switch(*args, **kwargs):
    switch_profile("publication")
    return publish(*args, **kwargs)

with (patch.object(reader.Keychain, 'read', return_value='synthetic'),
      patch.object(reader, 'publish_snapshot', publish_after_switch),
      patch.object(reader, 'SleeperClient') as client):
    api = client.return_value
    api.rosters.return_value = [{'roster_id': 6, 'owner_id': reader.USER_ID}]
    api.pending.return_value = []
    api.players.side_effect = players
    api.users.return_value = []
    api.picks.return_value = []
    raise SystemExit(reader.main(['offers']))
"""


class SnapshotPathTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        # Even a regression to the old hard-coded destination stays inside this sandbox.
        scripts = self.root / "scripts"
        (scripts / "sleeper_local").mkdir(parents=True)
        for source in (ROOT / "scripts/sleeper_local").glob("*.py"):
            shutil.copyfile(source, scripts / "sleeper_local" / source.name)
        shutil.copyfile(ROOT / "scripts/sleeper_reader.py", scripts / "sleeper_reader.py")

    def config(self, folder, user):
        path = self.root / folder / "league.json"
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps({"leagueId": "1", "userId": user, "account": "alias-" + user}))
        return path

    def read(self, override=None, *, switch_to=None, phase="retrieval"):
        env = {} if override is None else {"DYNASTY_GM_CONFIG": str(override)}
        command = [sys.executable, "-B", "-c", READ_EMPTY]
        if switch_to is not None:
            command.extend([str(switch_to), phase])
        return subprocess.run(command, cwd=self.root, env=env,
                              check=False, capture_output=True, text=True, timeout=10)

    def test_git_ignores_relocated_inbox_files_but_not_source_or_fixtures(self):
        shutil.copyfile(ROOT / ".gitignore", self.root / ".gitignore")
        env = {"PATH": os.environ["PATH"], "HOME": str(self.root), "GIT_CONFIG_NOSYSTEM": "1"}
        subprocess.run(["git", "init", "--quiet"], cwd=self.root, env=env, check=True)
        for folder in (".", "profile"):
            with self.subTest(folder=folder):
                config = self.config(folder, "10").rename(self.root / folder / "league_private.json")
                result = self.read(config)
                self.assertEqual(result.returncode, 0, result.stderr)
                inbox = config.parent / "sleeper"
                (inbox / ".pending-example").touch()
                (inbox / "fixture.json").touch()
                (inbox / "reader.py").touch()
                visible = subprocess.run(
                    ["git", "ls-files", "--others", "--exclude-standard", "--", "league_private.json", "sleeper"],
                    cwd=config.parent, env=env, check=True, text=True, capture_output=True,
                )
                self.assertEqual(visible.stdout.splitlines(), ["sleeper/fixture.json", "sleeper/reader.py"])

    def test_default_and_empty_override_use_private_repo_directory(self):
        config = self.config(".local", "10")
        for override in (None, ""):
            result = self.read(override)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(str(config.parent / "sleeper/latest.json"), result.stdout)

    def test_relative_and_absolute_overrides_isolate_storage_without_moving_old_data(self):
        original = self.config(".local", "10")
        self.assertEqual(self.read().returncode, 0)
        old = original.parent / "sleeper/latest.json"
        before = old.read_bytes()
        for folder, user in [("one", "11"), ("two", "12")]:
            config = self.config(folder, user)
            directory = config.parent / "sleeper"
            self.assertFalse(directory.exists())
            for override in (config.relative_to(self.root), config):
                result = self.read(override)
                self.assertEqual(result.returncode, 0, result.stderr)
                latest = directory / "latest.json"
                self.assertEqual(json.loads(latest.read_text())["userId"], user)
                self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700)
                self.assertEqual(stat.S_IMODE(latest.stat().st_mode), 0o600)
            self.assertEqual(len(list(directory.glob("snapshot-*.json"))), 2)
        self.assertEqual(old.read_bytes(), before)
        self.assertEqual(len(list(old.parent.glob("snapshot-*.json"))), 1)

    def test_reusing_directory_for_another_account_preserves_prior_latest(self):
        config = self.config("shared", "10")
        self.assertEqual(self.read(config).returncode, 0)
        latest = config.parent / "sleeper/latest.json"
        self.assertTrue(latest.exists())
        before = latest.read_bytes()
        self.config("shared", "11")
        result = self.read(config)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertEqual(latest.read_bytes(), before)
        self.assertEqual(len(list(latest.parent.glob("snapshot-*.json"))), 1)

    def test_parent_after_a_link_uses_the_directory_that_supplied_the_config(self):
        intended = self.config("intended", "10")
        self.config(".", "11")
        child = intended.parent / "child"
        child.mkdir()
        (self.root / "link").symlink_to(child, target_is_directory=True)
        result = self.read("link/../league.json")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.root / "sleeper").exists())
        latest = intended.parent / "sleeper/latest.json"
        self.assertEqual(json.loads(latest.read_text())["userId"], "10")

    def test_link_to_a_config_file_keeps_the_inbox_beside_the_link(self):
        config = self.config("config", "10")
        link = self.root / "league.json"
        link.symlink_to(config)
        result = self.read(link)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((link.parent / "sleeper/latest.json").is_file())
        self.assertFalse((config.parent / "sleeper").exists())

    def test_profile_link_switch_during_retrieval_cannot_redirect_publication(self):
        for name, user in (("first", "10"), ("second", "11")):
            (self.root / name).mkdir()
            self.config(f"{name}/profile", user)
        current = self.root / "current"
        current.symlink_to(self.root / "first", target_is_directory=True)
        switch = self.root / "switch"
        switch.symlink_to(self.root / "second", target_is_directory=True)
        result = self.read("current/profile/league.json", switch_to=switch)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(current.resolve(), self.root / "second")
        self.assertFalse((self.root / "second/profile/sleeper").exists())
        latest = self.root / "first/profile/sleeper/latest.json"
        self.assertEqual(json.loads(latest.read_text())["userId"], "10")
        self.assertIn(str(latest), result.stdout)

    def test_physical_parent_replaced_during_retrieval_aborts_without_writes(self):
        for name, user in (("current", "10"), ("second", "11")):
            (self.root / name).mkdir()
            self.config(f"{name}/profile", user)
        switch = self.root / "switch"
        switch.symlink_to(self.root / "second", target_is_directory=True)
        result = self.read("current/profile/league.json", switch_to=switch)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertIn("directory changed", result.stderr)
        self.assertFalse((self.root / "second/profile/sleeper").exists())
        self.assertFalse((self.root / "previous/profile/sleeper").exists())

    def test_default_symlinked_storage_parent_is_still_refused(self):
        target = self.config("profile", "10").parent
        (self.root / ".local").symlink_to(target, target_is_directory=True)
        result = self.read()
        self.assertEqual(result.returncode, 1)
        self.assertIn("symlinked", result.stderr)
        self.assertFalse((target / "sleeper").exists())

    def test_profile_replaced_at_publication_cannot_receive_the_first_accounts_inbox(self):
        config = self.config("current", "10")
        replacement = self.config("replacement", "11").parent
        result = self.read(config, switch_to=replacement, phase="publication")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertIn("directory changed", result.stderr)
        for name in ("previous", "current"):
            self.assertFalse((self.root / name / "sleeper").exists())
