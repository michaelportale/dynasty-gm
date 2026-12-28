"""Private league identity, loaded at runtime from a git-ignored file.

Default path: <repo>/.local/league.json. Override with DYNASTY_GM_CONFIG.
See league.example.json for the expected shape. Nothing here is committed.
"""

from contextlib import contextmanager
import json
import os
from pathlib import Path

DEFAULT_PATH = Path(__file__).resolve().parents[2] / ".local" / "league.json"
CONFIG_PATH = Path(os.environ.get("DYNASTY_GM_CONFIG") or DEFAULT_PATH).absolute()


@contextmanager
def open_directory(path, *, dir_fd=None):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)
    try:
        yield descriptor
    finally:
        os.close(descriptor)


def open_text_at(directory, name, *, extra_flags=0):
    # Let open() own the descriptor even if the entry is a directory and
    # construction of the text stream fails.
    def open_relative(filename, flags):
        return os.open(filename, flags | extra_flags, dir_fd=directory)

    return open(name, "r", encoding="utf-8", opener=open_relative)


def _load():
    path = CONFIG_PATH
    try:
        # Pin the parent before reading identity. A link to the file itself
        # still keeps the inbox beside the link.
        parent_is_link = path.parent.is_symlink()
        directory = path.parent.resolve(strict=True)
        with open_directory(directory) as parent:
            identity = os.fstat(parent)
            with open_text_at(parent, path.name) as handle:
                data = json.load(handle)
    except FileNotFoundError:
        return None, path.parent, None, False
    except (OSError, RuntimeError, ValueError):
        raise SystemExit(f"League config at {path} is unreadable or not valid JSON.")
    for key in ("leagueId", "userId", "account"):
        if not isinstance(data.get(key), str) or not data[key].strip():
            raise SystemExit(f"League config at {path} is missing '{key}'.")
    names = data.get("managerNames", {})
    if not isinstance(names, dict):
        raise SystemExit(f"League config at {path} has an invalid 'managerNames'.")
    data["managerNames"] = {str(k).lower(): str(v) for k, v in names.items()}
    return data, directory, identity, parent_is_link


_CONFIG, CONFIG_DIRECTORY, CONFIG_DIRECTORY_STAT, PARENT_IS_LINK = _load()
CONFIGURED = _CONFIG is not None
LEAGUE_ID = _CONFIG["leagueId"] if CONFIGURED else None
USER_ID = _CONFIG["userId"] if CONFIGURED else None
ACCOUNT = _CONFIG["account"] if CONFIGURED else None
MANAGER_NAMES = _CONFIG["managerNames"] if CONFIGURED else {}


def require():
    if not CONFIGURED:
        raise SystemExit(
            f"No league config found at {CONFIG_PATH}. Copy league.example.json there and fill it in."
        )
