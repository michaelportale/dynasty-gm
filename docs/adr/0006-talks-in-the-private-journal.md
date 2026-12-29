# ADR 0006: Trade talks live in the private journal

**Status:** Accepted, 2026-12-29

## Context

Most trade talks end without an offer. What was on the table and how warm each side was matters again the next time that leaguemate or player comes up. The December direction plan put negotiations in the manager's private notes, beside rules, preferences and player research. Finding them there depended on the agent remembering to look and matching names correctly.

The decision journal could not hold them. It saves only a complete trade with verified ownership, and "a 1st, did not say which" is neither. Loosening that would weaken the records that `review` grades.

## Decision

- **Where.** Talks have their own log in the private journal location, with the journal's protections: outside Git, readable only by the owner, no symbolic links, a checksum on each file. `src/analysis/talk-log.ts` owns it.
- **What.** One immutable file per round, correction or retraction. A round holds what the manager reported and nothing more. Anything vague is kept as said and is never turned into an exact player or pick by a guess.
- **Who.** A talk is keyed by the leaguemate's Sleeper account, so it survives a new name and a new league ID.
- **Finding them.** `evaluate` looks up past talks and decisions itself and shows the ones that bear on each trade. Code does this, not the agent's memory.
- **Not evidence of value.** A temperature is the manager's read on one date. Talks never move the verdict, a price or weekly points ([ADR 0003](0003-verdict-follows-market-value.md)).

## Alternatives

- **A set format in the private notes.** Little to build, but it works only when the agent looks and matches names correctly.
- **Stretching the decision journal.** One store, but at the cost of the verified ownership its grades rest on.

## Consequences

- The private notes keep rules, preferences and player research. They stay a fallback for negotiations until the old talks that still matter are logged. That is done with the manager and never automatically.
- A mistake cannot be erased, only corrected or withdrawn. The original stays on disk.
- A damaged talk file is skipped and reported. It never stops a trade from being evaluated or a decision from being saved, but it blocks new rounds in that season's log until it is fixed.
- Loose descriptions never match a trade, so they show only when the leaguemate or an exact asset in the same talk does.
- Leaguemates' words are stored on this machine. They are never sent anywhere, committed, or copied into a saved decision.
- Reading Sleeper chat, predicting what a leaguemate will accept, and profiling leaguemates stay out of scope.
