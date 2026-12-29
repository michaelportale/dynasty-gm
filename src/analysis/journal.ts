import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { Asset, Trade } from "../domain/types.ts";
import type { Snapshot, ValueSource } from "../values/source.ts";
import type { ValueFormat, ValueTable } from "../values/dynastyprocess.ts";
import { STALE_AFTER_DAYS, type TradeScore } from "./evaluator.ts";
import {
  entries,
  journalDirectory,
  publish,
  readEntry,
} from "./journal-storage.ts";

const id = z.string().min(1),
  roster = z.number().int().positive();
const scopeSchema = z.object({ leagueId: id, userId: id, rosterId: roster });
const instant = z.iso.datetime({ offset: true });
const snap = z.object({
  sha: z.string().regex(/^[a-f0-9]{40}$/),
  committedAt: instant,
});
const asset = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("player"), playerId: id }),
  z.object({
    kind: z.literal("draft_pick"),
    season: roster,
    round: roster,
    originalRosterId: roster,
  }),
]);
const side = z.object({
  rosterId: roster,
  sends: z.array(z.object({ asset, toRosterId: roster })),
});
const decision = z.enum(["accept", "pass", "hold"]);
const assessment = z.object({
  status: z.enum(["supported", "withheld"]),
  cuts: z.array(id),
  picksAsOf: z.iso.date().optional(),
});
const recordSchema = z.object({
  version: z.literal(1),
  scope: scopeSchema,
  offerId: id,
  sides: z.array(side).min(2),
  unresolvedFaab: z.array(z.json()),
  observedAt: instant.nullable(),
  retrievedAt: instant.optional(),
  decidedAt: instant,
  decision,
  reason: id,
  outcome: z.literal("unknown"),
  market: z.object({
    snapshot: snap,
    format: z.enum(["1qb", "2qb"]),
    asOf: z.iso.date(),
  }),
  assessment: assessment.optional(),
  baseline: z
    .object({
      direction: id,
      marketGet: z.number(),
      marketGive: z.number(),
      summary: z.string(),
    })
    .catchall(z.json()),
  rosterEvidence: z.json(),
  offerEvidence: z.json(),
});
type Scope = z.infer<typeof scopeSchema>;
type Entry = z.infer<typeof recordSchema>;
export type ManagerDecision = z.infer<typeof decision>;
interface Options {
  directory?: string;
  now?: Date;
}
/** Whether a season's rookie draft had started, and when, if Sleeper says. */
export type RookieDraft =
  | { readonly started: false }
  | { readonly started: true; readonly at?: string };
interface ReviewOptions extends Options {
  /** Resolves to undefined when that season's draft cannot be seen. */
  rookieDraft?: (season: number) => Promise<RookieDraft | undefined>;
}
interface Input {
  trade: Trade;
  observedAt: string | null;
  retrievedAt?: string;
  decidedAt: string;
  decision: ManagerDecision;
  reason: string;
  unresolvedFaab: readonly unknown[];
  market: { snapshot: Snapshot; format: ValueFormat; asOf: string };
  assessment?: {
    status: "supported" | "withheld";
    cuts: readonly string[];
    picksAsOf?: string;
  };
  baseline: TradeScore;
  rosterEvidence: unknown;
  offerEvidence: unknown;
}
const DAY = 86400000;
function json(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown): unknown => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    if (
      Object.getPrototypeOf(item) !== Object.prototype &&
      Object.getPrototypeOf(item) !== null
    )
      throw new Error("Journal evidence must be plain JSON.");
    return Object.fromEntries(
      Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}
function hash(value: unknown) {
  return createHash("sha256").update(json(value)).digest("hex");
}
function order(a: unknown, b: unknown) {
  const x = json(a),
    y = json(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
function identity(r: Entry) {
  const cuts = r.assessment?.cuts ?? [];
  return hash([
    r.scope,
    r.offerId,
    r.sides,
    r.unresolvedFaab,
    r.decision,
    ...(cuts.length ? [cuts] : []),
  ]);
}
function checked(value: unknown): Entry {
  const parsed = recordSchema.safeParse(value);
  if (!parsed.success)
    throw new Error("Invalid decision journal record or evidence.");
  return parsed.data;
}
function times(r: Entry, now: Date) {
  const at = Date.parse(r.decidedAt);
  const retrieved = r.retrievedAt ? Date.parse(r.retrievedAt) : at;
  if (
    !Number.isFinite(now.getTime()) ||
    at > now.getTime() ||
    retrieved > at ||
    (r.observedAt !== null && Date.parse(r.observedAt) > retrieved) ||
    Date.parse(r.market.snapshot.committedAt) > at ||
    Date.parse(r.market.asOf) > Date.parse(r.market.snapshot.committedAt)
  )
    throw new Error(
      "Journal evidence or decision has an invalid or future time.",
    );
}
function read(folder: string, name: string, scope: Scope, now: Date): Entry {
  const envelope = z
    .object({ checksum: id, record: z.unknown() })
    .safeParse(readEntry(join(folder, name)));
  if (!envelope.success) throw new Error("Corrupt journal entry.");
  const r = checked(envelope.data.record);
  if (
    hash(r) !== envelope.data.checksum ||
    identity(r) + ".json" !== name ||
    hash(scope) !== hash(r.scope)
  )
    throw new Error("Journal entry integrity check failed.");
  times(r, now);
  return r;
}
export function saveDecision(
  scope: Scope,
  input: Input,
  options: Options = {},
): { id: string; created: boolean } {
  const scoped = scopeSchema.parse(scope);
  if (
    input.trade.leagueId !== scope.leagueId ||
    !input.trade.sides.some((s) => s.rosterId === scope.rosterId)
  )
    throw new Error("Offer is outside the journal league or roster scope.");
  const r = checked({
    version: 1,
    scope: scoped,
    offerId: input.trade.id,
    sides: input.trade.sides
      .map((s) => ({ ...s, sends: [...s.sends].sort(order) }))
      .sort((a, b) => a.rosterId - b.rosterId),
    unresolvedFaab: [...input.unresolvedFaab].sort(order),
    observedAt: input.observedAt,
    ...(input.retrievedAt && { retrievedAt: input.retrievedAt }),
    decidedAt: input.decidedAt,
    decision: input.decision,
    reason: input.reason.trim(),
    outcome: "unknown",
    market: input.market,
    ...(input.assessment && {
      assessment: {
        ...input.assessment,
        cuts: [...input.assessment.cuts].sort(),
      },
    }),
    baseline: input.baseline,
    rosterEvidence: input.rosterEvidence,
    offerEvidence: input.offerEvidence,
  });
  const cuts = r.assessment?.cuts ?? [];
  if (
    new Set(cuts).size !== cuts.length ||
    r.sides.some((side) =>
      side.sends.some(
        (t) => t.asset.kind === "player" && cuts.includes(t.asset.playerId),
      ),
    )
  )
    throw new Error(
      "Hypothetical cuts must be distinct from each other and the offered players.",
    );
  const now = options.now ?? new Date();
  times(r, now);
  const key = identity(r),
    name = key + ".json";
  const folder = journalDirectory(options.directory, hash(scoped), true);
  if (!folder) throw new Error("Journal directory unavailable.");
  const created = publish(folder, name, json({ record: r, checksum: hash(r) }));
  if (!created && read(folder, name, scoped, now).reason !== r.reason)
    throw new Error("Conflicting reason for an existing immutable decision.");
  return { id: key, created };
}
export function readDecisions(scope: Scope, options: Options = {}): Entry[] {
  const scoped = scopeSchema.parse(scope);
  const folder = journalDirectory(options.directory, hash(scoped), false);
  if (!folder) return [];
  return entries(folder)
    .map((name) => read(folder, name, scoped, options.now ?? new Date()))
    .sort((a, b) => Date.parse(a.decidedAt) - Date.parse(b.decidedAt));
}
export type SavedDecision = ReviewRow["record"];
export interface ReviewRow {
  record: Entry;
  cutoff: string;
  status: "immature" | "unavailable" | "graded";
  detail: string;
  grade?: "favorable" | "unfavorable" | "even";
  get?: number;
  give?: number;
  snapshot?: Snapshot;
}
function portfolio(r: Entry) {
  const legs = r.sides.flatMap((s) =>
    s.sends
      .filter(
        ({ toRosterId }) =>
          s.rosterId === r.scope.rosterId || toRosterId === r.scope.rosterId,
      )
      .map(({ asset }) => ({ asset, held: s.rosterId === r.scope.rosterId })),
  );
  for (const playerId of r.assessment?.cuts ?? [])
    legs.push({ asset: { kind: "player", playerId }, held: true });
  return legs;
}
function datedQuote(
  date: string | undefined,
  cutoff: string,
  published: string,
  earliest?: string,
): boolean {
  if (!date || !z.iso.date().safeParse(date).success) return false;
  const day = (time: string) => new Date(time).toISOString().slice(0, 10);
  return (
    date <= day(published) &&
    date <= day(cutoff) &&
    (!earliest || date >= day(earliest)) &&
    Date.parse(day(cutoff)) - Date.parse(date) <= STALE_AFTER_DAYS * DAY
  );
}
/**
 * Whether this season's picks were still picks at the cutoff. Until a league
 * renews, Sleeper shows no draft for the new season, so before April, when
 * the NFL draft is still ahead, an unseen one is assumed not to have started.
 */
async function picksUnused(
  season: number,
  cutoff: string,
  draft: ReviewOptions["rookieDraft"],
): Promise<"yes" | "assumed" | "no"> {
  const year = new Date(cutoff).getUTCFullYear();
  if (season !== year) return season > year ? "yes" : "no";
  const state = await draft?.(season);
  if (state === undefined)
    return new Date(cutoff).getUTCMonth() < 3 ? "assumed" : "no";
  if (!state.started) return "yes";
  return state.at !== undefined && Date.parse(state.at) > Date.parse(cutoff)
    ? "yes"
    : "no";
}
interface Range {
  readonly low: number;
  readonly value: number;
  readonly high: number;
}
/**
 * One price when the source lists the class by year. A class listed by slot or
 * by third is valued as `ValueTable.pick` values it, with the range its slot
 * could cover, because the review does not know where the pick will fall.
 */
function pickQuote(
  values: ValueTable,
  season: number,
  round: number,
  size: number | undefined,
): Range | undefined {
  const listed = values.pickClass(season, round)?.value;
  if (listed !== undefined) return { low: listed, value: listed, high: listed };
  const value = values.pick(season, round, size)?.value;
  const thirds = (["early", "mid", "late"] as const).map(
    (tier) => values.pickScenario(season, round, tier, size)?.value,
  );
  if (value === undefined || !thirds.every((third) => third !== undefined))
    return undefined;
  return { low: Math.min(...thirds), value, high: Math.max(...thirds) };
}
async function total(
  r: Entry,
  cutoff: string,
  values: ValueTable,
  published: string,
  draft: ReviewOptions["rookieDraft"],
): Promise<{ get: number; give: number; notes: string } | string> {
  const sums = {
    get: { low: 0, value: 0, high: 0 },
    give: { low: 0, value: 0, high: 0 },
  };
  // Teams in the league, from the rosters saved with the decision.
  const size = z
    .object({ rosters: z.array(z.unknown()).min(1) })
    .safeParse(r.rosterEvidence).data?.rosters.length;
  let assumed: number | undefined;
  for (const { asset: a, held } of portfolio(r)) {
    const date = a.kind === "player" ? values.asOf : values.picksAsOf;
    if (!datedQuote(date, cutoff, published, r.decidedAt))
      return "An asset quote is undated or outside its review window.";
    let quote: Range | undefined;
    if (a.kind === "player") {
      const value = values.player(a.playerId)?.value;
      if (value !== undefined) quote = { low: value, value, high: value };
    } else {
      const unused = await picksUnused(a.season, cutoff, draft);
      if (unused === "assumed") assumed = a.season;
      if (unused === "no")
        return "Pick exercise or drafted player at the cutoff is unverified.";
      quote = pickQuote(values, a.season, a.round, size);
    }
    if (quote === undefined || !Number.isFinite(quote.value) || quote.low < 0)
      return "An asset lacks a covered market quote.";
    const side = held ? sums.give : sums.get;
    side.low += quote.low;
    side.value += quote.value;
    side.high += quote.high;
  }
  const { get, give } = sums;
  const ranged = get.low !== get.high || give.low !== give.high;
  if (
    ranged &&
    Math.sign(get.low - give.high) !== Math.sign(get.high - give.low)
  )
    return "The grade depends on where in the round a pick falls.";
  return {
    get: get.value,
    give: give.value,
    notes:
      (ranged
        ? " The pick's slot is not known here; early, middle and late prices all give this grade."
        : "") +
      (assumed === undefined
        ? ""
        : ` Assumes the ${String(assumed)} rookie draft had not started; its state could not be seen.`),
  };
}
export async function reviewDecisions(
  scope: Scope,
  /** Days after each decision, or one date that every decision is graded at. */
  horizon: number | { until: string },
  source: Pick<ValueSource, "asOf" | "table">,
  options: ReviewOptions = {},
): Promise<ReviewRow[]> {
  if (typeof horizon === "number") {
    if (!Number.isSafeInteger(horizon) || horizon < 1)
      throw new Error("Review days must be a positive whole number.");
  } else if (!z.iso.date().safeParse(horizon.until).success)
    throw new Error("The review date must be a calendar date, YYYY-MM-DD.");
  const now = options.now ?? new Date(),
    rows: ReviewRow[] = [];
  for (const record of readDecisions(scope, { ...options, now })) {
    const time =
      typeof horizon === "number"
        ? Date.parse(record.decidedAt) + horizon * DAY
        : Date.parse(horizon.until + "T23:59:59.999Z");
    if (!Number.isFinite(new Date(time).getTime()))
      throw new Error("Review horizon exceeds the supported date range.");
    const cutoff = new Date(time).toISOString();
    const base = { record, cutoff };
    if (Date.parse(record.decidedAt) > time) {
      rows.push({
        ...base,
        status: "immature",
        detail: "Decided after the --until date.",
      });
      continue;
    }
    if (time > now.getTime()) {
      rows.push({
        ...base,
        status: "immature",
        detail: "Horizon has not elapsed.",
      });
      continue;
    }
    if (record.unresolvedFaab.length) {
      rows.push({
        ...base,
        status: "unavailable",
        detail: "FAAB has no market valuation.",
      });
      continue;
    }
    try {
      const snapshot = await source.asOf(cutoff);
      if (
        !snapshot ||
        !snap.safeParse(snapshot).success ||
        Date.parse(snapshot.committedAt) > time ||
        Date.parse(snapshot.committedAt) < Date.parse(record.decidedAt)
      ) {
        rows.push({
          ...base,
          status: "unavailable",
          detail: "No dated post-decision market snapshot by the cutoff.",
        });
        continue;
      }
      const values = await source.table(snapshot, record.market.format);
      if (values.format !== record.market.format) {
        rows.push({
          ...base,
          snapshot,
          status: "unavailable",
          detail: "Dated market table is outside the review window or format.",
        });
        continue;
      }
      const sums = await total(
        record,
        cutoff,
        values,
        snapshot.committedAt,
        options.rookieDraft,
      );
      if (typeof sums === "string") {
        rows.push({ ...base, snapshot, status: "unavailable", detail: sums });
        continue;
      }
      const difference =
        record.decision === "accept"
          ? sums.get - sums.give
          : sums.give - sums.get;
      rows.push({
        ...base,
        get: sums.get,
        give: sums.give,
        snapshot,
        status: "graded",
        grade:
          difference === 0
            ? "even"
            : difference > 0
              ? "favorable"
              : "unfavorable",
        detail:
          "Market comparison of the offered assets against holding." +
          sums.notes,
      });
    } catch {
      rows.push({
        ...base,
        status: "unavailable",
        detail: "Archived valuation evidence could not be loaded.",
      });
    }
  }
  return rows;
}
function initialBaseline(r: Entry): string {
  const evidence = z
    .object({
      assessment: z.string().optional(),
      priceStatus: z.string().optional(),
    })
    .safeParse(r.offerEvidence);
  const score = z
    .object({
      confidence: z.enum(["high", "medium"]),
      gets: z.array(
        z.object({
          market: z.number().nonnegative(),
          notes: z.array(z.string()),
        }),
      ),
      gives: z.array(
        z.object({
          market: z.number().nonnegative(),
          notes: z.array(z.string()),
        }),
      ),
    })
    .safeParse(r.baseline);
  const timely = portfolio(r).every(({ asset }) =>
    datedQuote(
      asset.kind === "player" ? r.market.asOf : r.assessment?.picksAsOf,
      r.decidedAt,
      r.market.snapshot.committedAt,
    ),
  );
  if (
    !timely ||
    !score.success ||
    score.data.gets
      .concat(score.data.gives)
      .some((x) => x.notes.includes("no value")) ||
    r.unresolvedFaab.length ||
    r.assessment?.status === "withheld" ||
    evidence.data?.assessment === "withheld" ||
    (evidence.data?.priceStatus && evidence.data.priceStatus !== "stable")
  )
    return "Initial baseline withheld because the recorded evidence did not support a complete directional assessment.";
  // Entries saved before the verdict followed market value alone carry no
  // `basis`; their totals included the age and need adjustments.
  const basis =
    r.baseline.basis === "market"
      ? "market value only"
      : "included the old age and need adjustments";
  return `Initial baseline (${basis}): ${r.baseline.direction}; market receive ${String(r.baseline.marketGet)}, give ${String(r.baseline.marketGive)}. ${r.baseline.summary}`;
}
const handEntered = z.object({ source: z.literal("hand-entered") });
/** How a report refers to the teams and assets of a saved decision. */
export interface DecisionNames {
  readonly roster: (id: number) => string;
  readonly asset: (asset: Asset) => string;
}
const BY_ID: DecisionNames = {
  roster: (id) => `Roster ${String(id)}`,
  asset: (a) =>
    a.kind === "player"
      ? "player " + a.playerId
      : String(a.season) +
        " round " +
        String(a.round) +
        " from roster " +
        String(a.originalRosterId),
};
export function renderDecisionReview(
  rows: readonly ReviewRow[],
  names: DecisionNames = BY_ID,
): string[] {
  // A player without a name keeps the form each line has always used.
  const player = (playerId: string, unnamed: string) => {
    const asset = { kind: "player", playerId } as const;
    const label = names.asset(asset);
    return label === `player:${playerId}` || label === BY_ID.asset(asset)
      ? unnamed
      : label;
  };
  if (!rows.length)
    return ["No saved decisions for this league, account and roster."];
  return rows.flatMap((r) => [
    `Offer ${r.record.offerId} • ${r.record.decision} on ${r.record.decidedAt} • cutoff ${r.cutoff} • ${r.grade ?? r.status}. ${r.detail} Actual outcome unknown.`,
    `Reason: ${r.record.reason}`,
    handEntered.safeParse(r.record.offerEvidence).success
      ? "Hand-entered; no offer was observed."
      : r.record.retrievedAt
        ? `Source observation ${r.record.observedAt ?? "unavailable"}, retrieved ${r.record.retrievedAt}.`
        : `Recorded observation ${r.record.observedAt ?? "unavailable"}. Separate retrieval time unavailable.`,
    `Initial market: DynastyProcess ${r.record.market.format} • player quotes ${r.record.market.asOf}${r.record.assessment?.picksAsOf ? ", pick quotes " + r.record.assessment.picksAsOf : ""} (${r.record.market.snapshot.sha}).`,
    initialBaseline(r.record),
    ...(r.record.assessment?.cuts.length
      ? [
          "Hypothetical cuts if accepting (retained when holding): " +
            r.record.assessment.cuts.map((id) => player(id, id)).join(", "),
        ]
      : []),
    ...r.record.sides.flatMap((s) =>
      s.sends.map(
        ({ asset: a, toRosterId }) =>
          `${names.roster(s.rosterId)} → ${names.roster(toRosterId)}: ${a.kind === "player" ? player(a.playerId, "player " + a.playerId) : names.asset(a)}`,
      ),
    ),
    ...(r.record.unresolvedFaab.length
      ? ["Unresolved FAAB: " + json(r.record.unresolvedFaab)]
      : []),
    ...(r.get === undefined
      ? []
      : [
          `Horizon market value: receive ${String(r.get)}, hold ${String(r.give)}.`,
        ]),
    ...(r.snapshot
      ? [
          `Horizon source: DynastyProcess ${r.snapshot.sha} published ${r.snapshot.committedAt}.`,
        ]
      : []),
  ]);
}
