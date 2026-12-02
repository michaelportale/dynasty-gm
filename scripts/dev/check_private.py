#!/usr/bin/env python3
"""Block commits that contain private league identity.

Reads the git-ignored .local/league.json (league ID, user ID, account, manager
handles and names) and fails if any of those values appear in staged changes.
The denylist itself is never committed.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / ".local" / "league.json"


def terms():
    env = os.environ.get("DYNASTY_GM_DENYLIST", "")
    if env.strip():
        return sorted({v.strip() for v in env.splitlines() if len(v.strip()) >= 4})
    if not CONFIG.exists():
        return []
    data = json.loads(CONFIG.read_text(encoding="utf-8"))
    values = [data.get("leagueId"), data.get("userId"), data.get("account")]
    for handle, name in data.get("managerNames", {}).items():
        values += [handle, name]
    values += data.get("extraPrivateTerms", [])
    return sorted({v.strip() for v in values if isinstance(v, str) and len(v.strip()) >= 4})


def matcher(denied):
    """Whole-word, case-insensitive match for any denylisted term."""
    alternatives = "|".join(re.escape(term) for term in sorted(denied, key=len, reverse=True))
    return re.compile(r"(?<![A-Za-z0-9_])(?:" + alternatives + r")(?![A-Za-z0-9_])", re.IGNORECASE)


def scan_history(pattern):
    log = subprocess.run(["git", "log", "--all", "-p", "--no-color", "--format=commit %h"],
                         capture_output=True, text=True, check=True, cwd=ROOT, errors="replace").stdout
    hits, commit = set(), None
    for line in log.splitlines():
        if line.startswith("commit "):
            commit = line.split()[1]
        elif line.startswith(("+", "-")) and not line.startswith(("+++", "---")) and pattern.search(line):
            hits.add(commit)
    return sorted(hits)


def scan_tree(denied):
    files = subprocess.run(["git", "ls-files", "-z"], capture_output=True, text=True,
                           check=True, cwd=ROOT).stdout.split("\0")
    hits = []
    for name in filter(None, files):
        try:
            low = (ROOT / name).read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        if denied.search(low):
            hits.append(name)
    return hits


def main():
    denied = terms()
    if not denied:
        if "--require" in sys.argv:
            print("No denylist available (set DYNASTY_GM_DENYLIST or .local/league.json).")
            return 1
        return 0
    pattern = matcher(denied)
    if "--history" in sys.argv:
        commits = scan_history(pattern)
        if commits:
            print(f"Private league identity found in {len(commits)} commit(s) across all branches: {' '.join(commits)}")
            print("(Values are not printed.)")
            return 1
        print(f"check_private: {len(denied)} terms, full history on all branches clean.")
        return 0
    if "--all" in sys.argv:
        hits = scan_tree(pattern)
        if hits:
            print(f"Private league identity found in {len(hits)} tracked file(s):")
            for path in hits:
                print(f"  {path}")
            print("(Values are not printed.)")
            return 1
        print(f"check_private: {len(denied)} terms, tracked tree clean.")
        return 0
    diff = subprocess.run(["git", "diff", "--cached", "-U0", "--no-color"],
                          capture_output=True, text=True, check=True, cwd=ROOT).stdout
    hits, current = [], None
    for line in diff.splitlines():
        if line.startswith("+++ "):
            current = line[6:]
        elif line.startswith("+") and not line.startswith("+++"):
            if pattern.search(line):
                hits.append(current)
    if hits:
        print("Commit blocked: private league identity found in staged changes in:")
        for path in sorted(set(hits)):
            print(f"  {path}")
        print("Keep private values in the git-ignored .local/league.json. (Values are not printed.)")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
