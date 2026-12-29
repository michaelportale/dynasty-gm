# Architecture

Dynasty GM is a read-only AI GM for one Sleeper dynasty fantasy football
league. Its first job is to evaluate incoming trade offers with evidence-stamped,
explainable recommendations. It never writes to Sleeper: no accepting,
declining, countering, lineup changes, waivers, or messages
([ADR 0001](adr/0001-read-only-league-integration.md)).

Python maintains the optional authenticated reader. TypeScript maintains
the evaluator and public analysis tools. The commands run independently and
exchange pending offers through a private v1 snapshot
([ADR 0004](adr/0004-reader-snapshot-boundary.md)).

## Components

| Path | Role |
| --- | --- |
| `scripts/sleeper_reader.py`, `scripts/sleeper_local/` | Python 3.10+ standard-library reader. Owns `connect`, `status`, `offers`, Keychain access, the authenticated query, public decoding reads, normalization and publication. |
| `tests/sleeper/`, `tests/parity/` | Isolated reader tests and shared synthetic fixtures for config and the v1 snapshot contract. |
| `src/config.ts` | TypeScript league-config loader (zod schema over `.local/league.json`). |
| `src/domain/` | Framework-independent types and runtime checks for trade participants and transfers. |
| `src/offer-review.ts`, `src/commands/observed-offers.ts` | Parse snapshots, verify scope and freshness, check give/get direction and consent, and select journal evidence. |
| `src/analysis/` | Trade-recommendation contracts, the evaluator (market value, with a pick priced at its slot once that slot is settled, mapped to the V0 directions; age and positional need are reported as not counted), the backtest (the same trades scored by each tested signal, and the shipped evaluator's record by margin band and by age of the trade), and decision review: transfer validity against current inventory, price sensitivity, competing offers, legal lineup coverage, draft-right vs selected-player attribution, and the private decision journal. |
| `src/analysis/track-record.ts` | The track record shown under a verdict: saves and loads the backtest's summary by margin band, and renders the matching band's rate with its 95% interval. A cell under 30 trades prints no rate. Every record says it is agreement with the same price source later, not fantasy points. |
| `src/analysis/league-price.ts` | The league price study: turns completed trades into value by category, fits one factor per category, and applies the pass rule in [ADR 0005](adr/0005-league-price-rule.md). Saves and loads the result, and prices one trade with it for `evaluate --json`. It never reaches the verdict. |
| `src/values/` | DynastyProcess open data (GPL-3.0): CSV parsing, player-ID mapping, dated snapshots chosen from the repository's commit history. |
| `src/sleeper/` | Unauthenticated public Sleeper reads (league, rosters, traded picks, drafts, transactions) and completed-trade history. |
| `src/net.ts` | The only TypeScript module that opens a connection: GET only, fixed URL allowlist, no credentials or redirects, size cap, errors that never echo a path or body. |
| `src/cli.ts`, `src/commands/` | `npm run evaluate` (hand-entered trade or `--offers` from the reader's latest snapshot), `npm run review`, `npm run backtest` (which also saves the track record that `evaluate` prints), `npm run prices` (the league price study). |
| `scripts/dev/check_private.py` | Private-identity guard used by the pre-commit and commit-msg hooks and CI, for contents, file names and commit messages. In a linked worktree it also reads the main checkout's config. |

Setup and credential handling for the reader: [sleeper-reader.md](sleeper-reader.md).
The recommendation output contract: [product/v0-incoming-trade-evaluation.md](product/v0-incoming-trade-evaluation.md).

## Data flow

1. Python resolves the config directory before loading the account and keeps
   that location for the entire read. It resolves the user's roster and reads
   pending offers with a fixed query. The session lives in a dedicated macOS
   Keychain item and never appears in arguments, logs, errors, fixtures or
   snapshots. Public reads for labels and ownership carry no session.
2. The reader selects allowed fields once. It verifies the config directory's
   identity and holds open directory descriptors for publication and cleanup.
   Under a nonblocking lock it checks the previous report's scope and retrieval
   time. If latest is missing, it verifies any remaining reports belong to
   the same league, user and roster before starting a new baseline.
   It refuses older reads and checks the size of the JSON including changes.
   It then tightens permissions and atomically replaces each file in order,
   history then latest, checking the directory and lock before each replacement.
   Replacing latest commits the report. The CLI renders it even if the final
   location check or cleanup raises a warning. A capped read leaves
   missing offers uncertain. Even a complete read cannot establish execution.
3. `evaluate --offers` reads `sleeper/latest.json` beside the selected config
   (default `.local/sleeper/latest.json`). It checks league, user and current
   roster, skips malformed rows and withholds decisions for duplicate IDs.
   `observedAt` records proposal creation when available. `retrievedAt`
   determines freshness. See [snapshot compatibility](sleeper-reader.md#saved-snapshots).
4. TypeScript obtains public facts and prices separately. It verifies current
   ownership and displays the market verdict with its track record. Manual
   trades and backtests work without a reader installation or session.
5. `evaluate` records a decision on request, for an observed offer or a
   hand-entered trade, through one path (`src/commands/record-decision.ts`).
   Both need verified ownership. A hand-entered record is marked as such,
   holds no offer observation and is keyed to its local decision date. `review`
   grades each record a number of days after it, or all of them at the end of
   one date.
6. `evaluate --json` returns the same evaluation as one document
   (`src/analysis/trade-answer.ts`). Only in this mode does it read weekly
   matchups, once per run, and compare the best starting lineup before and
   after, on this season's scored weeks or last season's until there are four.
   The verdict still follows market value alone. A fact that cannot be
   established reads as unavailable or withheld, unreadable offer rows are
   listed as problems, and unreadable matchups leave the rest of the answer
   intact. It also reads `league-prices.json` once and adds `leaguePrice` to
   each answer. Factors are used only when the saved test passed. A missing or
   rejected file, or an asset with no category or market value, reads as
   unavailable with the reason; a test that showed no difference reads as
   generic. The model stops log factors at -0.7 and 0.7. The study saves which
   categories stopped there, since scaling hides it, and the answer names
   those in the trade. Caveats also name categories with too few trades to
   fit, say how the market total prices an unsettled pick, and give the age of
   values too old for a verdict.
   `recorded` reports the journal result; a failed save keeps the answers and
   exits 1. The answer is stored when the record is first saved, and `already`
   leaves the earlier record unchanged.

## Not yet verified live

**Recon before the playoffs.** `npm run recon` has only run on a live league
after its bracket was posted. The path before that projects a seed and an
opponent from the standings and the final week's scores.
`src/commands/recon-replay.test.ts` replays it over two leagues:

- a synthetic one (`tests/fixtures/recon-pre-bracket.example.json`);
- a generated one (`tests/fixtures/recon-seeding.example.json`, made by
  `tests/seeding/generate_seeding.py`), where points for settle several tied
  records and the final week changes the order. For all 12 rosters, recon must
  name the known first-round opponent or a missed playoffs, both during the
  final week and after it.

Only the shape of the second one's standings follows a real season. Its scores,
records, IDs and season are invented, and `scripts/dev/check_fixture.py` fails
if any of them matches the real data. That data is untracked, so the check runs
in the pre-commit hook when the fixture changes, not in CI. Replayed locally
from the same untracked data, recon named the real first-round opponents too.

That shows the seeding is right. It does not show what Sleeper sends at that
moment, because Sleeper serves only the final state of a past season. That part
is pending until the 2027 regular season. The projection starts in its final
week, week 14 when the playoffs start in week 15. Check:

- what `winners_bracket` holds before the playoffs: an empty list, a list of
  games with no teams, or something else. Recon projects only on an empty list,
  and declines on the second.
- that the league still reads `in_season`, and that the NFL state's `week` and
  `leg` both name the week being played.
- that roster records leave out the week in progress until it is final, so its
  scores are not counted twice.

## Data boundaries

| Boundary | Examples | Authority | Lifecycle |
| --- | --- | --- | --- |
| League truth | rosters, scoring, transactions, picks | Sleeper | synchronized snapshots |
| External evidence | rankings, news, injuries, market values | cited sources | fetched when needed; expires |
| Derived analysis | contender status, comparable trades, player risk | Dynasty GM | recalculated; must stay explainable |
| Personal knowledge | goals, preferences, decision journal | the user | editable, versioned |

- Every mutable value carries `observedAt` (when the source says it was current)
  and `retrievedAt` (when we obtained it), so stale evidence is detectable.
- No market claim, injury claim, or recommendation is stored without a source
  or an explicit "user preference" declaration. Model output is not evidence.
- TypeScript reads are unauthenticated GETs through `src/net.ts` to public
  Sleeper endpoints, the DynastyProcess commit list on `api.github.com`, and
  files at a pinned commit on `raw.githubusercontent.com`. It never reads or
  sends the reader's session.
- The value cache, track record and inbox use the selected config's directory.
  Both commands resolve directory links before interpreting a following `..`.
  Value files are cached by default in git-ignored `.local/values/` (files at a commit
  forever, the commit index for a day; a download that fails to parse is not
  cached). They are never committed.
- The track-record summary is saved by `npm run backtest` beside the league
  config and the value cache (by default git-ignored
  `.local/track-record.json`), with file mode 0600. It
  stores a hash of the league ID (never the ID), the value format, the
  thresholds it was measured with, and tallies by margin band. It holds
  counts, so it is never committed. `evaluate` treats it as missing unless it
  matches this league, this value format and today's thresholds, and as stale
  after 30 days.
- `npm run prices` saves `league-prices.json` in the same place, with the same
  mode, scope hash, format check and 30-day limit. It holds trade counts and
  factors, so it is never committed. A file whose pass does not follow from
  its own numbers loads as missing.
- The decision journal is filed by league ID. `review` (`src/commands/review.ts`)
  follows Sleeper's previous-league links to find decisions from earlier seasons,
  and names leaguemates from that season's league users and rosters.
- Trade talks sit beside the journal, in one folder per league and account.
  `src/analysis/talk-log.ts` stores one immutable file per round, correction or
  retraction, and `src/analysis/talks.ts` groups them into talks when read. An
  unreadable talk file is skipped and reported, and it blocks anything new in that
  season's log but never a decision. Talks never enter a verdict or a price
  ([ADR 0006](adr/0006-talks-in-the-private-journal.md)).
- `src/commands/load-history.ts` reads talks and decisions from every season once
  per `evaluate`, and `src/analysis/history.ts` matches them to each trade. What
  cannot be read is left out and reported, and never stops an answer.
  `history` is removed before an answer is stored with a decision.
- The decision journal is opt-in and owner-private: under
  `$XDG_STATE_HOME/dynasty-gm/journal/` (or `DYNASTY_GM_JOURNAL_DIR`, absolute
  only), outside any Git repository, directories 0700 and files 0600,
  symbolic links refused, one folder per league scope. Records are immutable:
  a repeat is reported as already recorded and a different reason is refused.
- Verdicts are withheld when evidence is stale or incomplete: observed offers
  over 24 hours old, unverified ownership or pick rights, unpriced assets,
  unverified roster capacity, or a trade that puts the roster over its active
  limit or further over it. A pick class priced only as a whole round is tested
  from 0 to the highest quote in its round, and both ends must agree. A withheld verdict prints no track record.
- The verdict follows market value alone. An adjustment or forecast enters it
  only if its paired interval against market value alone is entirely above
  zero; none does. A settled pick slot identifies the asset and is outside
  that rule ([ADR 0003](adr/0003-verdict-follows-market-value.md)).
- The backtest scores each trade with the newest value snapshot published
  before it; pick tiers are used only where known at trade time. Published
  results are league-wide rates only, with no trade, manager, or exact count.
- League history is structured data (trades, snapshots, settings,
  transactions), kept separate from interpretations; any semantic index is
  derived, never the source of truth
  ([ADR 0002](adr/0002-structured-history-not-vector-memory.md)).

## Domain model

```text
League
├── LeagueSettings (rules and scoring)
├── Manager ── manages a roster, observed as ── RosterSnapshot ── contains ── Asset
├── Trade ── contains ── TradeSide (one per roster) ── sends ── AssetTransfer ── moves ── Asset
└── HistoricalTransaction

Evidence ── supports / contradicts ── Assessment ── informs ── Recommendation
```

- Ground truth: League, LeagueSettings, Manager, Player and DraftPick
  identity, RosterSnapshot, Trade/TradeSide, Evidence metadata.
- Derived: Assessment and Recommendation. Each records evidence, assumptions,
  confidence, and `asOf`, and never replaces the factual record.
- Roster slots, not managers, are the stable identity: draft picks are keyed by
  season, round, and original roster; trade sides are rosters (two or more),
  and every asset names its receiving roster.
- History and proposal validation use `indexTradeSides` to require distinct
  participants and transfers between different participating rosters. History
  supports multiple sides. The reader reports multi-team proposals. Evaluation
  is limited to two-party offers involving the configured roster, with
  explicit matching give/get directions. Consent, current ownership and
  eligibility remain separate checks.

## Key decisions and constraints

- The reader migration is closed. League inventory and other TypeScript work
  can proceed independently of the optional Python command.
- Node 24 runs erasable TypeScript directly with `.ts` import specifiers.
  `tsc` checks types and Zod validates external responses. Tests use
  `node:test`, with ESLint and Prettier in `npm run check`.
- Known intentional divergences of `src/config.ts` from `config.py` are pinned
  in `src/config.test.ts` (stricter handling of non-string manager names,
  invalid JSON extensions, and Unicode-version lowercasing differences).
- Keep real league data under git-ignored `.local/` or outside Git. The
  repository ignores reader artifacts in relocated inboxes. CI's
  `private-identity` job scans the tree, file names, commit messages and full history against a secret denylist.

## Build, test, run

```bash
git config core.hooksPath .githooks            # once per clone (needs gitleaks)
mkdir -p .local && cp league.example.json .local/league.json
python3 -m unittest discover -s tests/sleeper -t tests/sleeper
npm ci && npm run check && npm audit --audit-level=high
npm run evaluate -- --help                     # also: npm run review, npm run backtest, npm run prices
```

Both test commands cover [the reviewed v1 corpus](../tests/parity/reader/v1/).
`test_reader_contract.py` drives the real CLI with synthetic routes and checks
JSON output, history, latest and failure preservation. `src/offer-review.test.ts`
and `src/cli.test.ts` independently consume those files through parsing,
evaluation and recording. Neither suite needs the other runtime to generate
its expected results.

### Playoff recon

The recon CLI reads the public winners bracket, league settings, and rosters
through the same constrained, unauthenticated client. Public league users
provide optional roster labels. Generic weekly matchup data does not establish
a playoff opponent. If the bracket is empty, the CLI projects the standard
eight-team first round using record and points for. Live scoring applies only when NFL state confirms
the final regular-season week, every roster is one result short, and every
roster appears once in complete two-team matchups. It declines unresolved
ties and unsupported league settings. The native
bracket overrides a projection and does not independently establish seeds.
A listed matchup is called confirmed only when the league is complete, or
every roster in the league is present with results covering the whole regular
season and the playoff start is a week from 2 to 18; a bracket listed earlier
is declined. An opponent the bracket lists in two games of the round is not
confirmed. Earlier losses are checked for both sides, and a slot Sleeper filled
from the loser of an earlier game, in any game up to the requested round,
counts as a loss that a later win does not undo: two sides that have lost
make a consolation game, and a pairing of one that has with one that has not
is declined. A slot source that is not a match number, or sits in a game with
no readable round, is declined, never read as a loss. Output always shows the roster number, with the team name beside it
when there is one. The game for first place is the championship; other placement games
are declined, not confirmed.

### Offline full-PPR lineup and evidence review

- `npm run redraft -- <snapshot.json>` is independent of the dynasty trade engine.
  Its explicit snapshot specifies full PPR, the week's already league-scored
  projections, their publication/observation cutoff as applicable, per-player eligibility,
  and open/locked status. It does not transform a half-PPR, TE-premium, or custom
  projection into full PPR. Do not combine frozen pregame estimates with partial
  live scores. There is no ESPN or projection-source connector in this command.
- The optimizer selects the fullest legal assignment, then the most points, by
  slot-mask dynamic programming (at most 12 slots and 64 candidates). It holds locked starters in place, cannot
  start a player twice, and withholds its call when a material input is unknown,
  when no slot can be filled, or when the fullest lineup projects below the
  current one. A slot no available player is left for stays empty, is named in
  the output and counts as zero.
  It recommends a lineup and never writes one.
- `npm run learn -- <review.json>` evaluates a fixed baseline/candidate pair
  against the same matured observation for each distinct event. Dynasty market
  and redraft PPR use separate 90- and 28-day review horizons. Market direction
  is not fantasy production and neither horizon is a claim about actual traded
  roster outcomes. Unknown, immature, ties, and abstentions stay visible;
  reports retain the common-cases denominator and count improvements and regressions.
  On 30 or more paired calls the report gives two separate quantities: the
  observed difference in hit rate, with no interval, and the share of changed
  calls the candidate got right, with an exact 95% interval compared against an
  even split. The conclusion is drawn from the unrounded bounds. Timestamps
  finer than a millisecond are refused, since cutting them could move evidence
  back across a cutoff.
  Run examples use synthetic data.
- The reviewer is not a training, provenance, or storage service. The caller
  must actually freeze decisions before outcomes, use independent evidence,
  group inverse or duplicate events, and keep time-ordered held-out data separate.
  Nothing is promoted automatically. Before revising a default, compare coverage
  and performance on later data with a preregistered metric and review the change.

## Agent tooling
- `CLAUDE.md` imports `AGENTS.md`, so Claude Code and other agents read the same rules.
- `.claude/settings.json` (shared) is a copy of the maintainer's own Claude settings. It allows normal git, GitHub and npm commands, denies `git reset --hard`, `git clean -f` and reads of env and key files, and asks before force-pushes and force-adds. It does not block reads of real league data in `.local/`; `AGENTS.md` still keeps that data out of Git. Its hooks and status line call scripts in the maintainer's home folder that other machines will not have. Personal overrides go in the git-ignored `.claude/settings.local.json`.
- In Codex, `Stop` runs `.claude/hooks/stop-checks.sh` on what the branch changed: the reader's unit tests for Python; `tsc`, ESLint, Prettier and the full test suite for TypeScript. A failure goes back to the agent once. If it still fails on the next stop, or a check was skipped, the user sees a warning. Checks that need Python 3.10+ or Node 24 are skipped with a message when that version is missing. Claude no longer runs it, so run `npm run check` and the Python suite before committing.
