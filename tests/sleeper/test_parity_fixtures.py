import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/parity"))
import generate


class ParityFixtureTests(unittest.TestCase):
    """Fixtures the TypeScript tests rely on must describe this Python exactly."""

    def test_python_whitespace_fixture_matches_str_isspace(self):
        fixture = json.loads((ROOT / "tests/parity/python-whitespace.json").read_text(encoding="utf-8"))
        self.assertEqual(fixture["codePoints"], generate.python_whitespace())

    def test_strip_removes_exactly_the_isspace_code_points(self):
        # config.py tests blankness with str.strip(); the fixture is built from isspace().
        for code_point in range(0x110000):
            character = chr(code_point)
            self.assertEqual(character.strip() == "", character.isspace(), hex(code_point))


if __name__ == "__main__":
    unittest.main()
