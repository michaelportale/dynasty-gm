# Agent rules

These apply to every agent, local or cloud. Keep this file under 40 lines; it is rules, not notes.

## Where things go
- `.work/` = scrap: brainstorms, session notes, drafts. Git-ignored; it lives and dies with the session. This overrides any skill's default, including `docs/superpowers/`.
- `docs/` = real docs: `ARCHITECTURE.md`, `CHANGELOG.md` (dated, append-only history of progress and decisions), `docs/adr/`. Update them when work lands.
- `docs/plans/` = committed plans and handoffs meant for the next session or another agent. Dated filenames (`YYYY-MM-DD-topic.md`). Delete or move to `docs/adr/` once done.
- Commit shared agent files (`CLAUDE.md`, the repo-root `.claude/`). Never commit personal or machine files: `CLAUDE.local.md`, `.claude/settings.local.json`, `.claude/worktrees/`, `.claude/launch.json`, or other tools' run state (`.superpowers/`, caches). Shared tool config is committed: `.codex/config.toml`, `.serena/project.yml`, and Impeccable's `config.json`, `design.json` and `surfaces/`.

## Privacy
- Never commit personal information: real names, emails, phone numbers, account or league IDs, friends' names, transcripts, health data, or absolute home-folder paths. Use placeholders and synthetic fixtures.
- Never commit secrets. Read them from the environment; keep `.env*` out of git.
- Commit as a GitHub noreply address, never a personal email.
- Commits are privacy-checked (secrets, personal denylist, docs paths). If a check fails, fix the content; never bypass it.

## This project
- Answering a trade question: follow `docs/agent-guide.md`.
- Python owns the authenticated reader and publishes v1 beside the config. TypeScript owns public analysis and inventory. Keep both independently runnable. For snapshot changes, review `tests/parity/reader/v1/` and run both suites.
- Build/test: `python3 -m unittest discover -s tests/sleeper -t tests/sleeper` (reader); `npm ci && npm run check` (TypeScript, Node 24). One file: `node --test src/<name>.test.ts`; format: `npm run format`.
- Read-only boundary: never add Sleeper write endpoints, a GraphQL passthrough, or hosts outside the allowlists in `scripts/sleeper_local/client.py` and `src/net.ts`. TypeScript makes unauthenticated GETs only and never reads or sends the session. Tokens (Keychain) must never appear in args, logs, errors, fixtures, or snapshots.
- Tests use synthetic data only (`tests/sleeper/league.test.json`, `fixtures.py`); no network, no real Keychain. Real league data lives in git-ignored `.local/league.json`.
- Synthetic means invented, not scrubbed: a fixture derived from a real league must be transformed so no score, record, ID, name or season can be matched back to it. Checks against real data run only against the live API or untracked local files, never committed fixtures.
- Never commit DynastyProcess value files (cached in git-ignored `.local/values/`) or per-trade, per-manager, or exact-count backtest results; the README reports rates only.
- TS: erasable syntax only (no `enum`/`namespace`/parameter properties), `import type`, `.ts` extensions in relative imports. Pin new deps exactly; pin Actions by SHA.
- Use stable roster/user/player IDs; keep observations, user reports, and assessments separate; record `observedAt` and `retrievedAt`.
