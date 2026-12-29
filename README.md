# Dynasty GM

[![ci](https://github.com/michaelportale/dynasty-gm/actions/workflows/ci.yml/badge.svg)](https://github.com/michaelportale/dynasty-gm/actions/workflows/ci.yml)
[![guardrails](https://github.com/michaelportale/dynasty-gm/actions/workflows/guardrails.yml/badge.svg)](https://github.com/michaelportale/dynasty-gm/actions/workflows/guardrails.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A read-only trade evaluator for a [Sleeper](https://sleeper.com) dynasty
fantasy football league, built around one question: **should I accept this
trade?** It reads pending offers, scores each side with public market values,
and gives a verdict with its reasons, its assumptions, and how often past
calls of that size matched the later market. Player age and roster need are
shown, not counted. It never makes moves; "no move" is a valid answer.

Why it exists, beyond my own league: it is a small, complete example of
building on a platform you do not control, with the data treated carefully.

- **External API client with an allowlist.** All network access goes through
  one module per language to a fixed set of read-only endpoints; redirects are
  refused, responses are size-capped and schema-validated, and there is no
  generic query passthrough.
- **Privacy boundary enforced in code and CI.** Real league identity lives only
  in a git-ignored config. A pre-commit hook blocks it from commits, and CI
  scans the tree and full history for it, failing closed when the denylist is
  missing (fork PRs, which get no secrets, skip with a logged notice). Fixtures
  are synthetic.
- **No-lookahead backtest.** Each historical trade is scored only with values
  published before it happened, and a test checks that nothing recorded later
  can change its score.
- **Honest negative result.** None of the model's adjustments beat plain
  market value. That is reported below rather than tuned away, and the verdict
  now follows market value alone.

What exists today is a deterministic value model and its backtest; the
longer-term goal is an evidence-driven AI general manager.

## Problem

I play in a dynasty league that has completed several hundred trades over
several seasons. Offers arrive constantly and my read on them was gut feel. I
wanted a consistent first pass on every offer: who wins on value, whether it
fits my roster, and how much to trust the answer.

## Approach

1. **Read the offers.** An optional, off-by-default, read-only Python reader
   pulls my pending trade proposals from Sleeper and saves a private,
   timestamped snapshot ([example](#example) below). Offers can also be
   entered by hand.
2. **Score each side.** For the roster being advised, the verdict is market
   value: what you get against what you give, with a draft pick priced at its
   slot when that slot is already settled. A settled pick is priced at the
   league's own slots in its third of the round, looked up by overall pick
   number when the league has a different number of teams from the source's
   slot grid. The verdict and the price scenarios use the same price.

   - **Value delta.** Market values for players and picks come from
     [DynastyProcess](https://github.com/dynastyprocess/data) open data
     (GPL-3.0), which is built from FantasyPros expert consensus rankings.
     Files are downloaded on first use and cached in the git-ignored
     `.local/values/`; nothing from the source is committed here. The 1QB or
     superflex column is chosen from the league's roster slots.
   - **Dynasty age curve, shown and not counted.** A player at or past his
     position's decline age (RB 26, WR 29, TE 30, QB 32) would count 5% less
     per year, capped at 25%. The backtest did not support it.
   - **Positional need, shown and not counted.** Your starters at each
     position are ranked against the league's by summed value. Bottom third:
     that position would count 10% more. Top third: 10% less. It has never
     been tested.
   - Both appear in the report under "Not counted (unproven)", with the
     margin they would have given.
   - **Pick tiers.** Current proposals use a verified draft order where it fixes a tier. For unresolved rights, the report shows the available early, middle and late prices and the resulting directions. A pick is identified by year, round and original roster.
3. **Verify the decision.** Confirm each sender owns every asset, then check each asset is only spent once. Market margins of 7% and 20% define lean and strong calls. The live report withholds a directional verdict when ownership, terms, material prices, or the cost of fitting the package are unresolved. An explicitly hypothetical package can still be inspected.
4. **Show the track record.** Under a verdict the report prints how often completed trades in this league at that size of margin matched the later market, with a 95% interval. This is agreement with the same price source later, not fantasy points.

The parameters were set up front from common dynasty heuristics. They were
not tuned against the backtest below.

```bash
npm run evaluate -- --give "Player A, 2027 1st" --get "Player B"
npm run evaluate -- --offers     # every offer in the reader's latest snapshot
npm run backtest
```

Run `npm run backtest` to produce the track record that `npm run evaluate`
prints under a verdict. It is saved beside the league config (by default the
git-ignored `.local/` folder) and is treated as out of date after 30 days.

### Review an offer

Run the Python reader to refresh pending proposals, then use these commands. Replace the sample IDs and names with the ones in your private report.

| Question | Command |
| --- | --- |
| Which incoming offers spend the same player or original pick? | `npm run evaluate -- --offers` |
| Can a program or agent read the answer? | `npm run --silent evaluate -- --offers --json` (also with `--offer` or `--give`/`--get`) |
| Which alternatives would accepting one offer rule out? | `npm run evaluate -- --offer 42` |
| Which lineup slot changes if I release a player to fit the deal? | `npm run evaluate -- --offer 42 --cut "Player C"` |
| Where does a speculative offer flip? | `npm run evaluate -- --hypothetical --with 4 --give "Player A" --get "2027 1st from roster 2"` |
| How do I record my own decision? | `npm run evaluate -- --offers --record 42 --decision pass --reason "Keep my WR depth"` |
| How do I record a trade that was only discussed? | `npm run evaluate -- --give "Player A" --get "Player B" --decision pass --reason "Too early"` |
| What happened after the same 30 days for each decision? | `npm run review -- --days 30` |
| Where did every decision stand at the end of the season? | `npm run review -- --until 2031-01-05` |
| How do I save what was said in a trade talk? | `node src/cli.ts talk --with "Manager B" --give "Player A" --get "Player B" --them cool --them-said "wants a 1st"` |
| What have we talked about before? | `node src/cli.ts talks` (narrow it with `--with`, `--player` or `--open`) |
| Who is my playoff opponent? | `npm run recon` (round 1; pass `-- --round 2` for a later round) |
| What is the strongest legal redraft lineup in this full-PPR snapshot? | `npm run redraft -- tests/fixtures/redraft-ppr.example.json` |
| Did a candidate improve on the same frozen decisions as the baseline? | `npm run learn -- tests/fixtures/decision-review.example.json` |
| Try all three workflows without provider accounts | `mkdir -p .local && npm run demo -- .local/preview.html` (choose a new filename, then open it locally; `.local/` is ignored by git and the format check) |
| How did trading for a pick work out, separately from selecting the rookie? | `npm run backtest -- --pick-history` |
| Does this league pay differently from the market by position or pick round? | `npm run prices` |

`--json` prints one document. Each answer holds current ownership, the market totals and verdict (or `withheld`), the change in best-lineup weekly points, matching past talks and decisions, caveats and the text report. A handled error prints `{"version":1,"error":"..."}` and exits 1. `recorded` is null when no recording was asked for, `{"status":"saved"}` or `{"status":"already"}` with the record `id`, or `{"status":"failed"}` with a `reason`; a failure keeps the answers and exits 1. The answer is stored when the record is first saved, and `already` leaves the earlier record unchanged. An `{ error }` document has no `recorded` field. Weekly points never move the verdict. Optional `ruleNotes` in the league config, such as `[{"season": 2031, "note": "..."}]`, become caveats when their season is the league's season or later. Past points are not rescored.

`npm run prices` tests one league price per position and pick round against the newest 30% of completed trades. Its rule was fixed before any real run ([ADR 0005](docs/adr/0005-league-price-rule.md)). A failure means a premium was not shown, not that there is none: the test is strict and misses most real premiums. The factors are used only after a pass, and they never move the verdict. The output and the saved file are private.

For an unranked player, enter `player:<Sleeper ID>`. In `evaluate`, with a known counterparty, a pick written without an origin denotes that team's original pick. In `talk` it is the one such pick that side holds today, and is otherwise kept as said. Include `from roster <ID>` for an acquired right. Multiple active cuts can be supplied as a comma-separated list. The report includes their foregone market value and shows the projected roster membership. Slot coverage uses listed positions, with kickers from the same source's player ID file and team defenses from their Sleeper abbreviation, and assumes incoming players are active. An over-limit trade can go through, but lineup edits and free-agent adds can be locked until the roster fits. The verdict is withheld only when the trade itself adds to the overage. [Sleeper’s roster rules](https://support.sleeper.com/en/articles/3956140-can-a-team-go-over-the-roster-limit)

The offer comparison checks other consenters and treats snapshots over 24 hours old as stale. It identifies real, observed alternatives; offers can change immediately after a snapshot. Outgoing and already-consented proposals are shown for context. Unknown FAAB terms require a manual check in Sleeper. The sensitivity report shows the net value missing assets must add to reach parity and varies only supported draft prices. A class the source prices only by round is tested from 0 to the highest quote in that round. Its points are model units, not FAAB dollars.

Recording `accept`, `pass`, or `hold` saves a private receipt with terms, alternatives, reason, roster context, and the dated market baseline. Each receipt distinguishes the offer creation time supplied by Sleeper, when available, from the time the reader retrieved the offer. Recording a decision is local. The default directory is `$XDG_STATE_HOME/dynasty-gm/journal` or `~/.local/state/dynasty-gm/journal`. Override it with an absolute `DYNASTY_GM_JOURNAL_DIR` outside Git. Equal-horizon reviews use archived prices available by the cutoff and report immature or unavailable outcomes. They include decisions saved under earlier seasons' league IDs, show names where Sleeper and the value source have them, and print as one JSON document with `--json`. A pick is graded until its rookie draft starts, and only when early, middle and late prices give the same grade. Before April, a draft that Sleeper does not show yet is assumed not to have started, and the row says so. To review a saved roster without refreshing its current owner, pass `--roster <ID>` along with the same league and account configuration. The comparison measures market movement and leaves actual execution unknown.

`talk` saves one round of a negotiation that may never become an offer: the package, how warm each side was, and what was said. Rounds with the same leaguemate within 30 days of each other form one talk until one ends it. A talk carries on when the league gets a new ID. Rounds are private files beside the decision journal, with the same protections. Nothing is overwritten: `--corrects` and `--retract` add to the log. What a leaguemate said or felt is the manager's report, and it never affects a verdict or a price. `evaluate` brings up past talks and decisions with the same leaguemate, or about the same player or exact pick, on its own.

A trade with no offer in the snapshot is recorded with `--decision` and `--reason` beside `--give` and `--get`; `--with` and `--cut` work as usual and `--hypothetical` is refused. It is saved only when current ownership is verified, under `manual-<YYYY-MM-DD>` (the decision date in this machine's time zone) and marked as hand-entered, with no offer observation. The same trade, decision and reason on the same day is already recorded; a later day is a new record. With `--json`, either kind of record also stores the printed answer, without its past talks and decisions.

`review --until <YYYY-MM-DD>` grades every decision at 23:59:59.999Z on that date instead of a number of days after each one. It cannot be combined with `--days`. Rows are immature until that moment passes, and a decision made after it stays immature.

Historical pick attribution shows acquisition cost, the last supported quote by selection (or the labeled draft-start proxy), and the selected player's later movement. The report identifies missing dates, uncertain draft identity, and incomplete companion-asset comparisons. Draft execution times can be unavailable in Sleeper's history.

### Evaluator example

Rendered from the synthetic test fixtures (a six-team league of invented
players):

```text
Proposed trade
Package: verified.
You give                                 market
  Bravo Catcher (WR, 25.0)                6,000  surplus -10% (not counted)
You get
  Alpha Runner (RB, 23.4)                 8,000  need +10% (not counted)
  2027 Mid 1st                            2,027

Shape:
  You give 1 asset: picks 0% of value, average player age 25.0, largest asset 100% of the side.
  You get 2 assets: picks 20% of value, average player age 23.4, largest asset 80% of the side.

Verdict: Strong accept (+40% at market value)
Track record: none yet. Run `npm run backtest` to produce one.
The displayed margin and strength use the baseline pick prices.
Why:
  - Value: you get 10,027 and give 6,000 at market (+4,027).
Not counted (unproven):
  - Need: your RB starters rank 4 of 6; a need adjustment would count RB 10% more. Never tested.
  - Surplus: your WR starters rank 1 of 6; a need adjustment would count WR 10% less. Never tested.
  - With these counted the margin would be +50% (Strong accept).
Check the news first: these values are 6 days old and carry no injury or news input.
Assumptions:
  - Values are market consensus as of 2026-11-13 (1QB), not a projection.
  - 2027 1st: draft slot unknown, valued as a mid-round pick.
Price sensitivity:
  - Price sensitivity uses market value.
  - 2027 round 1 original roster 2 scenario points (received / sent): early 4,613 / 0, mid 2,027 / 0, late 1,001 / 0.
  - Known market points received 8,000, sent 6,000.
  - Known received value leads by 2,000 market points. The uncertain assets are also received, so the sides cannot tie at a nonnegative price.
  - Known values already meet the accept-lean threshold.
  - Player quote date 2026-11-13.
  - Pick quote date 2026-11-13.
  - Each unique draft right shares one tier across the package. Different rights vary independently across the quoted tiers because order can differ by round.
  - With a quoted early tier, market totals are 12,613 received and 6,000 sent (Strong accept).
  - With a quoted mid tier, market totals are 10,027 received and 6,000 sent (Strong accept).
  - With a quoted late tier, market totals are 9,001 received and 6,000 sent (Strong accept).
  - Across 3 quoted tier combinations, the market received-minus-sent gap ranges from 3,001 to 6,613.
  - All evaluated tier combinations favor the same result (accept).
Roster consequences:
Eligibility uses listed positions only. These assignments illustrate coverage; Sleeper dual designations and game-day availability are unverified. Incoming players count as active.
Hold active: 1/6.
Hold coverage: QB #1 = unfilled, RB #1 = unfilled, WR #1 = Bravo Catcher, TE #1 = unfilled, FLEX #1 = unfilled.
Hold without Bravo Catcher: WR #1 = unfilled (slots without verified cover: QB #1, RB #1, WR #1, TE #1, FLEX #1).
Offer active: 1/6.
Offer loses modeled hold coverage at WR #1.
Offer coverage: QB #1 = unfilled, RB #1 = Alpha Runner, WR #1 = unfilled, TE #1 = unfilled, FLEX #1 = unfilled.
Offer without Alpha Runner: RB #1 = unfilled (slots without verified cover: QB #1, RB #1, WR #1, TE #1, FLEX #1).
Values: DynastyProcess open data (github.com/dynastyprocess/data, GPL-3.0), built from FantasyPros expert consensus rankings.
```

## Results

**Headline: nothing I tried beats plain market value.** On the trades I
could score, market value alone favors the side that is ahead today 61% of the
time (95% interval 55% to 66%). The age curve and pick tiers land within
noise of that, and so did the two extra signals I tested. So the verdict
follows market value alone; a settled pick slot is kept only because it
identifies the asset. Judged only on trades at least 18 months old, the
evaluator's calls match the later market 56% of the time (49% to 64%), which
is not distinguishable from a coin flip.

I replayed every completed trade in my league, several hundred across several
seasons. Each trade was scored with the last values published before it
happened, then checked against the 18 December 2026 values: is the side that
was favored then the side that is ahead today? Every row below is scored on
the same set of trades with the same definition of "ahead today". Every row
after the first adds one signal to market value alone, except the last, which
adds two.

| Variant | Calls (margin of 7% or more) | All scored trades | Against market value: difference |
| --- | --- | --- | --- |
| Market value alone | 62% (56% to 67%) | 61% (55% to 66%) | baseline |
| + age curve (tested, not used) | 61% (55% to 67%) | 61% (55% to 66%) | -2.3 to +1.6 points |
| **Evaluator: market value + settled pick tiers** | 61% (55% to 67%) | 60% (54% to 65%) | -2.9 to +1.6 points |
| + four-week momentum (tested, not used) | 64% (58% to 69%) | 64% (58% to 69%) | -0.4 to +5.7 points |
| + package discount (tested, not used) | 58% (52% to 64%) | 58% (53% to 64%) | -4.9 to -0.4 points |
| + age curve and pick tiers (tested, not used) | 61% (55% to 67%) | 60% (54% to 65%) | -3.7 to +2.4 points |

These figures, and the two tables below, are from the run of 20 December 2026.

How to read it:

- **Calls** are trades where that variant leaned one way by 7% or more. **All
  scored trades** takes whichever side it favored at all; a variant that
  scores a trade as an exact tie has no favored side and is left out of that
  row.
- **Difference** is a 95% interval on the change in hit rate against market
  value alone over all scored trades, in percentage points. I set the rule
  before running it: a signal is kept only if that interval is entirely above
  zero. None is.
- Percentages are rounded; intervals are Wilson intervals.

What each signal did:

- **Age curve:** changed the favored side in a handful of trades, slightly more
  often for the worse than the better. It is no longer applied. The report
  shows it under "Not counted", with the margin it would have given.
- **Pick tiers:** a pick's third of the round (early, mid, late) is used only
  where it was already settled when the trade happened: a pick in that
  season's rookie draft, traded after the previous season ended. That covers
  about one in six picks in scored trades. The tier comes from the previous
  season's playoff finish, never from the draft that later took place, and a
  test checks that nothing recorded after a trade can change its score. As a
  sanity check on the rule itself, it names the tier each roster actually
  drafted in for every slot of the drafts it could check. It still did
  not help: it lost slightly more trades than it gained. It stays in the
  price because it says which pick is being traded, not because it passed.
- **Four-week momentum** (carry each player's last four weeks of value change
  forward once): the best row, gaining about twice as many trades as it lost, but the interval still
  includes zero, so by the rule it is not used. It is the one worth retesting
  with more trades.
- **Package discount** (when one side gets more pieces, its extra, least
  valuable ones count half): made things worse, losing about five trades for
  each one gained, and its interval is entirely below zero. Not used.

Evaluator calls by time since the trade (the market value and settled pick
tiers row):

| Trade happened | Favored side is ahead today (95% interval) |
| --- | --- |
| Under 6 months ago | 76% (59% to 87%) |
| 6 to 18 months ago | 67% (55% to 77%) |
| Over 18 months ago | 56% (49% to 64%) |

### How the track record beside a verdict is measured

Written down before this breakdown was first run on real trades:

- **Outcome:** unchanged. The side favored at trade time is the side ahead at
  today's values; a used pick counts as the player drafted.
- **Population:** completed two-team trades without FAAB worth at least 500 in
  total market value. Both managers accepted these trades, so the rates may
  not carry over to offers that were declined.
- **Bands:** the size of the margin at trade time: under 7%, 7% up to 20%,
  20% or more. These are the evaluator's existing thresholds and were not
  tuned.
- **Primary horizon:** trades at least 18 months old (548 days). The any-age
  figure is secondary and is flattered by slow-moving prices.
- **Minimum:** a rate is reported only for a cell with at least 30 trades.
- **Coin flip:** a verdict's record is called not distinguishable from a coin
  flip when its 18-month interval reaches 50%. The any-age rate is never
  judged this way, because slow-moving prices flatter it.
  The warning sits directly under the 18-month rate and says to read the
  verdict as the price gap today, not as a forecast.
- **Rule for adjustments:** unchanged. An adjustment or forecast on top of the
  price source enters the verdict only if its paired interval against market
  value alone is entirely above zero. None does.
- **Not covered by that rule:** which price an asset is looked up at. A pick
  whose slot is already settled is priced at that slot. That row did not beat
  market value alone (see the table above); it is kept because it identifies
  the asset, not because it passed.

| Margin at trade time | 18 or more months old | Any age |
| --- | --- | --- |
| Under 7% | too few trades | 48% (32% to 65%) |
| 7% to 20% | 57% (41% to 72%) | 60% (47% to 72%) |
| 20% or more | 56% (48% to 64%) | 62% (55% to 68%) |

What else this does and does not show:

- Agreement fades with time: 76% for trades in the last six months, 56% for
  trades more than 18 months old, where the interval reaches a coin flip.
  Recent trades are easy because values barely move in a few months.
- A bigger margin is not a surer call. At 18 months, calls at a 20% or more
  margin matched the later market about as often as calls at 7% to 20%, and
  both intervals reach a coin flip. Under 7% has too few old trades to
  judge.
- Positional need is not in the backtest. Sleeper does not serve past rosters,
  and scoring old trades against today's rosters would leak the future.
- About a quarter of trades were not scored: those worth under 500 in total
  value at trade time, those that included FAAB, and three-team trades. Which trades are scored is
  decided by market value alone, so it is the same set for every row.

How the backtest values things: at trade time, the newest DynastyProcess
snapshot published before the trade (its roughly weekly commit history is the
record). A pick without a settled tier is a round-average or mid-round pick;
a pick with one is priced at that league's slots, as the verdict prices it.
Today, a pick that has been used counts as the player drafted with it. Run it
with `npm run backtest`.

## Limits

- **Market against market.** "Ahead today" means worth more at today's
  consensus values. It is not fantasy points, wins, or titles.
- **One value source.** Weekly expert consensus for standard 1QB or superflex
  leagues. League scoring is not modeled, and there is no injury or news input.
- **Price coverage.** The historical benchmark uses its original zero-fill scoring rules. The current proposal report exposes an unpriced component and withholds unsupported verdicts. It shows supported pick scenarios and labels horizon extrapolations.
- **Kickers and team defenses have no price.** The value source lists neither.
  A trade that includes one shows it as unpriced and gets no verdict, because
  counting it as zero would be a guess. Owning one does not affect a verdict.
  The historical benchmark counts them as zero, like any unlisted asset.
- **Positional need and age are shown, not counted.** Need uses current
  rosters only, counts a FLEX slot toward both RB and WR, and has never been
  tested. The age curve was tested and did not beat market value.
- **No package adjustment.** Two lesser players for one better one are simply
  added up. The one adjustment I tested made the backtest worse.
- **The model does not beat its own input.** See Results: no adjustment has
  shown an edge over market value, so none moves the verdict.
- **The track record is market agreement.** The rate under a verdict says how
  often a call of that size matched the same price source later. It comes
  from trades both managers accepted, in one league.
- **One league, in sample.** These numbers describe my league's history. They
  are not evidence the evaluator would do as well elsewhere.

## Next

- Use the agent guide on every offer received or considered through the 2027
  rookie draft. Version one passes if it states no wrong facts and I would
  still choose to use it.
- Set the 7% and 20% thresholds on one part of the history and test them on
  the rest. They are untuned today.
- Judge outcomes by fantasy points scored, not only by later market value.
- Rebuild past rosters from the transaction log so positional need can be
  backtested.
- Retest four-week momentum once there are enough trades to tell it from
  noise.
- Build league inventory in TypeScript using public reads and structured
  observations. This work can proceed independently of the reader.
- Add a model-written explanation of the deterministic score using the
  [V0 output contract](docs/product/v0-incoming-trade-evaluation.md).

## Status

- **Read-only Sleeper offer reader** (Python 3.10+, standard library only, no
  dependencies). It finds your roster from your Sleeper user ID, pulls
  pending trade proposals, classifies each as incoming, outgoing, or awaiting
  execution, decodes player names and original pick owners, flags ownership
  conflicts and unresolved FAAB, and saves private timestamped snapshots with a
  change summary between checks. It runs without Node.
- **Trade evaluator, backtest, and CLI** (TypeScript, Node 24, `zod` as the
  only runtime dependency). These commands run without Python or a Sleeper
  session. The offer inbox reads the last saved snapshot. Manual trades and
  backtests need no reader setup.
- **Answers for an agent.** `evaluate --json` returns ownership, market value,
  this league's price, weekly points and caveats as one document, and can
  record the manager's decision. [The agent guide](docs/agent-guide.md) says
  how to read and repeat it.
- Both test suites use synthetic data, fake HTTP and isolated storage. No
  test touches the network or the real Keychain.

### Example

The `offers` report, rendered from the synthetic test fixtures (managers and
IDs are fake; player names are public NFL data):

```text
Sleeper offers checked at 2026-09-17T12:00:00Z
2 incoming | 1 outgoing | 0 already consented; still proposed
Read-only snapshot; availability can change after this check.

[INCOMING] Manager A - 9000000000000000001
You give: Bucky Irving
You get:  Jacory Croskey-Merritt + Ja'Kobi Lane + Brandon Aiyuk + Manager E's 2027 round 1
Proposed: 2026-09-16T21:59:06.335000Z

[INCOMING] Manager E - 9000000000000000002
You give: Carnell Tate + Manager C's 2027 round 1 + Manager D's 2028 round 1
You get:  Christian McCaffrey
Proposed: 2026-09-16T21:04:14.202000Z

[OUTGOING] Manager B - 9000000000000000003
You give: Xavier Worthy + Manager F's 2028 round 2
You get:  Quinshon Judkins
Proposed: 2026-09-16T18:58:58.127000Z

First saved snapshot; future checks will show changes.
Note: Public player/owner data may be cached by Sleeper; this is a timestamped observation.

Saved privately: <repo>/.local/sleeper/latest.json
```

## Design

**Two independent commands.** Python owns authentication and publishes the
private v1 offer snapshot. TypeScript checks that file against the configured
account and current roster, then uses public reads for evaluation. The
evaluator never starts the reader. [ADR 0004](docs/adr/0004-reader-snapshot-boundary.md)
explains why we kept this split and closed the reader migration.

**Read-only by construction.** The reader has no accept, reject, counter,
lineup, waiver, drop, or messaging commands and no generic query flag. The
authenticated request goes only to `https://sleeper.com/graphql`; public
decoding reads go to a fixed allowlist of `api.sleeper.app` endpoints and carry
no session header. Redirects are refused, responses are size-capped, and every
upstream payload is validated before use. See
[ADR 0001](docs/adr/0001-read-only-league-integration.md).

The TypeScript evaluator never sees the session. Every request it makes goes
through one module, `src/net.ts`: unauthenticated GETs to a fixed allowlist of
public Sleeper league reads and DynastyProcess data files, with redirects
refused, responses size-capped and validated, and errors that name only the
host.

**Credentials stay in the macOS Keychain.** `connect` reads the session at a
hidden prompt and stores it in one dedicated Keychain item through
Security.framework, with access lists reset to no trusted apps. The token is
never a command-line argument, never printed, and never written to snapshots
or logs, and upstream error bodies are suppressed. The Sleeper session is not
a scoped read-only token, so the read-only boundary is enforced by this code.
The endpoint is undocumented and the reader is off unless you run `connect`.
Details: [scope and credential safety](docs/sleeper-reader.md).

**Private by default.** League and account identity live in a git-ignored
`.local/league.json`, never in source. Fixtures are synthetic. A pre-commit
hook runs `gitleaks` and a private-identity check, and CI repeats both against
the tree and the full history.

**Facts versus assessments.** League data is ground truth with `observedAt`
and `retrievedAt` timestamps; "contender" or "overpay" is a derived assessment
that must cite evidence. History is stored as structured records, not generic
memory ([ADR 0002](docs/adr/0002-structured-history-not-vector-memory.md)).
Challenging a recommendation should trigger an audit of its facts and
assumptions, not a more agreeable answer.

## Quick start

The reader needs macOS for Keychain storage and Python 3.10 or later. The
evaluator and backtest need Node 24 and no credentials.

```bash
git clone https://github.com/michaelportale/dynasty-gm.git
cd dynasty-gm
mkdir -p .local && cp league.example.json .local/league.json
# edit .local/league.json: leagueId, userId, account, optional managerNames

# Optional authenticated reader: read docs/sleeper-reader.md first
python3 scripts/sleeper_reader.py connect      # one-time, hidden prompt
python3 scripts/sleeper_reader.py offers       # check and snapshot offers
python3 scripts/sleeper_reader.py offers --json
python3 scripts/sleeper_reader.py status       # local credential check only

npm ci
npm run evaluate -- --offers                   # verdict on each saved offer
npm run evaluate -- --give "Player A, 2027 1st" --get "Player B"
npm run backtest                               # replay completed trades
npm run prices                                 # test for a league price (private output)
```

`DYNASTY_GM_CONFIG` overrides the config path. Both commands use
`sleeper/latest.json` beside that file, by default `.local/sleeper/latest.json`.
If you previously relocated the config, use the same absolute path for both
commands and run `offers` again. Existing history stays in place.
Keep each account in a separate private directory. See
[saved snapshots](docs/sleeper-reader.md#saved-snapshots).

The authenticated reader uses
your own Sleeper session against an undocumented endpoint that may change or
may not be permitted by Sleeper's terms; review those terms yourself before
using it. Its scope and limits are in [docs/sleeper-reader.md](docs/sleeper-reader.md).

In a hand-entered trade, assets are separated by commas, a pick is written
`2027 1st` (add `from roster 4` if it was originally another team's), and
players can be selected by value-source name or by Sleeper ID.

## Development

```bash
python3 -m unittest discover -s tests/sleeper -t tests/sleeper   # reader tests

npm ci                         # Node 24; pinned toolchain, lockfile committed
npm run check                  # typecheck + lint + format check + node:test
npm audit --audit-level=high

git config core.hooksPath .githooks   # gitleaks + private-identity checks on files and commit messages
```

Both test suites use the [shared v1 examples](tests/parity/reader/v1/).
Python checks the reports it publishes. TypeScript reads those reviewed
examples directly. A change to the snapshot contract needs both suites.

The hook needs [`gitleaks`](https://github.com/gitleaks/gitleaks) on your
`PATH`. CI (GitHub Actions, pinned by commit SHA) runs the Python tests; the
TypeScript typecheck, lint, format check, tests, and `npm audit`; a
private-identity scan of the tree and full history; and `gitleaks` over all
refs. Contributor and agent conventions are in [AGENTS.md](AGENTS.md).

## Repository map

```text
scripts/sleeper_reader.py   CLI: connect, status, offers
scripts/sleeper_local/      Sleeper client, offer normalization, snapshots, Keychain, config
scripts/dev/                Private-identity guard used by the hook and CI
tests/sleeper/              Reader unit tests and synthetic fixtures
tests/parity/reader/v1/     Synthetic pending inputs and reviewed snapshot examples
src/cli.ts                  CLI for evaluate, backtest, prices, and decision review
src/offer-review.ts         Snapshot parsing, direction, freshness and consent checks
src/analysis/               Trade evaluator, backtest, and the V0 evaluation contract
src/values/                 DynastyProcess value files: parsing, lookup, fetch and cache
src/sleeper/                Public Sleeper reads and completed-trade history
src/net.ts                  The only network access in TypeScript: fixed read-only allowlist
src/config.ts               TypeScript league config loader
src/domain/                 Domain types and trade structure checks
src/testing/                Synthetic fixtures for the TypeScript tests
docs/                       Architecture, changelog, ADRs, product spec, reader guide
```

## Docs

- [V0: incoming trade evaluation](docs/product/v0-incoming-trade-evaluation.md)
- [Architecture](docs/ARCHITECTURE.md): components, data boundaries, domain model
- [Changelog](docs/CHANGELOG.md)
- [Decision records](docs/adr/)
- [Sleeper reader scope and safety](docs/sleeper-reader.md)

## License

[MIT](LICENSE). Not affiliated with or endorsed by Sleeper, DynastyProcess, or
FantasyPros.

Trade values are [DynastyProcess](https://github.com/dynastyprocess/data) open
data, licensed GPL-3.0 and built from FantasyPros expert consensus rankings.
They are downloaded at run time and are not redistributed in this repository.
