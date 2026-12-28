# ADR 0005: The test a league price must pass

**Status:** Accepted, 2026-12-28

## Context

A league may pay more or less than the market for a position or a pick round. We want to show that price beside market value, but only if the league's own trades support it. This rule was written before it was run on any real trade.

The first draft passed a league price when the 95% interval of its improvement on held-out trades was entirely above zero. That was not enough. The score is the absolute log ratio of two totals, and it can shrink with no premium at all, for example by raising a category both sides hold. The old trades teach the fit that trick and the held-out trades repeat it, so more trades make a false pass more likely. In invented leagues with no premium the interval alone passed up to 35% of the time.

## Decision

- **Sample.** Completed two-team trades with no FAAB, every asset priced at trade time, both sides above zero and at least 500 in total (`MIN_TOTAL_VALUE`). Assets are priced as the verdict prices them, including a pick whose slot was settled at trade time.
- **Season format.** Values are read in the league's current format, 1QB or superflex. Each season's format is derived from that season's own lineup slots, the same way the current one is. Trades from a season whose format differs, or whose lineup is empty or unknown, are left out, because a change of format would distort quarterback prices. (Added 2026-12-28, before any real run.)
- **Duplicates.** A transaction ID counts once. Repeats are skipped before reversals are matched, so a repeated record cannot survive its own undo. (Added 2026-12-28, before any real run.)
- **Reversals.** Drop both halves when the same two rosters send exactly the same assets back within 24 hours. Halves are matched before the other filters, so an undo does not stay in the sample because its first half had FAAB. Each trade belongs to at most one pair.
- **Categories.** QB, RB, WR, TE, first-round picks, second-round picks, and picks from round three on.
- **Model.** Each category gets one factor. A trade's gap is the natural log of one side's factored value over the other's. The log factors minimize the sum of squared gaps plus 3 times the sum of squared log factors, by coordinate descent from -0.7 to 0.7 in steps of 0.01 until a full pass changes nothing.
- **Thin categories.** A category with value in fewer than 30 of the trades being fitted keeps a factor of exactly 1. A trade counts when either side includes the category. The test fit counts only its own trades, so held-out trades never influence it.
- **Test.** Order trades by completion time, with ties broken by their contents. Fit on the oldest 70%, rounded down, and test on the rest. The improvement is the mean of the absolute gap without factors minus the absolute gap with them. The league price passes only if all three hold:
  1. there are at least 30 held-out trades;
  2. the 95% bootstrap interval of the mean improvement, from 2,000 resamples, is entirely above zero;
  3. the mean improvement is at least 10% of the mean gap without factors on the same held-out trades.
- **In use.** Refit on all trades. Scale the fitted categories together so their combined value in the sample is unchanged; thin categories stay at 1. Factor intervals come from 200 refits on resampled trades, each started from the full fit, with the full fit's categories and scaled on the full sample.
- **Repeatable.** Resampling uses a seeded generator with seed 20261228, so a rerun gives the same result.
- **If it fails,** the factors are not used and the answer shows the market price and says so.

Failing means the premium was not shown. It never means the league has no premium.

## How the 10% floor was chosen

Only invented leagues were used. The bar was set first: every no-premium cell must pass in at most 5% of 400 leagues. There were 14 cells: two package generators, each with an RB or WR headline shared by both sides or a mixed one, at 300 and 600 trades, plus an RB headline at 120. A headline was shared in about 90% of trades, and the trade noise was 0.40 in log terms.

| No premium | Interval alone | Interval and floor |
| --- | --- | --- |
| 7.5% floor, first set of seeds | 2.3% to 32.0% | 0% to 6.0% (missed the bar) |
| 10% floor, fresh seeds | 3.0% to 31.8% | 0% to 1.8% (accepted) |

With a true RB premium of 1.3 in the same cells, the accepted rule passed:

| Headline on both sides | Pass rate |
| --- | --- |
| RB | 16% to 36% |
| WR or mixed | 0% to 0.3% |

## Consequences

- A pass is hard to get by chance in leagues like the ones simulated. A real league can differ from all of them, so the false-pass rate is evidence, not a guarantee.
- The test misses most real premiums of this size, and nearly all of them when the premium is not in the category that dominates trades. Expect a failure even in a league that does pay differently.
- What is used can differ slightly from what was tested. A category with 30 to about 42 trades can be thin in the test fit, at exactly 1, and fitted in the full refit. Scaling also shifts the fitted categories relative to the thin ones, and the test fit is not scaled.
- The rule is not changed after seeing a real result. A new rule needs a new ADR and trades it has not seen.
- A price describes trades that managers in one league accepted. It is not a forecast, and it never moves the verdict or its margin ([ADR 0003](0003-verdict-follows-market-value.md)).
- Factors, trade counts and the result stay in a private file beside the league config. They are never committed.
- The study also reports which fitted factors stopped at either end of the allowed range (-0.7 to 0.7 in log terms). This is reporting only. It is not part of the rule and does not change the fit, the test or what passes. (Added 2026-12-28.)
