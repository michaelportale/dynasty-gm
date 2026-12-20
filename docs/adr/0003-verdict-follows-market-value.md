# ADR 0003: The verdict follows market value

**Status:** Accepted

## Context

The trade verdict was market value multiplied by an age factor and a positional-need factor, shown with a confidence word. The project's own backtest did not support that. The age curve did not beat market value alone, positional need was never tested, and the confidence word mostly restated the size of the margin. We know of no published study showing a signal that beats consensus dynasty values; the outside reading behind that is not part of this repository. The tool was claiming more than it had shown.

## Decision

- The verdict, its margin and the journal baseline follow market value alone.
- An adjustment or forecast on top of the price source enters the verdict only through the rule registered in the README: its paired interval against market value alone must be entirely above zero. None passes today.
- A draft pick whose slot is already settled is priced at that slot. This identifies the asset being traded. It is outside the rule, and it is not a signal that passed: the settled-slot row did not beat market value alone.
- That price is the league's own slots in the pick's third of the round, looked up by overall pick number when the league has a different number of teams from the source's slot grid. The verdict, the price scenarios and the backtest all use this one price, so a settled pick cannot land in one margin band in the verdict and another in the scenarios. (Added 2026-12-20; before, the verdict took thirds of the source's grid whatever the league's size.)
- Age and positional need are still shown, under "Not counted (unproven)", with the margin they would have given.
- A shown verdict carries a track record in place of the confidence word: how often past calls of that size matched the later market in this league, with a 95% interval. The method was written down in the README before the breakdown was first run on real trades.

## Consequences

- A verdict carries a measured rate and its interval. A cell with fewer than 30 trades prints no rate, and an 18-month interval that reaches 50% is called a coin flip. The any-age rate is never judged this way, because slow-moving prices flatter it.
- The track record is agreement with the same price source later. It is not football accuracy. An outcome measured in fantasy points would be a separate measure, and none exists yet.
- The record comes from completed trades, which both managers accepted. It may not carry over to offers that were declined.
- The `confidence` field stays in the data for the V0 output contract and for old journal entries. The report no longer prints it.
- Journal entries saved before this change are labelled on review as having included the old adjustments, so the two kinds of baseline are never read as the same thing.
