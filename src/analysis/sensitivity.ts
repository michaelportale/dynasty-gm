import type { DraftPickAsset, Trade } from "../domain/types.ts";
import type { PickTier } from "../values/dynastyprocess.ts";
import {
  DIRECTION_LABEL,
  LEAN_MARGIN,
  STALE_AFTER_DAYS,
  bandFor,
  directionFor,
  format,
  leagueSize,
  scoreTrade,
  type EvaluationContext,
  type MarginBand,
} from "./evaluator.ts";

const TIERS = ["early", "mid", "late"] as const;
const BANDS = ["close", "lean", "strong"] as const;
const MAX_COMBINATIONS = 4_096;
type Side = "get" | "give";
type DirectionalSide = "accept" | "decline" | "fair";
type Status = "stable" | "mixed" | "incomplete" | "stale";

interface PickFlow {
  pick: DraftPickAsset;
  side: Side;
}

/**
 * A price a pick could have: at an early, mid or late slot, or, for a class
 * the source prices only as a whole round, the lowest or highest possible.
 */
interface PriceOption {
  readonly tier: PickTier | "lowest" | "highest";
  readonly get: number | undefined;
  readonly give: number | undefined;
}

interface ScenarioGroup {
  readonly season: number;
  readonly round: number;
  readonly originalRosterId: number;
  readonly options: readonly PriceOption[];
}

interface PricedScenarioGroup extends ScenarioGroup {
  readonly options: readonly (PriceOption & Record<Side, number>)[];
}

export interface PriceSensitivity {
  readonly knownGet: number;
  readonly knownGive: number;
  readonly parityUnknownNet: number;
  readonly groups: readonly ScenarioGroup[];
  readonly evaluatedCombinations: number;
  readonly gapRange: readonly [number, number] | undefined;
  readonly status: Status;
  readonly directionalSide: DirectionalSide | undefined;
  readonly supportsDirectionalVerdict: boolean;
  /**
   * The distinct margin bands across every evaluated tier combination, in
   * order close, lean, strong. Empty when no combination was evaluated.
   * A band has no direction and is filled even when prices are stale, so
   * read it only when `status` is "stable".
   */
  readonly bands: readonly MarginBand[];
  readonly lines: readonly string[];
}

export function analyzePriceSensitivity(
  trade: Trade,
  context: EvaluationContext,
): PriceSensitivity {
  const { rosterId, values } = context;
  // Priced at market value whatever the caller counts in its own verdict.
  const score = scoreTrade(trade, {
    ...context,
    packageDiscount: false,
    countUnproven: false,
  });
  const priced = { get: 0, give: 0 };
  const unknown = { get: 0, give: 0 };
  const byRight = new Map<string, [PickFlow, ...PickFlow[]]>();
  const groups: ScenarioGroup[] = [];
  const missing: string[] = [];
  let hasPlayers = false;
  /** Whether a pick is held to price bounds because its class has no tiers. */
  let bounded = false;
  const lines = ["Price sensitivity uses market value."];
  const record = (side: Side, label: string, price: number | undefined) => {
    if (price !== undefined) priced[side] += price;
    else {
      unknown[side]++;
      missing.push(label);
    }
  };

  for (const side of ["get", "give"] as const) {
    const assets = trade.sides
      .flatMap((from) =>
        side === "give"
          ? from.rosterId === rosterId
            ? from.sends
            : []
          : from.sends.filter((transfer) => transfer.toRosterId === rosterId),
      )
      .map(({ asset }) => asset);
    const tradeAssetCount = assets.length;
    if (side === "give") assets.push(...(context.rosterCosts ?? []));
    hasPlayers ||= assets.some((asset) => asset.kind === "player");
    const scores = side === "get" ? score.gets : score.gives;
    assets.forEach((asset, index) => {
      if (asset.kind === "player") {
        const player = scores[index];
        const flow = index >= tradeAssetCount ? "hypothetical cut" : side;
        record(
          side,
          `${flow} ${player?.label ?? "Unlisted player"} (${asset.playerId})`,
          player?.notes.includes("no value") ? undefined : player?.adjusted,
        );
      } else {
        const key = `${String(asset.season)}:${String(asset.round)}:${String(asset.originalRosterId)}`;
        const picks = byRight.get(key);
        if (picks) picks.push({ pick: asset, side });
        else byRight.set(key, [{ pick: asset, side }]);
      }
    });
  }

  for (const parts of byRight.values()) {
    const first = parts[0];
    const { season, round, originalRosterId } = first.pick;
    const groupLabel = `${String(season)} round ${String(round)} original roster ${String(originalRosterId)}`;
    const settled = new Set(
      parts.flatMap(({ pick }) => {
        const tier = context.pickTier?.(pick);
        return tier ? [tier] : [];
      }),
    );
    const tier = settled.values().next().value;
    const size = leagueSize(context);
    const quote = (pick: DraftPickAsset, option: PickTier) =>
      values.pickScenario(pick.season, pick.round, option, size)?.value;

    if (settled.size > 1) {
      for (const { side } of parts) unknown[side]++;
      missing.push(`${groupLabel} has conflicting settled tiers`);
      continue;
    }
    if (tier !== undefined) {
      // The verdict's own price for a settled pick, so both land in the
      // same margin band.
      for (const { pick, side } of parts) {
        record(
          side,
          `${groupLabel} has no ${tier} quote`,
          values.settledPick(pick.season, pick.round, tier, size)?.value,
        );
      }
      continue;
    }

    // A class with one price for the whole round says nothing about where in
    // the round this pick falls. Its price is bounded instead, by nothing and
    // the highest quote for any pick in the round. More value on one side can
    // only move the margin one way, so a verdict that holds at both ends holds
    // at every price between them.
    const untiered = TIERS.every(
      (option) => quote(first.pick, option) === undefined,
    );
    const highest =
      untiered && values.pick(season, round) !== undefined
        ? values.highestInRound(round)
        : undefined;
    for (const { pick, side } of parts) {
      unknown[side]++;
      const classQuote = values.pickClass(pick.season, pick.round);
      if (untiered) {
        const coverage = classQuote
          ? `class quote ${format(classQuote.value)}, with tier prices unavailable`
          : "no usable in-season tier quote";
        lines.push(`${groupLabel} has ${coverage}.`);
      }
    }
    if (highest !== undefined) {
      bounded = true;
      const count = (side: Side) =>
        parts.filter((part) => part.side === side).length;
      groups.push({
        season,
        round,
        originalRosterId,
        options: (["lowest", "highest"] as const).map((option) => {
          const price = option === "lowest" ? 0 : highest;
          return {
            tier: option,
            get: price * count("get"),
            give: price * count("give"),
          };
        }),
      });
      lines.push(
        `${groupLabel} is tested at every price from 0 to ${format(highest)}, the highest quote for any round ${String(round)} pick.`,
      );
      continue;
    }
    const options = TIERS.map((option) => {
      const totals: Record<Side, number | undefined> = { get: 0, give: 0 };
      for (const { pick, side } of parts) {
        const total = totals[side];
        const value = quote(pick, option);
        totals[side] =
          total === undefined || value === undefined
            ? undefined
            : total + value;
      }
      return { tier: option, ...totals };
    });
    groups.push({ season, round, originalRosterId, options });
    const show = (value: number | undefined) =>
      value === undefined ? "unavailable" : format(value);
    lines.push(
      `${groupLabel} scenario points (received / sent): ${options.map(({ tier: option, get, give }) => `${option} ${show(get)} / ${show(give)}`).join(", ")}.`,
    );
  }

  const parityUnknownNet = priced.give - priced.get;
  lines.push(
    `Known market points received ${format(priced.get)}, sent ${format(priced.give)}.`,
  );
  const caveats = context.caveats ?? [];
  if (missing.length || caveats.length) {
    lines.push(
      `Unresolved prices or inputs: ${[...missing, ...caveats].join(", ")}.`,
    );
  }
  if (unknown.get || unknown.give || caveats.length) {
    const threshold = 100 - LEAN_MARGIN * 100;
    const leanThreshold = (opposite: number, own: number) =>
      Math.max(0, Math.max(1, Math.ceil((opposite * 100) / threshold)) - own);
    if (!caveats.length && unknown.get > 0 !== unknown.give > 0) {
      const incoming = unknown.get > 0;
      const flow = incoming ? "received" : "sent";
      const lean = incoming ? "accept" : "decline";
      const own = incoming ? priced.get : priced.give;
      const opposite = incoming ? priced.give : priced.get;
      const deficit = opposite - own;
      if (deficit > 0) {
        lines.push(
          `Break-even: the uncertain assets need ${format(deficit)} market points ${flow} to tie.`,
        );
      } else if (deficit < 0) {
        lines.push(
          `Known ${flow} value leads by ${format(-deficit)} market points. The uncertain assets are also ${flow}, so the sides cannot tie at a nonnegative price.`,
        );
      } else {
        lines.push(
          `Known values are equal. With uncertain assets only on the ${incoming ? "receive" : "send"} side, the sides tie only at zero combined value for those assets.`,
        );
      }
      const needed = leanThreshold(opposite, own);
      lines.push(
        needed === 0
          ? `Known values already meet the ${lean}-lean threshold.`
          : `A${incoming ? "n" : ""} ${lean} lean requires at least ${format(needed)} unknown ${needed === 1 ? "point" : "points"} ${flow}.`,
      );
    } else {
      lines.push(
        `Parity requires ${format(parityUnknownNet)} net unknown points (unknown received minus unknown sent).`,
      );
      lines.push(
        `An accept lean needs sent points at most ${format(threshold)}% of received points, with a positive received total. A decline lean reverses those sides.`,
      );
    }
  }

  const quoteDates = [
    ["Player", hasPlayers ? values.asOf : undefined],
    ["Pick", byRight.size > 0 ? values.picksAsOf : undefined],
  ] as const;
  const evaluationTime = Date.parse(context.evaluationTime);
  let stale = false;
  for (const [asset, date] of quoteDates) {
    if (date === undefined) continue;
    const ageDays = (evaluationTime - Date.parse(date)) / 86_400_000;
    const status = !Number.isFinite(ageDays)
      ? "cannot be compared with the evaluation date"
      : ageDays < 0
        ? "is after the evaluation cutoff"
        : ageDays > STALE_AFTER_DAYS
          ? "is stale"
          : undefined;
    if (status !== undefined) stale = true;
    lines.push(
      `${asset} quote date ${date}${status === undefined ? "" : ` ${status}`}.`,
    );
  }

  // Limit the full Cartesian product. Sampled combinations cannot certify a stable result.
  if (groups.some(({ options }) => options.length === TIERS.length)) {
    lines.push(
      "Each unique draft right shares one tier across the package. Different rights vary independently across the quoted tiers because order can differ by round.",
    );
  }
  const combinationCount = groups.reduce(
    (total, { options }) => total * options.length,
    1,
  );
  const overLimit = combinationCount > MAX_COMBINATIONS;
  const completeGroups = groups.filter((group): group is PricedScenarioGroup =>
    group.options.every(
      ({ get, give }) => get !== undefined && give !== undefined,
    ),
  );
  const incomplete =
    missing.length > 0 ||
    caveats.length > 0 ||
    context.packageDiscount === true ||
    completeGroups.length !== groups.length ||
    overLimit;
  if (overLimit)
    lines.push(
      `Tier scenarios exceed the ${format(MAX_COMBINATIONS)} combination limit.`,
    );
  if (context.packageDiscount === true)
    lines.push("Sensitivity does not include the historical package discount.");

  let evaluatedCombinations = 0;
  let gapRange: [number, number] | undefined;
  const directions = new Set<DirectionalSide>();
  const reached = new Set<MarginBand>();
  if (!incomplete) {
    const evaluate = (index: number, get: number, give: number) => {
      const group = completeGroups[index];
      if (group !== undefined) {
        for (const option of group.options) {
          evaluate(index + 1, get + option.get, give + option.give);
        }
        return;
      }
      const gap = get - give;
      const margin = gap / (Math.max(get, give) || 1);
      const direction = directionFor(margin);
      reached.add(bandFor(margin));
      if (index === 1) {
        const tier = groups[0]?.options[evaluatedCombinations]?.tier;
        if (tier !== undefined) {
          lines.push(
            `With ${tier === "lowest" || tier === "highest" ? `that pick at its ${tier} price` : `a quoted ${tier} tier`}, market totals are ${format(get)} received and ${format(give)} sent (${DIRECTION_LABEL[direction]}).`,
          );
        }
      }
      directions.add(
        direction === "fair_preference_dependent"
          ? "fair"
          : direction.endsWith("_accept")
            ? "accept"
            : "decline",
      );
      evaluatedCombinations++;
      gapRange = gapRange
        ? [Math.min(gapRange[0], gap), Math.max(gapRange[1], gap)]
        : [gap, gap];
    };
    evaluate(0, priced.get, priced.give);
  }
  const combinations = bounded ? "price combinations" : "tier combinations";
  if (gapRange !== undefined && groups.length > 0) {
    lines.push(
      `Across ${format(evaluatedCombinations)} ${bounded ? "" : "quoted "}${combinations}, the market received-minus-sent gap ranges from ${format(gapRange[0])} to ${format(gapRange[1])}.`,
    );
  }

  const status: Status = stale
    ? "stale"
    : incomplete
      ? "incomplete"
      : directions.size === 1
        ? "stable"
        : // Wide bounds are missing evidence, not quotes that disagree.
          bounded
          ? "incomplete"
          : "mixed";
  const directionalSide =
    status === "stable" ? directions.values().next().value : undefined;
  if (status === "stable" && groups.length > 0) {
    lines.push(
      `All evaluated ${combinations} favor the same result (${directionalSide ?? "unavailable"}).`,
    );
  } else if (status === "mixed") {
    lines.push("Quoted tier scenarios change the price verdict.");
  } else if (status === "incomplete" && !incomplete) {
    lines.push(
      "The verdict depends on what a pick priced only as a whole round is worth.",
    );
  } else if (incomplete) {
    lines.push("Price coverage is incomplete.");
  }

  return {
    knownGet: priced.get,
    knownGive: priced.give,
    parityUnknownNet,
    groups,
    evaluatedCombinations,
    gapRange,
    status,
    directionalSide,
    supportsDirectionalVerdict:
      directionalSide === "accept" || directionalSide === "decline",
    bands: BANDS.filter((band) => reached.has(band)),
    lines,
  };
}
