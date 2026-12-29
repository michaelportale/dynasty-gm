# Dynasty GM: direction and first version

2026-12-28 | Direction. The [changelog](../CHANGELOG.md) says what is built.

## What it is

A GM that knows your team, your league and your past decisions, checks its
facts live, and learns from how your calls turned out.

It is a personal tool first and a portfolio piece second. Success is a good
process that grows roster value. Championships are the goal, with no fixed
window.

## Where the edge is

- **Not in values.** Nothing tested beat plain market value, and trade
  calculators, roster-need trade finders and single-season title odds are
  already common.
- **In context, checked facts and memory.** We found no tool that clearly
  remembers why you passed on a deal, what a leaguemate said, or whether your
  reasoning held up. That is absence of evidence, not proof.
- **League pricing is a foundation, not the edge.** Generic values miss how one
  league pays for each position and pick round, and how its scoring differs.

## Who owns which facts

| Source | Owns |
| --- | --- |
| Sleeper, read live | rosters, picks, scores, completed trades, current settings |
| Private notes | rule clarifications, preferences, player research |
| This repo | the math, and the private journal of decisions, reasons and trade talks |

Since 2026-12-29 new trade talks are logged here and not in the private notes
([ADR 0006](../adr/0006-talks-in-the-private-journal.md)). The notes stay a
fallback until the old talks that still matter are logged.

No league facts live in the repo's code. Older roster notes stay as history and
are never used as current facts. The notes link to a journal entry instead of
restating it.

Code answers anything with one right answer. The agent handles judgment, player
knowledge and negotiation, and takes its facts from the code.

## Version one: the offseason trade GM

You ask the agent about an offer or an idea. It calls this repo for facts and
math, reads the private notes for context, and answers with:

1. Who owns each player and pick, checked live
2. Generic market value
3. The league-adjusted price, with how many trades it rests on
4. The change in weekly starting points
5. Relevant history: past talks and decisions from the journal
6. The agent's recommendation, and what would change its mind

Long-term value and weekly points are shown side by side and never blended.
When they disagree, the answer says so and the manager decides.

Each decision is saved with its terms, prices, reason and date. The agent
brings it back for review after 30 days and at season's end.

### Left out

- Start/sit, planned next for Week 1 of 2027 with borrowed projections
- Screens, title odds, acceptance predictions, automatic trade ideas, alerts
- ESPN, to be decided when start/sit is planned
- Any write to Sleeper, as today

### Rules that still hold

- [ADR 0003](../adr/0003-verdict-follows-market-value.md) stands. The code's
  verdict follows market value alone. The league price and lineup points appear
  beside it, and the agent's recommendation is labeled as judgment.
- The league price must earn its place. The test is written down before it is
  run. If the trades show no clear difference, the answer says so and uses the
  generic price.
- Trade counts and league results stay in private output, never in Git.

## Order of work

1. **Scoring and lineup points.** Read the league's scoring and each player's
   weekly points, then compare the best starting lineup before and after a trade.
2. **League price study.** Compare completed trades with market value by position
   and pick round. Keep it only if it passes its test.
3. **One trade answer for the agent.** A single structured result with items 1
   to 4, built on the current evaluator and offer reader.
4. **Agent instructions.** Point the agent at that result for facts, and at the
   journal for past decisions and reviews.

Steps 1 and 2 do not depend on each other.

## How we know it works

- **Replay.** Run it on the agent's recorded mistakes. Every ownership, pick and
  rules fact must be right, and the numbers the agent missed must be shown.
- **Real use.** Run it on every offer received or considered through the 2027
  rookie draft. It passes with no wrong facts and if you would still choose to use
  it. It is not judged on whether trades won, since a few months cannot show that.

## Scaling

Design for more of your own leagues and for other people running their own copy.
League rules and identity stay in private config. Build and test for one league.

A hosted app stays possible but unplanned. It would need a different way to read
pending offers, since that uses a personal Sleeper login, and a license from
Sleeper if it were commercial.

## To check while building

- Sleeper's public docs do not show per-player weekly points, though the
  matchups data has been used for them. Confirm it for past seasons before
  relying on it.
- Points already earned say little about rookies and injured players. The answer
  must say when it has too little to go on.
- Scoring changes planned for a future season are not in Sleeper yet. They need
  one place in private config, dated by season.
- The start/sit projection source, and whether its terms allow this use.
