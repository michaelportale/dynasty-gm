"""The private-identity guard, run in throwaway repositories with invented terms."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/dev/check_private.py"
TERM = "inventedmanager"


class CheckPrivateTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.main = Path(directory.name).resolve() / "main"
        self.linked = self.main.parent / "linked"
        # No inherited Git or denylist state: these tests can run inside a hook.
        self.env = {k: v for k, v in os.environ.items()
                    if not k.startswith("GIT_") and k != "DYNASTY_GM_DENYLIST"}
        self.env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        (self.main / "scripts/dev").mkdir(parents=True)
        shutil.copy(SCRIPT, self.main / "scripts/dev")
        (self.main / ".gitignore").write_text(".local/\n", encoding="utf-8")
        self.git(self.main, "init", "-q")
        self.git(self.main, "add", ".")
        self.git(self.main, "-c", "user.name=test", "-c", "user.email=test@example.invalid",
                 "commit", "-qm", "start")
        self.git(self.main, "worktree", "add", "-q", str(self.linked))

    def git(self, cwd, *args):
        subprocess.run(["git", *args], cwd=cwd, env=self.env, check=True, capture_output=True)

    def configure(self, root, term=TERM):
        (root / ".local").mkdir()
        (root / ".local/league.json").write_text(json.dumps({"account": term}), encoding="utf-8")

    def check(self, root, text):
        (root / "note.txt").write_text(text, encoding="utf-8")
        self.git(root, "add", "note.txt")
        return subprocess.run([sys.executable, str(root / "scripts/dev/check_private.py")],
                              cwd=root, env=self.env, capture_output=True, text=True)

    def test_a_linked_worktree_uses_the_main_checkouts_terms(self):
        self.configure(self.main)
        blocked = self.check(self.linked, f"about {TERM}\n")
        self.assertEqual(blocked.returncode, 1, blocked.stdout + blocked.stderr)
        self.assertIn("note.txt", blocked.stdout)
        self.assertNotIn(TERM, blocked.stdout + blocked.stderr)
        self.assertEqual(self.check(self.linked, "nothing private\n").returncode, 0)

    def test_a_worktrees_own_config_adds_to_the_main_checkouts(self):
        self.configure(self.main)
        self.configure(self.linked, "otherinvented")
        for term in (TERM, "otherinvented"):
            self.assertEqual(self.check(self.linked, f"{term}\n").returncode, 1)

    def test_no_terms_passes_but_says_nothing_was_checked(self):
        for root in (self.main, self.linked):
            result = self.check(root, f"about {TERM}\n")
            self.assertEqual(result.returncode, 0)
            self.assertIn("nothing was checked", result.stderr)


if __name__ == "__main__":
    unittest.main()
