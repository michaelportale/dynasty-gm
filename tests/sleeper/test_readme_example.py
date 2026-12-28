import contextlib
import datetime as dt
import importlib
import io
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from test_cli import ROOT, Routes

PLACEHOLDER = "<repo>/.local/sleeper/latest.json"


class FrozenDateTime(dt.datetime):
    @classmethod
    def now(cls, tz=None):
        return dt.datetime(2026, 9, 17, 12, 0, 0, tzinfo=dt.timezone.utc)


class ReadmeExampleTests(unittest.TestCase):
    """The README's example must be exactly what the synthetic fixtures produce."""

    def render(self):
        module = importlib.import_module("sleeper_reader")
        def run(command, **kwargs):
            if "find-generic-password" in command:
                return subprocess.CompletedProcess(command, 0, "synthetic-secret\n", "")
            raise AssertionError("Unexpected process")
        output = io.StringIO()
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary) / "sleeper"
            with patch("sleeper_local.client.sys.platform", "darwin"), \
                    patch("sleeper_local.client.subprocess.run", side_effect=run), \
                    patch("sleeper_local.client.urllib.request.build_opener", return_value=Routes()), \
                    patch.object(module, "SNAPSHOT_DIRECTORY", directory), \
                    patch.object(module.config, "CONFIG_DIRECTORY_STAT", directory.parent.stat()), \
                    patch.object(module, "datetime", FrozenDateTime), \
                    contextlib.redirect_stdout(output):
                self.assertEqual(module.main(["offers"]), 0)
            return output.getvalue().replace(str(directory / "latest.json"), PLACEHOLDER)

    def test_readme_example_matches_fixture_output(self):
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        match = re.search(r"### Example\n.*?```text\n(.*?)```", readme, re.S)
        self.assertIsNotNone(match, "README has no example block")
        self.assertEqual(match.group(1), self.render())


if __name__ == "__main__":
    unittest.main()
