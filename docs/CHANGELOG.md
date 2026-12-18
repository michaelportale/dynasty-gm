# Changelog

Newest first.

## 2026-12-18 — Honest verdict: the verdict follows market value
- The verdict, its margin and the journal baseline now use market value alone, with a draft pick priced at its slot once that slot is settled. Age and positional need no longer move any number behind the verdict. The report lists them under "Not counted (unproven)" with the margin they would have given.
- The confidence word is no longer printed. Under a shown verdict the report prints the track record for that size of margin: how often completed trades in this league matched the later market, for trades 18 or more months old first and then for any age, each with a 95% interval. A cell with fewer than 30 trades prints no rate, an 18-month interval that reaches 50% is called a coin flip, and every record says it is agreement with the same price source later, not fantasy points.
- `npm run backtest` prints the shipped evaluator's record by margin band and saves it to git-ignored `.local/track-record.json` (league named only by a hash, file mode 0600). `npm run evaluate` reads it; a record for another league, value format or set of thresholds counts as missing, and one over 30 days old is shown with its date.
- The report adds a Shape block of plain facts about each side, and on a strong accept a prompt to check the news because the values carry no injury or news input. A withheld verdict shows the Shape block, and no track record, uncounted block or news prompt.
- Backtest table: the shipped evaluator's row is market value with settled pick tiers; the age curve is a tested-and-not-used row. The by-age table follows the shipped row.
- Journal: a reviewed baseline is labelled as market value only, or as having included the old age and need adjustments. New entries carry an optional market-only marker; the record version and required fields are unchanged.
- The README registers how the track record is measured before the breakdown is run on real trades. Its by-band and by-age tables read "pending first run"; the ablation table keeps the earlier run's rates because those rows are scored the same way.
- Decision: [ADR 0003](adr/0003-verdict-follows-market-value.md).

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
