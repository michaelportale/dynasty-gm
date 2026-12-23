# What it would take to move the 18-month number

**Status:** analysis only. Nothing here is built, and nothing was tuned.

## Where it stands

From the 20 December 2026 run in the README, for the evaluator's calls:

| Trade happened | Matched today's market (95% interval) |
| --- | --- |
| Under 6 months ago | 76% (59% to 87%) |
| 6 to 18 months ago | 67% (55% to 77%) |
| Over 18 months ago | 56% (49% to 64%) |

At 18 months or more, a 20%+ margin did no better (56%) than a 7% to 20% one
(57%). Today's price gap says little about who is ahead later, however large it
is. No tested signal beat market value over all trades. None has been judged on
the 18-month trades alone.

## Limits of the measurement itself

- **The horizon is not fixed.** Every trade is compared with today's values, so
  "18 months or more" mixes trades 18 months old with much older ones.
- **One league is too few trades.** Telling a true 56% from a coin flip takes
  about 540 calls at that horizon (80% power, two-sided 5%); a true 60% takes
  about 190. Trades that share players or managers are not independent, so the
  real need is higher.
- **Gains are harder to show than levels.** If a signal changes one call in ten,
  proving a 5-point gain takes about 310 paired trades, and a 3-point gain about
  870. At two in ten, it is about 630 and 1,740.
- **The outcome is price, not points.** A side can lose market value and still
  have won games.

## Data needed, most useful first

1. **Fixed-horizon outcomes.** Score each trade at the snapshot 18 months after
   it. The dated DynastyProcess files already allow this, with no new source.
2. **A larger sample that needs no league.** Build matched player pairs from the
   dated value files and ask which side is ahead 18 months later. This tests
   player signals on far more cases than one league's trades. Overlapping pairs
   need intervals grouped by player and date.
3. **Player outcomes by season:** games, snaps, targets, carries and fantasy
   points, each with the date it was known.
4. **Situation by date:** contract years left, depth chart, injuries and draft
   capital, also dated. An undated history would leak the future.
5. **Past rosters,** rebuilt from the transaction log, before positional need or
   contending status can be tested at all.

## Features worth testing

- Age by position as a forecast of 18-month value change, fitted on the
  matched pairs and not on this league. The current age curve is a fixed
  heuristic, tested only over all ages of trade.
- Opportunity (snap and target share) against price, for players whose use and
  price disagree.
- Draft capital and years of experience, for young players.
- How spread out a side's value is. This should help say how unsure a call is,
  even if it does not change which side is favored.

Four-week momentum was the best tested row, but it is a short-term signal. There
is little reason to expect it to help at 18 months.

## How to run it honestly

- Write down the outcome, the horizon and the rule before the first run.
- Choose and fit signals on the matched pairs, then test once on league trades.
- Keep the ADR 0003 rule: a signal enters the verdict only if its paired
  interval against market value alone is entirely above zero.
- Report 18-month results on their own, never only pooled with recent trades.

## Do first

Items 1 and 2 use data the project already downloads, and they would show
whether any signal is there before a new source is added. A result near 50%
would be a real answer: consensus prices may already hold what can be known 18
months out, and the wording under the verdict should then stay as it is.
