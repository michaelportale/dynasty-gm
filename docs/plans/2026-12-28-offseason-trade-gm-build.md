# Offseason Trade GM Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One structured trade answer an agent can trust: live ownership, market value, the league's price and the change in weekly points, with every decision saved for review.

**Architecture:** `evaluate --json` returns one envelope built on the existing evaluator and offer reader. Two new pure modules feed it: weekly points from Sleeper matchups, and league price factors saved by a separate `prices` command. The text report and the market verdict do not change.

**Tech Stack:** TypeScript on Node 24+, `zod` 4.6.7, `node:test`. No new dependencies. The Python reader is untouched.

**Spec:** [2026-12-28-direction-and-first-version.md](2026-12-28-direction-and-first-version.md)

## Global Constraints

- The verdict follows market value alone ([ADR 0003](../adr/0003-verdict-follows-market-value.md)). League price and weekly points sit beside it and are never blended into it or each other.
- Read-only, unauthenticated GETs through `src/net.ts`. No new hosts or URL patterns; matchups are already allowed.
- Tests use invented data and `fakeFetch`. No network, no real league data, no names from a real league.
- Trade counts, factors and league results stay in private output beside the config. Never in Git, commit messages or PR text.
- Erasable TypeScript syntax, `import type`, `.ts` import extensions. No em dashes in code, comments, docs or commits.
- Start from `origin/main` on a new branch. `feat/reader-snapshot-contract` is already merged.
- Before each commit run `npm run check`. Expected: exit 0. Update `docs/CHANGELOG.md` in the same commit.

## Review Focus

1. **The league rolled over to a new season.** The old league ID still returns last season's rosters. A `complete` league must carry a caveat to update `leagueId`. (Task 2)
2. **A new season with no games yet.** Points must come from the previous season, and the answer must name that season. (Task 1)
3. **A traded rookie or injured player with few games.** No points change is given; the answer names who is missing. (Task 1)
4. **An unpriced asset, such as a kicker, in a trade.** The league price is unavailable, never computed with a zero. (Task 4)
5. **Two decisions on the same hand-entered trade on different days.** Both save, without a conflicting-reason error. (Task 5)

## File map

| File | Responsibility |
| --- | --- |
| `src/analysis/weekly-points.ts` (new) | Points per game, and best lineup before and after a trade |
| `src/analysis/trade-answer.ts` (new) | The answer types and the function that builds one |
| `src/analysis/league-price.ts` (new) | Fit, test, save, load and apply league price factors |
| `src/commands/prices.ts` (new) | Run the league price study and print it |
| `src/commands/record-decision.ts` (new) | One place that saves a decision, moved from `observed-offers.ts` |
| `docs/adr/0005-league-price-rule.md` (new) | The price test, written before it is run |
| `docs/agent-guide.md` (new) | How an agent uses the answer |

Tasks 1 and 2 are one pull request, 3 and 4 a second, 5 and 6 a third. Task 3 does not depend on 1 or 2.

---

### Task 1: Weekly points before and after a trade

**Files:**
- Create: `src/analysis/weekly-points.ts`, `src/analysis/weekly-points.test.ts`
- Modify: `src/sleeper/public.ts` (`WeeklyScore`), `src/analysis/lineup.ts` (export `eligibility` as `SLOT_ELIGIBILITY`)

**Interfaces:**
- Consumes: `SleeperPublic.league`, `.weekScores`, `.regularWeekState`; `solveRedraftLineup`.
- Produces:

```ts
export const MIN_GAMES = 4;
export interface PlayerPoints { readonly games: number; readonly average: number }
export interface SeasonPoints {
  readonly season: number;
  readonly weeks: number;
  readonly byPlayer: ReadonlyMap<string, PlayerPoints>;
}
export function loadSeasonPoints(
  api: SleeperPublic, league: SleeperLeague,
): Promise<SeasonPoints | undefined>;
export type PointsChange =
  | { readonly status: "ok"; readonly season: number; readonly before: number;
      readonly after: number; readonly change: number; readonly leftOut: readonly string[] }
  | { readonly status: "unavailable"; readonly reason: string; readonly missing: readonly string[] };
export function comparePoints(input: {
  points: SeasonPoints | undefined;
  rosterPositions: readonly string[];
  players: readonly string[];
  give: readonly string[];
  receive: readonly string[];
  cuts: readonly string[];
  position: (id: string) => string | undefined;
}): PointsChange;
```

Rules the tests pin:

- `WeeklyScore` gains `players_points: reconOnly(z.record(z.string(), z.number().nullable()))`, so an odd value never breaks recon.
- Count weeks 1 to 17. If the league's season is the current regular season, count only weeks before `state.week`.
- If the league has no week with points, use `previous_league_id` once. If that has none either, return `undefined`.
- Exactly 0 points is not a game played: Sleeper does not separate it from a bye or an absence.
- `players` is everyone on the roster, reserve and taxi included. This measures the roster at full strength.
- A traded or cut player under `MIN_GAMES` makes the result `unavailable`. Anyone else under it goes in `leftOut` and is not a lineup candidate.
- Use `solveRedraftLineup` with empty slots, everyone available, and the average as the projection. Ignore `BN`, `IR`, `RES` and `TAXI`. A slot type missing from `SLOT_ELIGIBILITY` makes the result `unavailable`.

- [ ] **Step 1: Write the failing tests** in `weekly-points.test.ts`:

```ts
it("averages only weeks with points", …);
// weeks 10, 0, 20 → { games: 2, average: 15 }
it("ignores the week in progress", …);
// state.week 3, scores in weeks 1..3 → weeks === 2
it("uses the previous season before any games are played", …);
// new league 2031 all zero, previous 2030 scored → season === 2030
it("shows a star for two starters losing points", …);
// slots RB, WR, BN; give RB 20; receive RB 11 and WR 9; own WR 10
// → before 30, after 21, change -9
it("keeps taxi and reserve players as candidates", …);
it("gives no change when a traded player has 3 games", …);
// → status "unavailable", missing equals [that id]
it("lists untraded players it left out", …);
it("is unavailable for an unsupported slot", …); // "IDP_FLEX"
```

- [ ] **Step 2:** Run `node --test src/analysis/weekly-points.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement the interfaces above.
- [ ] **Step 4:** Run the same command, then `node --test src/commands/recon.test.ts`. Expected: PASS for both.
- [ ] **Step 5:** Run `npm run check` and commit: `feat(points): compare weekly starting points before and after a trade`

---

### Task 2: One structured answer from `evaluate --json`

**Files:**
- Create: `src/analysis/trade-answer.ts`, `src/analysis/trade-answer.test.ts`
- Modify: `src/commands/options.ts`, `src/cli.ts`, `src/commands/observed-offers.ts`, `src/config.ts`, `league.example.json`, `README.md`, `docs/ARCHITECTURE.md`
- Test: `src/cli.test.ts`, `src/config.test.ts`

**Interfaces:**
- Consumes: `loadSeasonPoints`, `comparePoints`, `PointsChange` (Task 1); the return value of `EvaluateProposal`; `resolveOwnership`, `assetKey`.
- Produces:

```ts
export interface AnswerAsset {
  readonly key: string; readonly label: string; readonly side: "give" | "get";
  readonly currentOwnerRosterId: number | null;
  readonly originalRosterId?: number;
}
export interface TradeAnswer {
  readonly offer: { id: string; direction: string; partner: string;
    observedAt: string | null; retrievedAt: string } | null;
  readonly ownership: { status: "verified" | "hypothetical" | "impossible";
    reasons: readonly string[]; assets: readonly AnswerAsset[] };
  readonly market: { asOf: string; picksAsOf: string | null; get: number; give: number;
    margin: number; direction: RecommendationDirection | "withheld" };
  readonly weeklyPoints: PointsChange;
  readonly caveats: readonly string[];
  readonly report: readonly string[];
}
export interface AnswerEnvelope {
  readonly version: 1; readonly evaluatedAt: string;
  readonly snapshot: { retrievedAt: string; total: number; possiblyTruncated: boolean;
    warnings: readonly string[] } | null;
  readonly answers: readonly TradeAnswer[];
  readonly problems: readonly { offerId: string; reason: string }[];
}
export function buildAnswer(input: { … }): TradeAnswer;
```

`buildAnswer` takes the trade, inventory, evaluation context, proposal report, `SeasonPoints | undefined`, league, roster, cuts, offer details and rule notes. `report` is the existing text report, so nothing it already says is lost.

Rules the tests pin:

- `--json` works with `--give/--get`, `--offers` and `--offer`. It prints exactly one JSON document and no other line. A handled error prints `{"version":1,"error":"<message>"}` and exits 1.
- Without `--json`, output is byte-for-byte what it is today and no matchup is read.
- `market.direction` is `withheld` whenever the text report withholds a verdict.
- A stale or malformed snapshot row goes in `problems` or `caveats`, never silently dropped.
- If matchups cannot be read, `weeklyPoints` is `unavailable` and the rest of the answer still prints.
- `weeklyPoints` is `unavailable` when ownership is `impossible`.
- The config accepts optional `ruleNotes: [{ "season": 2031, "note": "..." }]`. Each note for the league's season or later becomes a caveat. Notes are text only: past points cannot be rescored from Sleeper's totals. The Python reader already ignores extra keys.
- `league.status === "complete"` adds this caveat: `This league season is complete. If Sleeper has created next season's league, update leagueId before trusting ownership.`

- [ ] **Step 1: Write the failing tests.** In `cli.test.ts`, using `routes()` plus matchup routes:

```ts
it("prints one JSON answer for a hand-entered trade", …);
// out has 1 line; JSON.parse(line).answers.length === 1; ownership.status === "verified"
it("prints every readable offer and lists the rest as problems", …);
it("matches the text verdict", …); // same direction and margin as the text run
it("still answers when matchups cannot be read", …);
it("warns when the league season is complete", …);
it("adds rule notes for this season and later, not earlier", …);
it("prints a JSON error and exits 1", …);
it("reads no matchups without --json", …); // fetch.calls has no "/matchups/"
```

In `config.test.ts`: `ruleNotes` absent, valid, and invalid (`ConfigError` naming `ruleNotes`).

- [ ] **Step 2:** Run `node --test src/cli.test.ts src/config.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement `buildAnswer`, the `--json` flag and the wiring. `observedOffers` gains `collect?: (answer: TradeAnswer) => void`; `cli.ts` passes a silent `out` in JSON mode.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Document `--json` in the README command table and the data flow in ARCHITECTURE.
- [ ] **Step 6:** Run `npm run check` and commit: `feat(evaluate): return one structured trade answer with --json`

---

### Task 3: League price study

**Files:**
- Create: `docs/adr/0005-league-price-rule.md`, `src/analysis/league-price.ts`, `src/analysis/league-price.test.ts`, `src/commands/prices.ts`
- Modify: `src/commands/options.ts`, `src/cli.ts`, `package.json` (`"prices": "node src/cli.ts prices"`), `README.md`

**Interfaces:**
- Consumes: `loadLeagueHistory`, `tierAtTradeTime`, `leagueSizeAtTradeTime`, `scoreTrade`, `MIN_TOTAL_VALUE`, `trackRecordScope`.
- Produces:

```ts
export const CATEGORIES = ["QB", "RB", "WR", "TE", "R1", "R2", "R3"] as const; // R3 = round 3 or later
export type Category = (typeof CATEGORIES)[number];
export type SideValues = Readonly<Partial<Record<Category, number>>>;
export interface PriceRow { readonly at: string; readonly a: SideValues; readonly b: SideValues }
export interface CategoryPrice { readonly factor: number; readonly low: number;
  readonly high: number; readonly trades: number }
export interface LeaguePrices {
  readonly version: 1; readonly producedAt: string; readonly scope: string;
  readonly format: ValueFormat; readonly trades: number; readonly passed: boolean;
  readonly improvement: { readonly mean: number; readonly low: number; readonly high: number };
  readonly categories: Readonly<Record<Category, CategoryPrice>>;
}
export function categoryOf(asset: Asset, values: ValueTable): Category | undefined;
export function studyPrices(rows: readonly PriceRow[], meta: Pick<LeaguePrices,
  "producedAt" | "scope" | "format">): LeaguePrices;
export function saveLeaguePrices(path: string, prices: LeaguePrices): void;
export function loadLeaguePrices(path: string, expected: { scope: string; format: ValueFormat },
  now: Date): { status: "missing" } | { status: "ok" | "stale"; prices: LeaguePrices };
```

**The rule, which the ADR fixes before any real run:**

- **Sample:** completed two-team trades with no FAAB, every asset priced at trade time, both sides above zero, and at least `MIN_TOTAL_VALUE` in total. Drop both halves of a trade reversed by the same two rosters within 24 hours.
- **Model:** each category gets one factor. For each trade, the gap is the log of one side's factored value over the other's. Choose log factors that minimize the sum of squared gaps plus 3 times the sum of squared log factors.
- **Thin categories:** a category in fewer than 30 trades keeps a factor of 1, in the test and in use.
- **Test:** fit on the oldest 70% of trades. On the newest 30%, compare the absolute gap with and without factors. The league price passes only if the 95% bootstrap interval of the mean improvement is entirely above zero.
- **In use:** if it passes, refit on all trades and scale the factors so the sample's total value is unchanged. If it fails, the answer uses the generic price and says so.
- **Limits:** a price describes accepted trades in one league. It is not a forecast, and it never moves the verdict.

Fixed numerics: coordinate descent over log factors from -0.7 to 0.7 in steps of 0.01 until a full pass changes nothing; 2,000 resamples for the test; 200 refits, each started from the full fit, for factor intervals; a seeded generator with seed 20261228, so a rerun gives the same result.

- [ ] **Step 1:** Write ADR 0005 with the rule above, and commit it alone: `docs(adr): fix the league price test before running it`. This order is the proof that the rule came first.
- [ ] **Step 2: Write the failing tests** with a seeded synthetic league:

```ts
it("recovers a running back premium", …);
// 300 trades built with RB worth 1.3x: passed === true, RB/WR factor ratio within 1.2..1.4
it("does not pass when trades follow the market", …); // no premium: passed === false
it("keeps a category under 30 trades at 1", …);
it("gives the same result twice", …); // deepEqual
it("never reads the newest trades while fitting the test", …);
// changing only held-out rows leaves the fitted test factors unchanged
it("drops both halves of a quick reversal", …);
it("rejects a file from another league, format or the future", …);
it("marks prices older than 30 days stale", …);
```

- [ ] **Step 3:** Run `node --test src/analysis/league-price.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 4:** Implement the module. Get trade-time prices from `scoreTrade`, whose `gives` and `gets` follow the order of `sends`; add a test that pins that order. Save like `saveTrackRecord` (mode 0600, atomic rename) to `league-prices.json` beside the config.
- [ ] **Step 5:** Run the same command. Expected: PASS.
- [ ] **Step 6:** Add the `prices` command. It prints pass or fail first, then each category's factor, interval and trade count, and says the output is private. Add a `cli.test.ts` case that runs it over fake history.
- [ ] **Step 7:** Run `npm run check` and commit: `feat(prices): test whether the league pays differently from the market`
- [ ] **Step 8:** Run `npm run prices` once on the real league. Report pass or fail in chat. Do not change the rule after seeing the result.

---

### Task 4: Put the league price in the answer

**Files:**
- Modify: `src/analysis/league-price.ts`, `src/analysis/trade-answer.ts`, `src/cli.ts`, `docs/ARCHITECTURE.md`
- Test: `src/analysis/league-price.test.ts`, `src/analysis/trade-answer.test.ts`

**Interfaces:**
- Consumes: `loadLeaguePrices`, `categoryOf` (Task 3); `TradeAnswer` (Task 2).
- Produces: `TradeAnswer.leaguePrice: LeaguePriceAnswer`

```ts
export type LeaguePriceAnswer =
  | { readonly status: "ok"; readonly stale: boolean; readonly get: number; readonly give: number;
      readonly margin: number; readonly basis: readonly ({ category: Category } & CategoryPrice)[] }
  | { readonly status: "generic"; readonly reason: string }   // tested, showed no clear difference
  | { readonly status: "unavailable"; readonly reason: string }; // not run yet, or an unpriced asset
export function applyLeaguePrice(trade: Trade, score: TradeScore, values: ValueTable,
  loaded: ReturnType<typeof loadLeaguePrices>): LeaguePriceAnswer;
```

`margin` uses the evaluator's definition: the difference over the larger side. `basis` lists only categories in this trade. A hypothetical cut counts on the give side, as it does in the market totals.

- [ ] **Step 1: Write the failing tests:**

```ts
it("prices each side with the league's factors", …);
// RB 1,000 at 1.2 for a first of 1,000 at 0.9 → give 1200, get 900, margin -0.25
it("uses the generic price when the test did not pass", …); // status "generic"
it("is unavailable with an unpriced kicker", …);
it("tells you to run prices when there is no file", …); // reason names `npm run prices`
it("leaves the market direction and margin unchanged", …);
```

- [ ] **Step 2:** Run `node --test src/analysis/league-price.test.ts src/analysis/trade-answer.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement, and load the file once per run in `cli.ts`.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5:** Run `npm run check` and commit: `feat(evaluate): show the league price beside market value`

---

### Task 5: Save and review every decision

Today only an offer in the reader's snapshot can be recorded. A trade discussed by text cannot, and review has no season-end date.

**Files:**
- Create: `src/commands/record-decision.ts`
- Modify: `src/commands/observed-offers.ts`, `src/commands/options.ts`, `src/cli.ts`, `src/analysis/journal.ts` (`reviewDecisions`), `README.md`
- Test: `src/cli.test.ts`, `src/analysis/journal.test.ts`

**Interfaces:**
- Consumes: `saveDecision`, `TradeAnswer`.
- Produces: `recordDecision(input): { id: string; created: boolean }`, used by both paths; `reviewDecisions(scope, horizon: number | { until: string }, source, options)`.

Rules the tests pin:

- `evaluate --give … --get … --decision pass --reason "…"` saves a hand-entered trade. It needs verified ownership and cannot be combined with `--hypothetical`.
- Its offer ID is `manual-<YYYY-MM-DD>` from the decision date, so a later second look is a new record.
- With `--json`, the answer is stored in `offerEvidence.answer`. The record stays version 1 and old records still load.
- `review --until 2031-01-05` grades every decision at the end of that UTC day. `--until` and `--days` cannot be combined. A decision made after that date reports `immature`.

- [ ] **Step 1: Write the failing tests**, one per rule above, plus:

```ts
it("saves the same hand-entered trade again on a later day", …); // 2 records, no error
it("refuses to record a trade whose ownership is not verified", …); // exit 1, nothing saved
it("reads a decision saved before this change", …);
```

- [ ] **Step 2:** Run `node --test src/cli.test.ts src/analysis/journal.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3:** Move the `saveDecision` call out of `observed-offers.ts` unchanged. Run the command again. Expected: the old tests PASS, the new ones still FAIL.
- [ ] **Step 4:** Implement the new flags and horizon. Run it again. Expected: PASS.
- [ ] **Step 5:** Run `npm run check` and commit: `feat(journal): record hand-entered trades and review by date`

---

### Task 6: Agent guide and replay

**Files:**
- Create: `docs/agent-guide.md`
- Modify: `AGENTS.md` (one line pointing to it; keep the file under 40 lines), `README.md` (Status and Next)
- Local only, never committed: `.work/replay/`

- [ ] **Step 1:** Write `docs/agent-guide.md`, one page, covering:
  - Refresh with `python3 scripts/sleeper_reader.py offers`, then `node src/cli.ts evaluate --offers --json`. For an idea, use `--give`, `--get` and `--json`. Call `node` directly, because `npm run` prints extra lines.
  - Take ownership, picks, prices and points only from the answer. Never from older notes.
  - Read private notes for rules, negotiations, preferences and player research.
  - Reply in this order: ownership, market value, league price with its trade count, weekly points, relevant history, recommendation, what would change it. Label the recommendation as judgment. State any `unavailable` part and every caveat.
  - When value and points disagree, say so and leave the choice to the manager.
  - Record a decision only when the manager states one, in their words.
  - At the start of a trade conversation, run `review --days 30` and raise anything newly graded. Use `--until` after the championship.
- [ ] **Step 2:** Run `npm run check` and commit: `docs: add the agent guide for trade answers`
- [ ] **Step 3:** Ask the manager before editing the private notes. With approval, point their agent instructions at this guide, and mark dated roster notes as history.
- [ ] **Step 4: Replay the recorded mistakes.** For each one, compare the answer with what the agent got wrong. Sleeper only serves today's rosters, so replay an old trade with `--hypothetical` and label it as such. Prices and rosters will be today's, so judge the facts and which numbers appear, not whether the old verdict would have changed.
  - Pass: every ownership, pick and rules fact is right, and each number the agent missed is shown or marked `unavailable` with its reason.
  - Report pass or fail per mistake in chat only. File a fix for any wrong fact before calling version one done.

---

## After the build

Use it on every offer received or considered through the 2027 rookie draft. Version one passes with no wrong facts and if the manager would still choose to use it.

Known gaps, stated in the answer and not solved here:

- A future scoring change is a caveat, not a number. Sleeper's weekly totals do not split out receptions.
- Points describe last season. They say nothing about rookies.
- Review grades market value. It does not grade points won or lost.
