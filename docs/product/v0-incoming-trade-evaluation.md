# V0: Incoming Trade Evaluation

## User story

> As a dynasty manager, when I receive an offer, I want a recommendation grounded in my league and roster context so that I can decide whether to accept, decline, or counter with confidence.

## Inputs

- League rules, scoring, roster requirements, and current season phase
- The two participating managers
- Assets on each side: players and specific draft picks
- Current roster and draft-capital snapshots for both teams
- Historical trades in this league
- Market evidence with source and timestamp
- Optional manager objective or preference, for example “I am trying to contend this year”

## Output contract

The recommendation has two independent dimensions:

| Dimension | Values |
| --- | --- |
| Direction | Strong accept, Lean accept, Fair / preference-dependent, Lean decline, Strong decline |
| Confidence | High, Medium, Low |

It must also include:

1. a concise recommendation;
2. the market, roster, timeline, local-economy, liquidity, and risk considerations used;
3. material assumptions and missing information;
4. evidence citations and `asOf` timestamps;
5. a practical counter only when one has a plausible rationale.

## Non-goals

- Writing to Sleeper or submitting trades
- Finding every possible trade target
- Building proprietary player projections
- Inferring durable manager tendencies from a few transactions
- Hiding uncertainty behind a single numerical score

## Acceptance criteria

- The system identifies stale or missing mutable data before making a high-confidence claim.
- It distinguishes league facts from interpretations.
- It can explain what evidence would overturn its conclusion.
- An “are you sure?” prompt results in an audit of facts and assumptions, not a regenerated reassurance.

