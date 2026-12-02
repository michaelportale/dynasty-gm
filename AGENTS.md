# Agent rules

These apply to every agent, local or cloud. Keep this file under 40 lines; it is rules, not notes.

## Where things go
- Plans, specs, handoffs, ideation, reviews and other working notes go in `.work/` (git-ignored). This overrides any skill's default, including `docs/superpowers/`. Never put them in `docs/` or the repo root.
- `docs/` holds only `ARCHITECTURE.md`, `CHANGELOG.md` (dated, append-only history of progress and decisions) and `adr/` where it exists. Update them when work lands; add nothing else to `docs/` unless asked.
- Never commit agent state or rule files other than this one: `CLAUDE.md`, `.claude/`, `.codex/`, `.serena/`, `.impeccable/`, `.superpowers/`, `.agents/`.

## Privacy
- Never commit personal information: real names, emails, phone numbers, account or league IDs, friends' names, transcripts, health data, or absolute home-folder paths. Use placeholders and synthetic fixtures.
- Never commit secrets. Read them from the environment; keep `.env*` out of git.
- Commit as a GitHub noreply address, never a personal email.
- Commits are privacy-checked (secrets, personal denylist, docs paths). If a check fails, fix the content; never bypass it.

## This project
- Build/test: `python3 -m unittest discover -s tests/sleeper -t tests/sleeper` (reader); `npm ci && npm run check` (TypeScript, Node 24).
- Read-only boundary: never add Sleeper write endpoints, a GraphQL passthrough, or hosts outside the allowlists in `scripts/sleeper_local/client.py` and `src/net.ts`. TypeScript makes unauthenticated GETs only and never reads or sends the session. Tokens (Keychain) must never appear in args, logs, errors, fixtures, or snapshots.
- Tests use synthetic data only (`tests/sleeper/league.test.json`, `fixtures.py`); no network, no real Keychain. Real league data lives in git-ignored `.local/league.json`.
- Never commit DynastyProcess value files (cached in git-ignored `.local/values/`) or per-trade, per-manager, or exact-count backtest results; the README reports rates only.
- TS: erasable syntax only (no `enum`/`namespace`/parameter properties), `import type`, `.ts` extensions in relative imports. Pin new deps exactly; pin Actions by SHA.
- Use stable roster/user/player IDs; keep observations, user reports, and assessments separate; record `observedAt` and `retrievedAt`.
