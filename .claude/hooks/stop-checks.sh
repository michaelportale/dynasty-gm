#!/usr/bin/env bash
# Stop: check what this branch changes: the Sleeper reader's unit tests for Python; types, ESLint,
# Prettier and the test suite for TypeScript. All synthetic, no network. Exit 2 sends Claude back.
set -u

command -v jq >/dev/null 2>&1 || { echo "stop checks skipped: install jq (brew install jq)" >&2; exit 0; }
[ "$(jq -r '.stop_hook_active // false' 2>/dev/null)" = "true" ] && exit 0

cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" || exit 0

# Diffing against HEAD alone would skip a change committed before Stop.
if ! base=$(git merge-base HEAD origin/main 2>/dev/null); then
  base=HEAD
  echo "stop checks: no origin/main merge base, checking uncommitted changes only" >&2
fi
# Changed files that still exist, committed or not, whose path matches the pattern.
changed() {
  { git diff --name-only "$base"; git ls-files --others --exclude-standard; } 2>/dev/null |
    grep -E "$1" | sort -u | while IFS= read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done
}
fail() { { echo "Stop check failed: $1. Last 40 lines:"; printf '%s\n' "$2" | tail -n 40; } >&2; exit 2; }

if [ -n "$(changed '\.py$|^tests/|^README\.md$|^league\.example\.json$')" ]; then
  py=""
  for p in python3 python3.13 python3.12 python3.11 python3.10; do
    "$p" -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null && { py=$p; break; }
  done
  if [ -n "$py" ]; then
    out=$(PYTHONDONTWRITEBYTECODE=1 "$py" -m unittest discover -s tests/sleeper -t tests/sleeper 2>&1) || fail "Python tests" "$out"
  else
    echo "Python tests skipped: they need Python 3.10 or later" >&2
  fi
fi

if [ -n "$(changed '\.(ts|mts|js)$|^tests/|^(package|package-lock|tsconfig)\.json$')" ]; then
  bin=node_modules/.bin
  [ -x "$bin/tsc" ] || { echo "TypeScript checks skipped: run npm ci" >&2; exit 0; }
  out=$("$bin/tsc" 2>&1) || fail "tsc" "$out"
  out=$("$bin/eslint" . --max-warnings=0 2>&1) || fail "eslint" "$out"
  out=$("$bin/prettier" --check . 2>&1) || fail "prettier (fix with npm run format)" "$out"
  if [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ]; then
    out=$(npm test --silent 2>&1) || fail "npm test" "$out"
  else
    echo "TypeScript tests skipped: they need Node 24, found $(node -v)" >&2
  fi
fi
exit 0
