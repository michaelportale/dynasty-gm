"""Private league identity, loaded at runtime from a git-ignored file.

Default path: <repo>/.local/league.json. Override with DYNASTY_GM_CONFIG.
See league.example.json for the expected shape. Nothing here is committed.
"""

import json
import os
from pathlib import Path

DEFAULT_PATH = Path(__file__).resolve().parents[2] / ".local" / "league.json"
CONFIG_PATH = Path(os.environ.get("DYNASTY_GM_CONFIG") or DEFAULT_PATH).absolute()


def _load():
    path = CONFIG_PATH
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        raise SystemExit(f"League config at {path} is unreadable or not valid JSON.")
    for key in ("leagueId", "userId", "account"):
        if not isinstance(data.get(key), str) or not data[key].strip():
            raise SystemExit(f"League config at {path} is missing '{key}'.")
    names = data.get("managerNames", {})
    if not isinstance(names, dict):
        raise SystemExit(f"League config at {path} has an invalid 'managerNames'.")
    data["managerNames"] = {str(k).lower(): str(v) for k, v in names.items()}
    return data


_CONFIG = _load()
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
