# Changelog

Newest first.

## 2026-12-16 — Playoff recon, full-PPR lineup, paired decision review

- Added `npm run recon` to read the native Sleeper winners bracket and distinguish confirmed matchups from supported standard eight-team projections. A game a roster plays after losing is reported as a consolation game, not a confirmed playoff matchup; when the round of a lost game cannot be read, recon declines. A listed matchup is confirmed only once the league is complete, or every roster in the league is present with results covering the whole regular season and the playoff start is a week from 2 to 18. An opponent listed in two games of a round is not confirmed. Earlier losses are checked for both sides, including a slot Sleeper filled from the loser of an earlier game in any round up to the one asked about, so winning a consolation game does not undo a loss: a pairing of a roster that has lost with one that has not is declined. A slot source that is not a match number is declined, not read as a loss. The game for first place is shown as the championship; other placement games are declined. Output always shows the roster number, with the team name beside it.
- The network allowlist gains three unauthenticated Sleeper reads for recon: league users, one week's matchups, and the NFL week. League users was blocked before. It is read only to label rosters with team names in recon's terminal output; names are never written to disk.
- Recon's extra roster, league and bracket fields are read leniently, so a value recon cannot use never fails the shared reads behind `evaluate`, `review` and `backtest`; recon declines instead.
- "What flips it" names the smallest single-score rise that changes the projected seed or opponent, including a rise that only ties and one that only changes the order on points for.
- Added an offline full-PPR lineup optimizer with explicit eligibility and locks,
  plus fixed-horizon paired decision reviews that separate dynasty market from redraft.
  Neither command requests provider access or changes the model or league.
  The optimizer fills every slot or declines; it also declines when the best
  complete lineup projects below the current one.
- The decision review compares candidate and baseline only on 30 or more paired calls. It reports the observed difference in hit rate, and separately the share of changed calls the candidate got right with an exact 95% interval compared against an even split (a few changed calls, all one way, are not proof). The interval is on that share, not on the difference. The difference keeps its sign when it rounds to nothing, an exact half rounds up, and a bound that prints as 50.0% without being 50% is marked with the side it falls on. It says that a dynasty-market hit is agreement with the later market direction, not fantasy points or wins, and refuses timestamps finer than a millisecond.
- Commands no longer rely on `import.meta.main`, which Node 24.0 and 24.1 lack: on those versions every command exited 0 having done nothing. The reviewer confirmed the fix on Node 24.0.0 and 24.1.0; the tests now run each command as a script and check its output.
- Added a synthetic interactive demo generated from the three workflows; its generator is type-checked, linted and run by the tests.
- Not verified against a live league: the bracket shape, the playoff settings fields and the final-week gating are from Sleeper's public documentation and synthetic fixtures.

## 2026-12-01 — Public release preparation
- Reader guide no longer explains how to obtain a session; it describes the optional, off-by-default authenticated reader factually (own session, Keychain, read-only, undocumented endpoint, users review Sleeper's terms). README aligned. No code changes.
- CI private-identity scan skips with a logged notice on fork pull requests when the denylist secret is unavailable; pushes and same-repo PRs stay fail-closed.
- README opens with what the project is and why: allowlisted API client, privacy boundary in code and CI, no-lookahead backtest, negative result.
- Synthetic test fixture comment clarified; tracked tree re-scanned for league-identifying details.

## 2026-12-01 — Trade decision review (#8)
- Proposals (hand-entered or observed) are verified against current league inventory: ownership, unique assets, verified draft limits and actual pick order, before any verdict.
- Price sensitivity reports the unknown value needed to tie and reruns the package across supported pick tiers; one-sided thresholds explained in manager terms. Stale or incomplete evidence, including unverified active roster capacity, withholds the verdict.
- Competing observed offers for the same asset are compared with holding; legal starter coverage, single-player absence, and a chosen hypothetical cut show roster cost.
- Opt-in, owner-private decision journal outside the repository; review compares holding with the offer at fixed horizons. Historical pick report separates draft-right value from the selected player's value at dated marks.
- CLI split into `src/commands/`; lint dependencies updated to clear audit advisories.
- README backtest results reduced to rates; exact league-wide counts removed to limit fingerprinting.

## 2026-11-19 — Trade evaluator, values, and backtest (#7, merged via #8)
- Evaluator: market value x age curve x positional need, mapped to the V0 directions with reasons, assumptions, and confidence.
- DynastyProcess open data fetched and cached in `.local/values/`; public Sleeper reads and completed-trade history; `src/net.ts` as the single, allowlisted network module.
- Backtest over the league's completed trades using values published before each trade; ablation of each signal. Finding: nothing tested beats plain market value; age curve and pick tiers kept as explanations, momentum and package discount not used.
- CLI: `npm run evaluate` and `npm run backtest`.

## 2026-11-18 — README test count corrected
- README now states the reader test count as 59.

## 2026-10-24 — TypeScript toolchain and config port (port phases 0 and 1)
- Node 24 LTS with type stripping, `tsc` type-check only, `node:test`, eslint (strict, warnings fail), prettier; CI runs lint, format check, tests, and `npm audit`; reader tests also run on Python 3.10 and 3.13.
- Test runner revised from vitest to `node:test` to keep the dev dependency tree small.
- League config loader ported to `src/config.ts` with zod; stricter than `config.py` in documented ways (non-string manager names rejected, invalid UTF-8 rejected, `NaN`/`Infinity` invalid JSON, own Unicode lowercasing), each pinned in tests.
- Domain: draft picks identified by original roster; trade sides keyed by roster and multi-team trades allowed; runtime invariants the types cannot express recorded for port phase 3.
- README rewritten for public readers; agent notes replaced by repo-only contributor guidance.

## 2026-10-13 — Audit fixes and license
- Privacy guard fails closed, matches whole words, gained a full-history mode; gitleaks scans all refs; CI runs tests, typecheck, and private scan; npm lockfile and pinned TypeScript added.
- MIT license added.

## 2026-10-12 — Private identity moved out of the repo; TypeScript decision
- League identity moved to git-ignored `.local/league.json`; fixtures anonymized and transaction IDs made synthetic.
- Added gitleaks pre-commit hook, `check_private.py` guard, and CI secrets scan.
- Decided to consolidate on TypeScript (Node 24, zod, `node:test`, eslint/prettier, later `node:sqlite`) with the Python reader as reference until parity; Keychain via small Swift helper for store and `security` CLI for read, rejecting argv-token and native-addon options. Remaining phases: Sleeper client, offer normalization, snapshots, Keychain + CLI, parity and retire, then league inventory.

## 2026-09-29 — Project checkpoint
- Preserved the initial project state (product spec V0, domain model, data boundaries, ADRs 0001 and 0002).

## 2026-09-16 — Read-only Sleeper offer reader
- Added the local read-only Sleeper offer reader with Keychain token storage.
