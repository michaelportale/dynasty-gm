#!/usr/bin/env python3
"""Block commits that contain private league identity.

Reads the git-ignored .local/league.json (league ID, user ID, account, manager
handles and names) and fails if any of those values appear in staged changes,
file names included. --all checks every tracked file, --history every commit
with its message, and --message <file> a commit message about to be used.
Commit authors are not checked.
A linked worktree has no copy of that file, so the main checkout's is read too.
The denylist itself is never committed.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def configs():
    """This checkout's config and, in a linked worktree, the main checkout's."""
    common = subprocess.run(["git", "rev-parse", "--git-common-dir"],
                            capture_output=True, text=True, check=True, cwd=ROOT).stdout.rstrip("\n")
    main = (ROOT / common).resolve().parent
    return [path for path in dict.fromkeys(root / ".local" / "league.json" for root in (ROOT, main))
            if path.exists()]


def usable(term):
    """Two or three letters are enough for a name, but one letter or a short number is noise."""
    return len(term) >= 4 or (len(term) >= 2 and not term.isdigit())


def terms():
    env = os.environ.get("DYNASTY_GM_DENYLIST", "")
    if env.strip():
        return sorted({v.strip() for v in env.splitlines() if usable(v.strip())})
    values = []
    for path in configs():
        data = json.loads(path.read_text(encoding="utf-8"))
        values += [data.get("leagueId"), data.get("userId"), data.get("account")]
        for handle, name in data.get("managerNames", {}).items():
            values += [handle, name]
        values += data.get("extraPrivateTerms", [])
    return sorted({v.strip() for v in values if isinstance(v, str) and usable(v.strip())})


def matcher(denied):
    """Whole-word match for any denylisted term.

    Case is ignored, except in a term under four letters: "Al" or "Max" in any
    case would match ordinary words.
    """
    alternatives = "|".join(
        re.escape(term) if len(term) < 4 else f"(?i:{re.escape(term)})"
        for term in sorted(denied, key=len, reverse=True))
    return re.compile(r"(?<![A-Za-z0-9_])(?:" + alternatives + r")(?![A-Za-z0-9_])")


def in_name(pattern, name):
    """File names join words with underscores, which the matcher counts as letters."""
    return pattern.search(name) or pattern.search(name.replace("_", " "))


def masked(pattern, name):
    """A path that is safe to print: CI logs are public."""
    if not in_name(pattern, name):
        return name
    parts = ["(name hidden)" if in_name(pattern, part) else part for part in Path(name).parts]
    # A term can span folders, so hide the lot when no single part explains it.
    return "/".join(parts) if "(name hidden)" in parts else "(name hidden)"


def git(*args):
    return subprocess.run(["git", "-c", "core.quotePath=false", *args], capture_output=True, text=True,
                          check=True, cwd=ROOT, errors="replace").stdout


def scan_message(pattern, path):
    """The message Git will keep: no comment lines, and nothing below the scissors line.

    Git sets GIT_EDITOR to ":" for hooks when no editor opens, as with -m, and
    then it keeps every line.
    """
    text = Path(path).read_text(encoding="utf-8", errors="replace")
    if os.environ.get("GIT_EDITOR") == ":":
        return bool(pattern.search(text))
    for line in text.splitlines():
        if re.match(r"# -+ >8 -+$", line):
            break
        if not line.startswith("#") and pattern.search(line):
            return True
    return False


def scan_history(pattern):
    hits, commit = set(), None
    for entry in git("log", "--all", "--format=%x00%h%n%B").split("\0")[1:]:
        commit, _, message = entry.partition("\n")
        if pattern.search(message):
            hits.add(commit)
    # Added and removed lines, and the header lines that name each file.
    for line in git("log", "--all", "-p", "--no-color", "--format=commit %h").splitlines():
        if line.startswith("commit "):
            commit = line.split()[1]
        elif line.startswith(("diff --git ", "rename ", "+++ ", "--- ")):
            if in_name(pattern, line):
                hits.add(commit)
        elif line.startswith(("+", "-")) and pattern.search(line):
            hits.add(commit)
    return sorted(hits)


def scan_tree(denied):
    hits = []
    for name in filter(None, git("ls-files", "-z").split("\0")):
        if in_name(denied, name):
            hits.append(name)
            continue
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
        # A contributor without a league has no terms, so this passes, but not silently.
        print("check_private: no private terms found, so nothing was checked.", file=sys.stderr)
        return 0
    pattern = matcher(denied)
    if "--message" in sys.argv:
        if scan_message(pattern, sys.argv[sys.argv.index("--message") + 1]):
            print("Commit blocked: private league identity found in the commit message. (Values are not printed.)")
            return 1
        return 0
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
                print(f"  {masked(pattern, path)}")
            print("(Values are not printed.)")
            return 1
        print(f"check_private: {len(denied)} terms, tracked tree clean.")
        return 0
    diff = git("diff", "--cached", "-U0", "--no-color")
    # A deleted file is left out, so that a private name can be removed.
    names = git("diff", "--cached", "--name-only", "--diff-filter=d", "-z").split("\0")
    hits, current = [name for name in names if in_name(pattern, name)], None
    for line in diff.splitlines():
        if line.startswith("+++ "):
            current = line[6:]
        elif line.startswith("+") and not line.startswith("+++"):
            if pattern.search(line):
                hits.append(current)
    if hits:
        print("Commit blocked: private league identity found in staged changes in:")
        for path in sorted(set(hits)):
            print(f"  {masked(pattern, path)}")
        print("Keep private values in the git-ignored .local/league.json. (Values are not printed.)")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
