#!/usr/bin/env bash
# Stop: check what this branch changes: the Sleeper reader's unit tests for Python; types, ESLint,
# Prettier and the test suite for TypeScript. All synthetic, no network. Exit 2 sends Claude back.
set -u

command -v jq >/dev/null 2>&1 || { echo '{"systemMessage":"Stop checks skipped: install jq (brew install jq)"}'; exit 0; }
active=$(jq -r '.stop_hook_active // false' 2>/dev/null)

# A failure blocks once per turn. The next stop checks again but only warns, so this cannot loop.
# finish shows the user what still fails or was skipped: stderr stays hidden when a hook exits 0.
warning=""
warn() { echo "$1" >&2; warning="$warning${warning:+; }$1"; }
finish() { [ -z "$warning" ] || jq -cn --arg m "Stop checks: $warning" '{systemMessage: $m}'; exit 0; }
fail() {
  { echo "Stop check failed: $1. Last 40 lines:"; printf '%s\n' "$2" | tail -n 40; } >&2
  [ "$active" = true ] || exit 2
  warn "$1 still failing, and Claude stopped anyway. Any later checks did not run"
  finish
}

cd "${CLAUDE_PROJECT_DIR:-$(dirname "$0")/../..}" || exit 0

# Diffing against HEAD alone would skip a change committed before Stop.
if ! base=$(git merge-base HEAD origin/main 2>/dev/null); then
  base=HEAD
  warn "no origin/main merge base, checking uncommitted changes only"
fi
# Changed files that still exist, committed or not, whose path matches the pattern.
changed() {
  { git diff --name-only "$base"; git ls-files --others --exclude-standard; } 2>/dev/null |
    grep -E "$1" | sort -u | while IFS= read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done
}

if [ -n "$(changed '\.py$|^tests/|^README\.md$|^league\.example\.json$')" ]; then
  py=""
  for p in python3 python3.13 python3.12 python3.11 python3.10; do
    "$p" -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null && { py=$p; break; }
  done
  if [ -n "$py" ]; then
    out=$(PYTHONDONTWRITEBYTECODE=1 "$py" -m unittest discover -s tests/sleeper -t tests/sleeper 2>&1) || fail "Python tests" "$out"
  else
    warn "Python tests skipped: they need Python 3.10 or later"
  fi
fi

if [ -n "$(changed '\.(ts|mts|js)$|^tests/|^(package|package-lock|tsconfig)\.json$')" ]; then
  bin=node_modules/.bin
  [ -x "$bin/tsc" ] || { warn "TypeScript checks skipped: run npm ci"; finish; }
  out=$("$bin/tsc" 2>&1) || fail "tsc" "$out"
  out=$("$bin/eslint" . --max-warnings=0 2>&1) || fail "eslint" "$out"
  out=$("$bin/prettier" --check . 2>&1) || fail "prettier (fix with npm run format)" "$out"
  if [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ]; then
    out=$(npm test --silent 2>&1) || fail "npm test" "$out"
  else
    warn "TypeScript tests skipped: they need Node 24, found $(node -v)"
  fi
fi
finish
