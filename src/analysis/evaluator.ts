/**
 * Trade evaluator v1: a transparent, deterministic score for one roster's
 * side of a trade.
 *
 *   verdict = market value received against market value given
 *
 * Market value comes from a ValueTable; a pick whose slot is settled is
 * priced at that slot. Two further factors are computed and reported but not
 * counted, because neither has earned a place in the verdict: the age factor
 * (discounts players at or past a position's typical decline age; tested, it
 * did not beat market value) and the need factor (shifts value by 10% at
 * positions where your starters rank in the bottom or top third of the
 * league; never tested). The backtest can count them with `countUnproven`.
 * The parameters below were chosen up front from common dynasty heuristics
 * and were not tuned against the backtest.
 */
import type {
  Asset,
  DraftPickAsset,
  ISODateTime,
  PlayerAsset,
  RosterId,
  Trade,
} from "../domain/types.ts";
import type { PickTier, ValueTable } from "../values/dynastyprocess.ts";
import type {
  RecommendationDirection,
  TradeEvaluator,
} from "./trade-recommendation.ts";
import type { Confidence } from "../domain/types.ts";

/** Margin (share of the larger side) at which a verdict leans, then is strong. */
export const LEAN_MARGIN = 0.07;
export const STRONG_MARGIN = 0.2;
/** Age at which a position's value is first discounted. */
const AGE_CLIFF: Readonly<Record<string, number>> = {
  QB: 32,
  RB: 26,
  WR: 29,
  TE: 30,
};
const AGE_DISCOUNT_PER_YEAR = 0.05;
const AGE_DISCOUNT_CAP = 0.25;
const NEED_ADJUSTMENT = 0.1;
export const STALE_AFTER_DAYS = 14;

export interface LeagueContext {
  /** Sleeper `roster_positions`, e.g. ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX"]. */
  readonly rosterPositions: readonly string[];
  /** Player IDs on every roster in the league, including yours. */
  readonly rosters: ReadonlyMap<RosterId, readonly string[]>;
}

export interface EvaluationContext {
  readonly values: ValueTable;
  /** The roster whose point of view the verdict takes. */
  readonly rosterId: RosterId;
  readonly evaluationTime: ISODateTime;
  /** Active players explicitly cut to fit this hypothetical, kept separate from trade terms. */
  readonly rosterCosts?: readonly PlayerAsset[];
  /** Enables positional need. Omit when league rosters are not known. */
  readonly league?: LeagueContext;
  /** The third of its round a pick falls in, when that is already settled. */
  readonly pickTier?: (pick: DraftPickAsset) => PickTier | undefined;
  /**
   * Teams in the league, for pricing a pick at its slots. Defaults to the
   * number of rosters in `league`. See `leagueSize`.
   */
  readonly leagueSize?: number;
  /**
   * Backtest only. Tested and not used by the CLI (see README Results):
   * values from about four weeks earlier, so each player's value is extended
   * by its change since then (momentum).
   */
  readonly earlierValues?: ValueTable;
  /**
   * Backtest only. Tested and not used by the CLI (see README Results): when
   * one side gets more assets, its extra, least valuable ones count half.
   */
  readonly packageDiscount?: boolean;
  /** Names for players the value source does not list. */
  readonly labels?: ReadonlyMap<string, string>;
  /** Backtest only: count the age curve (and need, when `league` is given) in the scored value. */
  readonly countUnproven?: boolean;
  /** Known problems with the inputs, e.g. unvalued FAAB. Any one means low confidence. */
  readonly caveats?: readonly string[];
}

/**
 * Teams in the league, when known. The verdict and the price scenarios both
 * pass this to `ValueTable.settledPick`/`pickScenario`, so a settled pick has
 * one price in both.
 */
export function leagueSize(context: EvaluationContext): number | undefined {
  return context.leagueSize ?? context.league?.rosters.size;
}

export interface ScoredAsset {
  readonly label: string;
  readonly market: number;
  /** The value counted toward the verdict: market value unless a backtest-only signal is on. */
  readonly adjusted: number;
  readonly notes: readonly string[];
}

export type MarginBand = "close" | "lean" | "strong";

export interface SideShape {
  readonly assets: number;
  /** Share of the side's market value that is draft picks, 0 to 1. */
  readonly pickShare: number;
  /** Market-value-weighted mean age of players with a known age; null if none. */
  readonly averageAge: number | null;
  /** Share of the side's market value in its largest asset, 0 to 1. */
  readonly largestShare: number;
}

export interface NotCounted {
  /** One line per age or need effect that was not applied. */
  readonly notes: readonly string[];
  /** Margin and direction if age and need had been counted. */
  readonly margin: number;
  readonly direction: RecommendationDirection;
}

export interface TradeScore {
  readonly gets: readonly ScoredAsset[];
  readonly gives: readonly ScoredAsset[];
  readonly marketGet: number;
  readonly marketGive: number;
  readonly get: number;
  readonly give: number;
  /** (get - give) / max(get, give); positive favors accepting. */
  readonly margin: number;
  readonly direction: RecommendationDirection;
  /** What `get`, `give` and the verdict count: market value, or also age and need. */
  readonly basis: "market" | "market_with_unproven";
  readonly shape: { readonly get: SideShape; readonly give: SideShape };
  /** Age and need effects left out of the verdict; absent when none applies. */
  readonly notCounted?: NotCounted;
  readonly confidence: Confidence;
  readonly summary: string;
  readonly reasons: readonly string[];
  readonly assumptions: readonly string[];
  readonly whatCouldChange: readonly string[];
}

export function ageFactor(position: string, age: number | undefined): number {
  const cliff = AGE_CLIFF[position];
  if (cliff === undefined || age === undefined || age < cliff) return 1;
  const years = Math.floor(age - cliff) + 1;
  return 1 - Math.min(AGE_DISCOUNT_CAP, AGE_DISCOUNT_PER_YEAR * years);
}

export function directionFor(margin: number): RecommendationDirection {
  if (margin >= STRONG_MARGIN) return "strong_accept";
  if (margin >= LEAN_MARGIN) return "lean_accept";
  if (margin > -LEAN_MARGIN) return "fair_preference_dependent";
  if (margin > -STRONG_MARGIN) return "lean_decline";
  return "strong_decline";
}

/** |margin| >= 0.2 strong; >= 0.07 lean; otherwise close. */
export function bandFor(margin: number): MarginBand {
  const size = Math.abs(margin);
  return size >= STRONG_MARGIN
    ? "strong"
    : size >= LEAN_MARGIN
      ? "lean"
      : "close";
}

interface Need {
  readonly rank: number;
  readonly of: number;
  readonly factor: number;
}

/** One asset as scored, with what the verdict does not show. */
interface Scored {
  readonly asset: ScoredAsset;
  /** Its value had age and need been counted. */
  readonly wouldBe: number;
  readonly isPick: boolean;
  readonly age: number | undefined;
}

function shapeOf(side: readonly Scored[]): SideShape {
  const market = side.reduce((total, { asset }) => total + asset.market, 0);
  const share = (value: number) => (market === 0 ? 0 : value / market);
  const aged = side.filter(({ age }) => age !== undefined);
  const weight = aged.reduce((total, { asset }) => total + asset.market, 0);
  return {
    assets: side.length,
    pickShare: share(
      side.reduce(
        (total, { asset, isPick }) => total + (isPick ? asset.market : 0),
        0,
      ),
    ),
    averageAge:
      weight === 0
        ? null
        : aged.reduce(
            (total, { asset, age }) => total + asset.market * (age ?? 0),
            0,
          ) / weight,
    largestShare: share(Math.max(0, ...side.map(({ asset }) => asset.market))),
  };
}

/**
 * Where this roster's starters rank at each position, by summed value of its
 * best players for the league's starting slots. A FLEX slot counts toward
 * both RB and WR; SUPER_FLEX counts toward QB.
 */
export function positionalNeeds(
  league: LeagueContext,
  values: ValueTable,
  rosterId: RosterId,
): ReadonlyMap<string, Need> {
  const slots = new Map<string, number>();
  const add = (position: string) =>
    slots.set(position, (slots.get(position) ?? 0) + 1);
  for (const slot of league.rosterPositions) {
    if (slot in AGE_CLIFF) add(slot);
    else if (slot === "FLEX") ["RB", "WR"].forEach(add);
    else if (slot === "SUPER_FLEX") add("QB");
  }
  const strength = (players: readonly string[], position: string): number =>
    players
      .map((id) => values.player(id))
      .filter((player) => player?.position === position)
      .map((player) => player?.value ?? 0)
      .sort((a, b) => b - a)
      .slice(0, slots.get(position) ?? 0)
      .reduce((a, b) => a + b, 0);

  const needs = new Map<string, Need>();
  const mine = league.rosters.get(rosterId);
  const of = league.rosters.size;
  const third = Math.floor(of / 3);
  if (mine === undefined || third === 0) return needs;
  const others = [...league.rosters.values()];
  for (const position of slots.keys()) {
    const own = strength(mine, position);
    const better = others.filter((p) => strength(p, position) > own).length;
    const worse = others.filter((p) => strength(p, position) < own).length;
    // Bottom third (few rosters are weaker) or top third (few are stronger).
    // A roster tied into both, e.g. when nobody has value there, is neither.
    const need = worse < third;
    const surplus = better < third;
    needs.set(position, {
      rank: better + 1,
      of,
      factor:
        need === surplus ? 1 : need ? 1 + NEED_ADJUSTMENT : 1 - NEED_ADJUSTMENT,
    });
  }
  return needs;
}

/** (received - sent) over the larger side; 0 when both are nothing. */
export function marginOf(received: number, sent: number): number {
  const most = Math.max(received, sent);
  return most === 0 ? 0 : (received - sent) / most;
}

export function scoreTrade(
  trade: Trade,
  context: EvaluationContext,
): TradeScore {
  const { values, rosterId } = context;
  const mySide = trade.sides.find((side) => side.rosterId === rosterId);
  if (mySide === undefined) {
    throw new Error("The evaluating roster is not a side of this trade.");
  }
  const needs = context.league
    ? positionalNeeds(context.league, values, rosterId)
    : new Map<string, Need>();
  const counted = context.countUnproven === true;
  const tag = counted ? "" : " (not counted)";
  const reasons: string[] = [];
  const assumptions = new Set<string>([
    `Values are market consensus as of ${values.asOf} (${values.format === "1qb" ? "1QB" : "superflex"}), not a projection.`,
  ]);
  const needsUsed = new Set<string>();
  const ageNotes: string[] = [];
  let unvalued = context.caveats?.length ?? 0;

  const score = (asset: Asset): Scored => {
    if (asset.kind === "draft_pick") {
      const tier = context.pickTier?.(asset);
      const pick =
        tier === undefined
          ? values.pick(asset.season, asset.round, leagueSize(context))
          : values.settledPick(
              asset.season,
              asset.round,
              tier,
              leagueSize(context),
            );
      if (pick?.assumption !== undefined) assumptions.add(pick.assumption);
      if (pick === undefined) unvalued++;
      const label =
        pick?.label ??
        `${String(asset.season)} round ${String(asset.round)} pick`;
      const market = pick?.value ?? 0;
      return {
        asset: {
          label,
          market,
          adjusted: market,
          notes: pick ? [] : ["no value"],
        },
        wouldBe: market,
        isPick: true,
        age: undefined,
      };
    }
    const player = values.player(asset.playerId);
    if (player === undefined) {
      unvalued++;
      const listed = values.unpriced(asset.playerId);
      const label =
        context.labels?.get(asset.playerId) ??
        (listed ? `${listed.name} (${listed.position})` : "Unlisted player");
      if (listed) {
        assumptions.add(
          `The value source lists no kickers or team defenses, so ${label} has no price and a report that includes it gives no verdict.`,
        );
      }
      return {
        asset: {
          label,
          market: 0,
          adjusted: 0,
          notes: ["no value"],
        },
        wouldBe: 0,
        isPick: false,
        age: undefined,
      };
    }
    const notes: string[] = [];
    const age = ageFactor(player.position, player.age);
    if (age < 1) {
      const percent = String(Math.round((1 - age) * 100));
      notes.push(`age -${percent}%${tag}`);
      ageNotes.push(
        `Age: ${player.name} (${player.position}, ${player.age?.toFixed(1) ?? "?"}) is at or past the ${player.position} decline age of ${String(AGE_CLIFF[player.position])}; the age curve would count him ${percent}% lower. Tested: did not beat market value.`,
      );
    }
    const need = needs.get(player.position);
    if (need && need.factor !== 1) {
      notes.push(`${need.factor > 1 ? "need +10%" : "surplus -10%"}${tag}`);
      needsUsed.add(player.position);
    }
    // Momentum: carry the last four weeks' change forward once.
    const earlier = context.earlierValues?.player(asset.playerId)?.value;
    const trended =
      earlier === undefined
        ? player.value
        : Math.max(0, 2 * player.value - earlier);
    if (trended !== player.value) {
      notes.push(`trend ${signed(trended - player.value)}`);
    }
    const label = `${player.name} (${player.position}${player.age === undefined ? "" : `, ${player.age.toFixed(1)}`})`;
    const wouldBe = Math.round(trended * age * (need?.factor ?? 1));
    return {
      asset: {
        label,
        market: player.value,
        adjusted: counted ? wouldBe : Math.round(trended),
        notes,
      },
      wouldBe,
      isPick: false,
      age: player.age,
    };
  };

  /**
   * Halves the `extra` least valuable assets of the side that gets more
   * pieces. The would-be values pick their own least valuable assets, so they
   * match what counting age and need would have produced.
   */
  const discountExtras = (side: readonly Scored[], extra: number): Scored[] => {
    const cheapest = (value: (scored: Scored) => number) =>
      new Set([...side].sort((a, b) => value(a) - value(b)).slice(0, extra));
    const countedExtras = cheapest((scored) => scored.asset.adjusted);
    const wouldBeExtras = cheapest((scored) => scored.wouldBe);
    return side.map((scored) => ({
      ...scored,
      asset: countedExtras.has(scored)
        ? {
            ...scored.asset,
            adjusted: Math.round(scored.asset.adjusted / 2),
            notes: [...scored.asset.notes, "extra piece -50%"],
          }
        : scored.asset,
      wouldBe: wouldBeExtras.has(scored)
        ? Math.round(scored.wouldBe / 2)
        : scored.wouldBe,
    }));
  };

  let scoredGets = trade.sides
    .flatMap((side) => side.sends)
    .filter((transfer) => transfer.toRosterId === rosterId)
    .map((transfer) => score(transfer.asset));
  let scoredGives = mySide.sends.map((transfer) => score(transfer.asset));
  for (const cost of context.rosterCosts ?? []) {
    const scored = score(cost);
    scoredGives.push({
      ...scored,
      asset: {
        ...scored.asset,
        notes: [...scored.asset.notes, "hypothetical cut"],
      },
    });
  }
  if (context.packageDiscount === true) {
    const extra = scoredGets.length - scoredGives.length;
    if (extra > 0) scoredGets = discountExtras(scoredGets, extra);
    if (extra < 0) scoredGives = discountExtras(scoredGives, -extra);
  }
  const gets = scoredGets.map(({ asset }) => asset);
  const gives = scoredGives.map(({ asset }) => asset);
  const sum = (assets: readonly ScoredAsset[], key: "market" | "adjusted") =>
    assets.reduce((total, asset) => total + asset[key], 0);
  const marketGet = sum(gets, "market");
  const marketGive = sum(gives, "market");
  const get = sum(gets, "adjusted");
  const give = sum(gives, "adjusted");
  const larger = Math.max(get, give);
  const margin = marginOf(get, give);
  const direction = directionFor(margin);

  reasons.push(
    `Value: you get ${format(marketGet)} and give ${format(marketGive)} at market (${signed(marketGet - marketGive)}).`,
  );
  const needNotes = [...needsUsed].flatMap((position) => {
    const need = needs.get(position);
    if (need === undefined) return [];
    const rank = `your ${position} starters rank ${String(need.rank)} of ${String(need.of)}; a need adjustment would count ${position} 10%`;
    return [
      need.factor > 1
        ? `Need: ${rank} more. Never tested.`
        : `Surplus: ${rank} less. Never tested.`,
    ];
  });
  if (context.league === undefined) {
    assumptions.add("Positional need was not assessed (no league rosters).");
  }
  const wouldBe = (side: readonly Scored[]) =>
    side.reduce((total, scored) => total + scored.wouldBe, 0);
  const wouldBeMargin = marginOf(wouldBe(scoredGets), wouldBe(scoredGives));
  const notCounted: NotCounted | undefined =
    counted || ageNotes.length + needNotes.length === 0
      ? undefined
      : {
          notes: [...ageNotes, ...needNotes],
          margin: wouldBeMargin,
          direction: directionFor(wouldBeMargin),
        };

  for (const caveat of context.caveats ?? []) assumptions.add(caveat);
  if (gets.concat(gives).some((asset) => asset.notes.includes("no value"))) {
    assumptions.add(
      "Assets marked 'no value' are not in the source and count as 0.",
    );
  }
  const ageDays =
    (Date.parse(context.evaluationTime) - Date.parse(values.asOf)) / 86_400_000;
  const stale = ageDays > STALE_AFTER_DAYS;
  if (stale) {
    assumptions.add(
      `Values are ${String(Math.floor(ageDays))} days old; refresh before relying on this.`,
    );
  }

  const confidence: Confidence =
    unvalued > 0 || stale
      ? "low"
      : Math.abs(margin) >= STRONG_MARGIN
        ? "high"
        : "medium";

  const gap = Math.abs(get - give);
  const boundary = (share: number) => format(Math.round(share * larger));
  const whatCouldChange = [
    direction === "fair_preference_dependent"
      ? `A move of about ${format(Math.max(0, Math.round(LEAN_MARGIN * larger) - gap))} value points either way would make this lean one direction.`
      : Math.abs(margin) >= STRONG_MARGIN
        ? `This drops to a lean if the ${format(gap)}-point gap shrinks below ${boundary(STRONG_MARGIN)}, and to fair below ${boundary(LEAN_MARGIN)}.`
        : `This becomes fair if the ${format(gap)}-point gap shrinks below ${boundary(LEAN_MARGIN)}.`,
    ...([...assumptions].some((text) => text.includes("draft slot unknown"))
      ? ["An early or late pick instead of the assumed mid-round one."]
      : []),
  ];

  return {
    gets,
    gives,
    marketGet,
    marketGive,
    get,
    give,
    margin,
    direction,
    basis: counted ? "market_with_unproven" : "market",
    shape: { get: shapeOf(scoredGets), give: shapeOf(scoredGives) },
    ...(notCounted === undefined ? {} : { notCounted }),
    confidence,
    summary: `${DIRECTION_LABEL[direction]}: you get ${format(get)} for ${format(give)} at market value (${percent(margin)}).`,
    reasons,
    assumptions: [...assumptions],
    whatCouldChange,
  };
}

/** Adapter to the V0 analysis boundary in trade-recommendation.ts. */
export function createValueEvaluator(
  context: Omit<EvaluationContext, "evaluationTime">,
): TradeEvaluator {
  return {
    evaluate(input) {
      const score = scoreTrade(input.trade, {
        ...context,
        evaluationTime: input.evaluationTime,
      });
      return Promise.resolve({
        tradeId: input.trade.id,
        direction: score.direction,
        confidence: score.confidence,
        summary: score.summary,
        asOf: input.evaluationTime,
        // v1 derives no stored assessments; its reasoning is in the summary and assumptions.
        supportingAssessmentIds: [],
        evidenceIds: input.evidence.map((evidence) => evidence.id),
        materialAssumptions: score.assumptions,
        whatCouldChangeTheConclusion: score.whatCouldChange,
      });
    },
  };
}

export const DIRECTION_LABEL: Readonly<
  Record<RecommendationDirection, string>
> = {
  strong_accept: "Strong accept",
  lean_accept: "Lean accept",
  fair_preference_dependent: "Fair / preference-dependent",
  lean_decline: "Lean decline",
  strong_decline: "Strong decline",
};

export function format(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function signed(value: number): string {
  return `${value >= 0 ? "+" : "-"}${format(Math.abs(value))}`;
}

export function percent(fraction: number): string {
  const value = Math.round(fraction * 100);
  return `${value >= 0 ? "+" : "-"}${String(Math.abs(value))}%`;
}
