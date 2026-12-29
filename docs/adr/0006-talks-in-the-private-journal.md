# ADR 0006: Trade talks live in the private journal

**Status:** Accepted, 2026-12-29

## Context

Most trade talks end without an offer. What was on the table and how warm each side was matters again the next time that leaguemate or player comes up. The December direction plan put negotiations in the manager's private notes, beside rules, preferences and player research. Finding them there depended on the agent remembering to look and matching names correctly.

The decision journal could not hold them. It saves only a complete trade with verified ownership, and "a 1st, did not say which" is neither. Loosening that would weaken the records that `review` grades.

## Decision

- **Where.** Talks have their own log in the private journal location, with the journal's protections: outside Git, readable only by the owner, no symbolic links, a checksum on each file. `src/analysis/talk-log.ts` owns it.
- **What.** One immutable file per round, correction or retraction. A round holds what the manager reported. Anything vague is kept as said. The one exception is a pick named without its original team: in a round dated today it is saved as the only such pick that side holds, and the output says so. If there is not exactly one, it is kept as said.
- **Who.** A talk is keyed by the leaguemate's Sleeper account, so it survives a new name and a new league ID. Rounds with the same leaguemate within 30 days of each other form one talk until one ends it. This goes by the date of the round, not the day it was logged, and the manager can override it.
- **Finding them.** `evaluate` looks up past talks and decisions itself and shows the ones that bear on each trade. Code does this, not the agent's memory.
- **Not evidence of value.** A temperature is the manager's read on one date. Talks never move the verdict, a price or weekly points ([ADR 0003](0003-verdict-follows-market-value.md)).

## Alternatives

- **A set format in the private notes.** Little to build, but it works only when the agent looks and matches names correctly.
- **Stretching the decision journal.** One store, but at the cost of the verified ownership its grades rest on.

## Consequences

- The private notes keep rules, preferences and player research. The old talks that still mattered were logged with the manager on 2026-12-29, never automatically, so the notes are no longer a source for negotiations.
- A mistake cannot be erased, only corrected or withdrawn. The original stays on disk.
- A damaged talk file is skipped and reported. It never stops a trade from being evaluated or a decision from being saved, but it blocks new rounds, corrections and withdrawals in that season's log until it is fixed.
- Loose descriptions never match a trade, so they show only when the leaguemate or an exact asset in the same talk does.
- Leaguemates' words are stored on this machine. The code never sends them anywhere or copies them from a talk into a saved decision, and they are never committed. They are printed for the manager and for the agent that runs the command.
- Reading Sleeper chat, predicting what a leaguemate will accept, and profiling leaguemates stay out of scope.
