# Changelog

Newest first.

## 2026-12-29 - Old trade talks moved into the log
- The manager chose which old talks to keep, and they were logged with their original dates. The private notes were not changed and are no longer a source for negotiations, so the agent guide stops sending readers there.
- The negotiation memory plan is done and removed.

## 2026-12-29 - Record why trade talks live here
- ADR 0006 says why negotiations moved from the private notes to a log beside the decision journal, and what that costs. The December direction plan now says the same.
- The notes keep rules, preferences and player research. They stay a fallback for negotiations until the old talks that still matter are logged with the manager.

## 2026-12-29 - Show past talks and decisions in every trade answer
- Why: a saved talk only helps if it comes up again, and that must not depend on anyone remembering to look.
- `evaluate` shows saved talks and decisions with the same leaguemate, or about a player or exact pick in the trade. JSON has them in `history` on each answer; the text report has its own section when there is something to show. With `--offers`, each offer gets its own.
- Matches on both the leaguemate and an asset come first, then the most recent. Five of each are shown and the rest are counted.
- The verdict, prices and weekly points do not change, and history is not copied into a saved decision.
- What cannot be read never stops a trade from being evaluated, and a caveat says what is missing. A damaged talk file is left out and named by the start of its ID. One damaged decision file hides all of that season's decisions, and the caveat names only the season. Earlier seasons that Sleeper does not return are mentioned together, not one by one.
- With nothing saved, no extra request is made.
- Two leaguemates who go by the same name are shown with their roster IDs.

## 2026-12-29 - Log trade talks
- Why: most negotiations die without an offer, and nothing kept them. The decision journal needs a complete trade with verified ownership, so "he wants a 1st, did not say which" had nowhere to go.
- `talk` saves one dated round: the package, a temperature and words for each side, and how it ended. `talks` lists them by leaguemate, player or open talks. Both print JSON.
- Rounds within 30 days of each other form one talk, by the date of the round and not the day it was logged. Talks are keyed by the leaguemate's account, so they survive a renamed team and a new league ID.
- A pick named without its original team is saved exactly only when that side holds one such pick today. Otherwise it is kept as said. A note says which, with roster IDs. If Sleeper's pick data cannot be read, nothing is saved.
- Nothing is overwritten. Corrections and withdrawals are added to the log, and the same command run twice saves one round.
- What could be lost or wrong is said, because a saved round cannot be edited: an option given twice and a pick from a roster outside the league are refused, a player ID with no name in the value source and no roster gets a note, and a correction or withdrawal names the date of its round. `talks` prints each round's ID.
- Negotiations now belong in this log and not in the private notes.

## 2026-12-29 - Show names in review and print it as JSON
- Why: `review` printed ID numbers and only text, so neither the manager nor the agent could use it directly. It is also the groundwork for saving trade talks ([ADR 0006](adr/0006-talks-in-the-private-journal.md)).
- `review` names leaguemates, players and picks. It falls back to IDs when Sleeper or the value source cannot be read, and never fails because of a name.
- Leaguemate names come from the roster list of the season the decision was saved in, so a team that changed hands shows its later manager. The output says so.
- `review --json` prints one document with a row per decision. It was refused before. Grades and grading rules are unchanged.

## 2026-12-28 - Fix the last five bugs from the review
- Why: these were lower priority, but each gave a wrong price, a refusal or a gap in the privacy check.
- A pick with no settled slot in a class listed slot by slot is priced at the average of the league's own round, in the verdict, `review` and the backtest. When a slot has no quote it uses the source's round and says so. Leagues with 12 teams see no change.
- An exact player name is accepted when another player's differs only by Jr., Sr. or a numeral.
- `.DS_Store` and `._` files in the journal folder no longer stop `review` or saving a decision. Any other stray file still does.
- When the value cache cannot be written, the commands say so and exit 1, as JSON under `--json`, instead of crashing.
- The private-identity check covers file names, commit messages (with a new `commit-msg` hook) and names of two or three letters, which match only as written. It hides a private file name when it reports one.

## 2026-12-28 - Stop withholding verdicts the evidence supports
- Why: a bug hunt found three cases where a clear verdict was withheld, one where weekly points were wrong, and a privacy check that did nothing.
- The source prices a class two or more years out only as a whole round, which blocked every trade with such a pick. The pick is now tested from 0 to the highest quote for any pick in its round, and a verdict is given only when it is the same at both ends.
- A roster already over the active limit no longer blocks a trade that does not put it further over. The report still says it is over.
- While the rookie draft runs or is paused, untraded picks from the next two classes count as owned. Before, they could not be verified.
- Weekly points no longer start players on IR or taxi. A caveat names them, or says so when Sleeper does not list who is there.
- In a linked Git worktree the private-identity check found no terms and passed. It now reads the main checkout's config too, and says when nothing was checked.

## 2026-12-28 - Keep reviews and the reader working across a season change
- Why: from January 1 no decision about that year's picks could be graded, and a new league ID hid every saved decision and left the reader stuck.
- `review` follows Sleeper's links to earlier league IDs, using the roster your account held in each, and heads each season. If they cannot be read it says decisions may be missing.
- A pick is graded until its rookie draft starts. Sleeper shows no draft until the league renews, so before April an unseen one is assumed not to have started and the row says so.
- Picks listed as early, middle and late had no price in `review`, so they never graded. They now grade when all three agree, and otherwise the row says it depends on the slot.
- The reader names a different league or account as the reason instead of "unreadable", and both commands say to move the whole `sleeper` folder for a new season. It still never overwrites another league's snapshots.
- One pending offer with a team defense no longer fails the whole read.

## 2026-12-28 - Maintainer's Claude settings; build plan removed
- Why: the maintainer wants this project to use the same Claude settings as their other work, and the offseason trade plan is finished.
- `.claude/settings.json` is now a copy of those settings. Claude no longer runs the Stop checks or the design detector here, asks before a force-push instead of refusing, and is not blocked from reading `.local/`. Codex reads the same deny list, so its guard changes too; it keeps its own Stop checks.
- Removed the finished build plan. Its decisions are in ADR 0005, the architecture notes and the entries below.

## 2026-12-28 - Give the real reason in a trade answer
- Why: a final review found caveats in `evaluate --json` that were missing or gave the wrong cause, and a second look the next day that was refused.
- A caveat names each pick without a settled slot and how the market total prices it, with or without a saved league price. When values are over 14 days old, a caveat gives their dates and ages in place of the general "does not establish one direction". A `--hypothetical` sketch gets its own reason.
- A hand-entered decision is filed under the local date, not the UTC one, so an evening decision and a new look the next morning are two records. `decidedAt` stays in UTC. The "may have been saved" message says to rerun a hand-entered trade the same day.
- Weekly points name the season they came from when a player has too few games, separate that from an unknown position, and skip the week in progress in the previous league too.
- Unlisted players read `player:<ID>` in the caveats and weekly points, and a missing `--give` or `--get` is one sentence under `--json`. No verdict, total or other text output changes.

## 2026-12-28 - Name who weekly points did not count
- Why: review found that an answer could ignore a likely starter, and that the guide and one error could mislead an agent.
- A caveat names the rostered players left out of both lineups for too few games or no known position.
- A hand-entered trade whose "get" side is already yours no longer blames `--with` when none was given.
- The agent guide explains `leftOut`, `missing`, a `null` owner, the `even` grade, that `--cut` only simulates, and a conflicting reason under `failed`.

## 2026-12-28 - Add the agent guide for trade answers
- Why: an agent with no knowledge of this repository has to run the evaluator and repeat its answer without adding facts.
- `docs/agent-guide.md` covers the commands, the document's fields, the reply order, recording a decision and what stays private.
- `AGENTS.md` points to it, and the README's status and next steps mention it. The `.gitignore` docs allowlist names it.

## 2026-12-28 - Tighten what an agent can misread
- Why: an agent repeats `evaluate --json` as fact, and a few outputs could be read as saying more than was known.
- A requested decision is now saved after every offer is evaluated, so an error cannot be reported for a record that exists. Text output and line order are unchanged.
- When publishing fails after the record is in place, the reason says it may have been saved and to run the same command again.
- A caveat names the season when weekly points come from an earlier one. The cut caveat mentions weekly points only when there are some.
- `review` says a hand-entered record had no observed offer. The `--json` usage line calls `node` directly.

## 2026-12-28 - Record hand-entered trades and review by date
- Why: a trade discussed by text could not be recorded, and review had no season-end date.
- `evaluate --give ... --get ... --decision ... --reason ...` saves a record marked hand-entered under `manual-<date>`, when ownership is verified. No offer time or status is invented.
- `evaluate --json` has a new `recorded` field that replaces the "Saved decision" note. A failed save, including an unverified offer or a conflicting reason, now keeps the answers and exits 1. Text output for observed offers is unchanged.
- With `--json` the printed answer is stored with the record. `review --until <date>` grades every decision at the end of that UTC day.
- The record stays version 1 and existing records keep their identity.

## 2026-12-28 - Say what the league price did not measure
- Why: a factor held at 1 read as an exact measurement, and a fit that stops at only one end of the model's range would go unflagged, because the penalty centres the factors and one strong premium can reach one end alone.
- `npm run prices` saves the categories whose fit stopped at a limit and marks them in its table. A file saved without that list is rejected, so run `npm run prices` again. The rule, fit, factors and pass test are unchanged.
- Caveats now name factors never fitted and say an unsettled pick's league price assumes a slot. Unpriced assets are named with their key, so two alike can be told apart.

## 2026-12-28 - Show the league price beside market value in --json
- Why: an agent answering about an offer could not see what the saved league price says about it.
- Each `evaluate --json` answer now has `leaguePrice`: the totals at this league's factors, "generic" when the test showed no difference, or "unavailable" with the reason. An unpriced asset gives no league price instead of counting as zero.
- A stale file, and a factor at the model's limit, are named in the caveats. The verdict, market totals and text output are unchanged.

## 2026-12-28 - Leave other formats and repeated records out of the league price
- Why: a season played in 1QB prices quarterbacks differently from a superflex one, and a repeated trade record could survive its own undo.
- `npm run prices` now reads each season's format from its own lineup slots, leaves out seasons that differ, and counts each transaction once. It prints how many completed trades were left out and why.
- A failed save now says that an earlier saved result remains and may still be used. The pass rule and the backtest are unchanged.

## 2026-12-28 - Test whether the league pays differently from the market
- Why: an offer can look fair at market value while the league pays more or less for a position or a pick round.
- `npm run prices` fits one factor per category on the oldest 70% of completed trades and tests it on the rest. [ADR 0005](adr/0005-league-price-rule.md) fixed the rule before any real run.
- An interval above zero was not enough. In invented leagues with no premium it passed up to 35% of the time, so the improvement must also be at least 10% of the unfactored gap. That cut false passes to at most 1.8% in the simulated leagues, and it also misses most real premiums. A failure means "not shown".
- The result is saved privately beside the config. `evaluate` does not read it yet, and no verdict changes.

## 2026-12-28 - Say when a JSON total includes a cut, and when an offer is unreadable
- Why: with `--cut` the give total and margin included a player the answer never named, and `--offer <ID> --json` called a malformed offer missing.
- A caveat now names the cut players. A requested malformed offer returns no answer and one problem; recording it still fails. Text output is unchanged.

## 2026-12-28 - Return one structured trade answer with --json
- Why: an agent consuming the evaluator had to parse report text to learn who owns what, whether there is a verdict and why.
- `evaluate --json` prints one versioned document with ownership, market totals, the weekly-points change, caveats and the text report. Unreadable offers are listed as problems, cross-offer notices as notes, and errors are JSON too.
- The league config accepts optional `ruleNotes`, shown as caveats from the league's season on. Text output is unchanged and reads no matchups.

## 2026-12-28 - Use last season until four weeks are scored
- Why: with one to three scored weeks no player has 4 games, so the comparison was unavailable for the first month of every season.
- Weekly points now read the previous season until the current one has 4 scored weeks, and keep the short current season only when there is nothing earlier. One unreadable player score no longer drops the rest of its row.

## 2026-12-28 - Compare weekly starting points before and after a trade
- Why: market value alone misses a trade that moves one star into two players who start for fewer points.
- A new module averages each player's points in the league's own scoring over completed weeks, or last season's before any are played, and compares the best starting lineup before and after. It is not wired into the CLI yet.
- Sleeper does not separate a zero from a bye or an absence, so zeros are not games. A traded or cut player with fewer than 4 games or no listed position gives no number.

## 2026-12-27 - Preserve the change summary after a successful save
- Once the reader replaces `latest.json`, it returns the saved report even if the profile moves or closing the inbox fails. In those cases the CLI warns on stderr and omits the path. The first run shows the changes before a retry advances the baseline again.

## 2026-12-27 - Keep snapshot writes and interrupted history with one account
- The reader holds the verified directories open throughout publication. Swapping a profile cannot redirect permission changes, history, latest or temporary file cleanup into another inbox.
- When latest is missing, the reader checks remaining reports against the league, user and roster. Retrying an interrupted first write preserves compatible history and starts a new baseline.

## 2026-12-27 - Protect relocated inboxes and reject stale or oversized reads
- Git ignores reader files in relocated inboxes. Changing a profile link while a request is in flight can no longer send the result to a different account's directory.
- The reader checks storage ownership and prior identity before tightening permissions. It refuses to take over an unrelated directory on first use.
- A delayed read cannot replace a newer pending snapshot or report its offers as missing. The reader checks the full JSON against the same limit it uses on the next refresh before publishing either file.

## 2026-12-27 - Keep the Python reader and TypeScript evaluator
- [ADR 0004](adr/0004-reader-snapshot-boundary.md) closes the migration. League inventory can proceed in TypeScript with the authenticated reader isolated in Python.
- The reader now writes beside the selected config, matching the evaluator. The default is unchanged. For a relocated config, run `offers` again to refresh that inbox. No history moves automatically. If a directory link precedes `..`, snapshots, cached values and the track record follow the actual config directory.
- New proposal IDs must be strings of 1 to 24 ASCII digits. The reader retains prior v1 digit IDs for change tracking. The CLI renders the same selected report it publishes, including a stable fallback for blank aliases.
- Both suites exercise reviewed synthetic v1 files. Tests cover partial reads, invalid and duplicate proposals, legacy recovery, competing writers and failed replacement. History and proposal checks share participant and transfer rules, while pending direction, consent and current ownership remain separate.

## 2026-12-22 - The playoff seeding fixture is synthetic
- Why: the fixture from the entry below had invented IDs but real scores, records and season, so someone in the league could have recognised it.
- A seeded generator now makes the season. It keeps only the shape: 12 rosters, the same ties, the same final-week order changes and the same first-round pairings by seed. The scores, totals, records, season length, season label and final-week matchups are all new.
- `scripts/dev/check_fixture.py` compares the fixture with untracked real data and fails on any shared score, total, record, ID, name or season, or when there is no data to compare. The pre-commit hook runs it when the fixture changes.
- `AGENTS.md` now spells out what synthetic means. No behavior change.

## 2026-12-22 - Playoff projection checked against a real season
- Why: recon's projection before the bracket is posted had only been tested on invented data.
- The 2025 season, rebuilt from its weekly scores to the point before its playoffs, is now a scrubbed fixture. Recon names the real first-round opponent, or a missed playoffs, for all 12 rosters. League and user IDs are invented, roster numbers are shuffled, and names and players are gone.
- This is the one fixture that is not synthetic. `docs/ARCHITECTURE.md` lists what still needs a live run in 2027. No behavior change.

## 2026-12-22 - Two wording fixes from a live run
- Why: on real league data, a trade with a kicker or team defense gave a general reason on the verdict line and the real one further down, and a 48% any-age rate was followed by a note that recent trades can lift it.
- The verdict line now names the kicker or defense as the reason. The note appears only when the any-age rate is above 50%. No verdict or number changes.

## 2026-12-22 - The 18-month weakness is said plainly under a verdict
- Why: the coin-flip warning came after the any-age rate and said "at that horizon", so it read as a comment on the wrong number, and nothing told the reader what to do with a "Strong accept" whose long-term record is a coin flip.
- The warning now sits directly under the 18-month rate, names the 18 months, and says to read the verdict as the price gap today, not as a forecast. The any-age line says recent trades can lift it.
- Wording only: no verdict, margin, threshold or rate changes. `docs/plans/2026-12-22-long-horizon-accuracy.md` lists what could move the 18-month number.

## 2026-12-22 - Replay test for recon before the playoffs
- Why: projecting an opponent before Sleeper posts the bracket has never run on a live league and cannot until the 2027 regular season, which was not stated anywhere.
- A synthetic 12-team league in the shape of saved Sleeper responses now replays that path from the live final week to the finished standings, plus the cases where recon must decline.
- `docs/ARCHITECTURE.md` lists what to check on the first live run. No behavior change.

## 2026-12-22 - Kickers and team defenses in trade reports
- Why: the value source lists no kickers or team defenses, and positions came only from it. In a league with K and DEF slots, every roster showed missing eligibility, and open slots printed as unverified.
- Slot coverage now reads kickers from the source's player ID file (labelled `PK`) and a team abbreviation as a team defense. They are named in the report instead of shown as bare IDs.
- They stay unpriced on purpose. A trade that includes one still gets no verdict, and the report now says why. No verdict, margin or backtest number changes.

## 2026-12-22 - Sleeper's empty starter slot reads as empty
- Why: Sleeper sends `"0"` for a starter slot with nobody in it, and `redraft` expects null, so a live roster passed through would have been declined as an unknown player.
- `src/sleeper/public.ts` now reads each roster's `starters` and turns `"0"` into null there. No command uses starters yet: `redraft` still reads only a supplied snapshot. The Python reader does not read starters.

## 2026-12-22 - Recon works once the playoffs start
- Why: the first run on live data named no opponent. Sleeper marks the league `post_season` during the playoffs, which recon did not know, and rosters can carry division numbers in a league that reports 0 divisions, which blocked the seeding projection.
- Recon now treats `post_season` like `in_season`, and still requires every regular-season result. It ignores roster divisions only when the league itself reports 0; if that count is missing it still declines.

## 2026-12-22 - Redraft leaves an unfillable slot empty
- Why: one slot nobody could fill, such as no kicker on the roster, meant no lineup at all, though Sleeper allows empty slots.
- `redraft` now fills as many slots as it can, names the rest as empty and counts them as zero. It never empties a slot to avoid a negative projection, and it still declines on missing data or when the result projects below the current lineup.

## 2026-12-22 - Impeccable design hooks
- Why: the design detector was only wired for Claude in mvpGym, so UI changes here went unchecked.
- It now runs at session start, after each edit and after the Stop checks pass. Its Stop answer is merged with any Stop check warning into one JSON object.

## 2026-12-22 - Stop hook warnings
- Why: a live test showed two silent gaps. After blocking once, the Stop hook skipped its checks on the next stop, and a missing tool or environment skipped them with no visible message.
- The next stop now runs the checks again. It never blocks twice in a row, so it cannot loop, but the user sees a warning if a check still fails or was skipped.

## 2026-12-22 - Codex follows the Claude rules
- Why: Codex had none of this repository's own deny rules or end-of-turn checks.
- Codex now follows the same rules as Claude: `.codex/config.toml` runs `.claude/hooks/codex-guard.py`, which applies the deny list in `.claude/settings.json`, and the same Stop checks.
- Replaced em dashes in prose, comments and headings.

## 2026-12-22 - Shared Claude settings and Stop hook; one secrets scan
- Why: without a `CLAUDE.md`, Claude Code never loaded `AGENTS.md`, and nothing stopped a turn from ending with failing checks.
- Added `CLAUDE.md`, `.claude/settings.json` and a Stop hook that checks changed code.
- Removed `secrets-scan.yml`. The guardrails workflow runs the same gitleaks version on every pushed commit; the old job also rescanned the full history each time. The README badge now points at guardrails.
- `.gitignore` covers scrap and personal agent files itself instead of relying on a global ignore file.

## 2026-12-20 - First track record run; one price for a settled pick
- The README's by-band, by-age and signal tables carry the rates from the first run of the shipped evaluator (rates and intervals only). Judged on trades at least 18 months old, its calls match the later market 56% of the time (49% to 64%), which the report calls a coin flip. A bigger margin is not a surer call at that horizon.
- A settled draft pick now has one price in the verdict, the price scenarios and the backtest: the league's own slots in its third of the round, looked up by overall pick number when the league has a different number of teams from the source's slot grid. Before, the verdict took thirds of the grid whatever the league's size, so the two could land in different margin bands. Leagues the size of the grid are priced as before when every slot is quoted.
- The coin-flip warning stays on the 18-month rate only; the any-age rate is flattered by slow-moving prices. ADR 0003 says so.

## 2026-12-18 - Honest verdict: the verdict follows market value
- The verdict, its margin and the journal baseline now use market value alone, with a draft pick priced at its slot once that slot is settled. Age and positional need no longer move any number behind the verdict. The report lists them under "Not counted (unproven)" with the margin they would have given.
- The confidence word is no longer printed. Under a shown verdict the report prints the track record for that size of margin: how often completed trades in this league matched the later market, for trades 18 or more months old first and then for any age, each with a 95% interval. A cell with fewer than 30 trades prints no rate, an 18-month interval that reaches 50% is called a coin flip, and every record says it is agreement with the same price source later, not fantasy points.
- `npm run backtest` prints the shipped evaluator's record by margin band and saves it to git-ignored `.local/track-record.json` (league named only by a hash, file mode 0600). `npm run evaluate` reads it; a record for another league, value format or set of thresholds counts as missing, and one over 30 days old is shown with its date.
- The report adds a Shape block of plain facts about each side, and on a strong accept a prompt to check the news because the values carry no injury or news input. A withheld verdict shows the Shape block, and no track record, uncounted block or news prompt.
- Backtest table: the shipped evaluator's row is market value with settled pick tiers; the age curve is a tested-and-not-used row. The by-age table follows the shipped row.
- Journal: a reviewed baseline is labelled as market value only, or as having included the old age and need adjustments. New entries carry an optional market-only marker; the record version and required fields are unchanged.
- The README registers how the track record is measured before the breakdown is run on real trades. Its by-band and by-age tables read "pending first run"; the ablation table keeps the earlier run's rates because those rows are scored the same way.
- Decision: [ADR 0003](adr/0003-verdict-follows-market-value.md).

## 2026-12-16 - Playoff recon, full-PPR lineup, paired decision review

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

## 2026-12-01 - Public release preparation
- Reader guide no longer explains how to obtain a session; it describes the optional, off-by-default authenticated reader factually (own session, Keychain, read-only, undocumented endpoint, users review Sleeper's terms). README aligned. No code changes.
- CI private-identity scan skips with a logged notice on fork pull requests when the denylist secret is unavailable; pushes and same-repo PRs stay fail-closed.
- README opens with what the project is and why: allowlisted API client, privacy boundary in code and CI, no-lookahead backtest, negative result.
- Synthetic test fixture comment clarified; tracked tree re-scanned for league-identifying details.

## 2026-12-01 - Trade decision review (#8)
- Proposals (hand-entered or observed) are verified against current league inventory: ownership, unique assets, verified draft limits and actual pick order, before any verdict.
- Price sensitivity reports the unknown value needed to tie and reruns the package across supported pick tiers; one-sided thresholds explained in manager terms. Stale or incomplete evidence, including unverified active roster capacity, withholds the verdict.
- Competing observed offers for the same asset are compared with holding; legal starter coverage, single-player absence, and a chosen hypothetical cut show roster cost.
- Opt-in, owner-private decision journal outside the repository; review compares holding with the offer at fixed horizons. Historical pick report separates draft-right value from the selected player's value at dated marks.
- CLI split into `src/commands/`; lint dependencies updated to clear audit advisories.
- README backtest results reduced to rates; exact league-wide counts removed to limit fingerprinting.

## 2026-11-19 - Trade evaluator, values, and backtest (#7, merged via #8)
- Evaluator: market value x age curve x positional need, mapped to the V0 directions with reasons, assumptions, and confidence.
- DynastyProcess open data fetched and cached in `.local/values/`; public Sleeper reads and completed-trade history; `src/net.ts` as the single, allowlisted network module.
- Backtest over the league's completed trades using values published before each trade; ablation of each signal. Finding: nothing tested beats plain market value; age curve and pick tiers kept as explanations, momentum and package discount not used.
- CLI: `npm run evaluate` and `npm run backtest`.

## 2026-11-18 - README test count corrected
- README now states the reader test count as 59.

## 2026-10-24 - TypeScript toolchain and config port (port phases 0 and 1)
- Node 24 LTS with type stripping, `tsc` type-check only, `node:test`, eslint (strict, warnings fail), prettier; CI runs lint, format check, tests, and `npm audit`; reader tests also run on Python 3.10 and 3.13.
- Test runner revised from vitest to `node:test` to keep the dev dependency tree small.
- League config loader ported to `src/config.ts` with zod; stricter than `config.py` in documented ways (non-string manager names rejected, invalid UTF-8 rejected, `NaN`/`Infinity` invalid JSON, own Unicode lowercasing), each pinned in tests.
- Domain: draft picks identified by original roster; trade sides keyed by roster and multi-team trades allowed; runtime invariants the types cannot express recorded for port phase 3.
- README rewritten for public readers; agent notes replaced by repo-only contributor guidance.

## 2026-10-13 - Audit fixes and license
- Privacy guard fails closed, matches whole words, gained a full-history mode; gitleaks scans all refs; CI runs tests, typecheck, and private scan; npm lockfile and pinned TypeScript added.
- MIT license added.

## 2026-10-12 - Private identity moved out of the repo; TypeScript decision
- League identity moved to git-ignored `.local/league.json`; fixtures anonymized and transaction IDs made synthetic.
- Added gitleaks pre-commit hook, `check_private.py` guard, and CI secrets scan.
- Decided to consolidate on TypeScript (Node 24, zod, `node:test`, eslint/prettier, later `node:sqlite`) with the Python reader as reference until parity; Keychain via small Swift helper for store and `security` CLI for read, rejecting argv-token and native-addon options. Remaining phases: Sleeper client, offer normalization, snapshots, Keychain + CLI, parity and retire, then league inventory.

## 2026-09-29 - Project checkpoint
- Preserved the initial project state (product spec V0, domain model, data boundaries, ADRs 0001 and 0002).

## 2026-09-16 - Read-only Sleeper offer reader
- Added the local read-only Sleeper offer reader with Keychain token storage.
