import { join } from "node:path";
import { z } from "zod";
import type { Asset } from "../domain/types.ts";
import {
  canonical,
  hash,
  isEntryName,
  journalDirectory,
  listed,
  publish,
  readEntry,
} from "./journal-storage.ts";
import { assetShapes } from "./journal.ts";

export type Temperature = "hot" | "warm" | "cool" | "cold";
export interface TalkAsset {
  readonly asset: Asset;
  readonly label: string;
  readonly originalUserId?: string;
}
export interface TalkSide {
  readonly assets: readonly TalkAsset[];
  readonly loose?: string;
}
export interface Mood {
  readonly temperature?: Temperature;
  readonly said?: string;
}
export interface RoundContent {
  readonly leaguemate: { readonly userId: string; readonly name: string };
  readonly date: string; // YYYY-MM-DD
  readonly give?: TalkSide;
  readonly get?: TalkSide;
  readonly me?: Mood;
  readonly them?: Mood;
  readonly ended?:
    { readonly as: "died"; readonly reason: string } | { readonly as: "offer" };
}
interface EntryBase {
  readonly version: 1;
  readonly id: string;
  readonly scope: { readonly leagueId: string; readonly userId: string };
  /** One more than the highest readable. Entries sort by loggedAt, then this. */
  readonly sequence: number;
  readonly loggedAt: string;
}
export type TalkEntry =
  | (EntryBase & {
      readonly kind: "round";
      readonly content: RoundContent;
      /** Null on the first round, whose own ID names the talk. */
      readonly talkId: string | null;
      readonly corrects?: string;
    })
  | (EntryBase & {
      readonly kind: "retraction";
      readonly retracts: string;
      readonly reason: string;
    });
/** Omits per member, so each kind keeps its own fields. */
type Draft<T> = T extends unknown ? Omit<T, "id" | "version"> : never;
export type NewTalkEntry = Draft<TalkEntry>;
export interface LogOptions {
  readonly directory?: string;
}

const text = z.string().min(1);
const scopeShape = { leagueId: text, userId: text };
const talkAsset = z.strictObject({
  asset: z.discriminatedUnion("kind", [
    z.strictObject(assetShapes.player),
    z.strictObject(assetShapes.draftPick),
  ]),
  label: text,
  originalUserId: text.exactOptional(),
});
const side = z.strictObject({
  assets: z.array(talkAsset),
  loose: text.exactOptional(),
});
const mood = z.strictObject({
  temperature: z.enum(["hot", "warm", "cool", "cold"]).exactOptional(),
  said: text.exactOptional(),
});
const content = z.strictObject({
  leaguemate: z.strictObject({ userId: text, name: text }),
  date: z.iso.date(),
  give: side.exactOptional(),
  get: side.exactOptional(),
  me: mood.exactOptional(),
  them: mood.exactOptional(),
  ended: z
    .discriminatedUnion("as", [
      z.strictObject({ as: z.literal("died"), reason: text }),
      z.strictObject({ as: z.literal("offer") }),
    ])
    .exactOptional(),
});
const base = {
  version: z.literal(1),
  scope: z.strictObject(scopeShape),
  sequence: z.number().int().positive(),
  loggedAt: z.iso.datetime({ offset: true }),
};
const recordSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...base,
    kind: z.literal("round"),
    content,
    talkId: text.nullable(),
    corrects: text.exactOptional(),
  }),
  z.strictObject({
    ...base,
    kind: z.literal("retraction"),
    retracts: text,
    reason: text,
  }),
]);
type StoredRecord = z.infer<typeof recordSchema>;
const envelope = z.strictObject({ checksum: text, record: z.unknown() });

/** Talks have their own folder, so they never sit among decisions. */
function talkFolder(
  scope: TalkEntry["scope"],
  options: LogOptions,
  create: boolean,
): string | undefined {
  // Extra keys on a caller's scope must not lead to another folder.
  const scoped = z.object(scopeShape).parse(scope);
  return journalDirectory(options.directory, hash(["talks", scoped]), create);
}
/**
 * The time logged is left out, so the same round saved again with the same
 * sequence is one file. With a later sequence it is a new round.
 */
function identity(record: StoredRecord): string {
  return hash({ ...record, loggedAt: undefined });
}
/** Refusals about the file itself. Any other system error may pass. */
const UNSAFE = ["EACCES", "EPERM", "ELOOP"];
/** Undefined when anything about the file does not fit. */
function read(
  folder: string,
  name: string,
  scope: TalkEntry["scope"],
): TalkEntry | undefined {
  if (!isEntryName(name)) return undefined;
  try {
    const stored = envelope.parse(readEntry(join(folder, name)));
    const record = recordSchema.parse(stored.record);
    if (
      hash(record) !== stored.checksum ||
      identity(record) + ".json" !== name ||
      hash(record.scope) !== hash(scope)
    )
      return undefined;
    return { ...record, id: name.slice(0, -".json".length) };
  } catch (e) {
    // The disk or the process failed, which says nothing about this file.
    if (
      e instanceof Error &&
      "code" in e &&
      typeof e.code === "string" &&
      !UNSAFE.includes(e.code)
    )
      throw e;
    // Parse errors quote the file, so none of them may travel further.
    return undefined;
  }
}
/** What an unread correction or withdrawal can do to a round that is shown. */
export const OLD_FORM =
  "A corrected or withdrawn round may show in its old form.";
/** What to say about each of `readTalkLog`'s damaged files. */
export function damagedNote(id: string): string {
  // The file may be a correction or a retraction, and nothing can say which.
  return `A saved entry is damaged and was left out: ${id}. ${OLD_FORM}`;
}
export function readTalkLog(
  scope: TalkEntry["scope"],
  options: LogOptions = {},
): { entries: TalkEntry[]; damaged: string[] } {
  const entries: TalkEntry[] = [],
    damaged: string[] = [];
  const folder = talkFolder(scope, options, false);
  if (!folder) return { entries, damaged };
  for (const name of listed(folder)) {
    const entry = read(folder, name, scope);
    if (entry) entries.push(entry);
    else damaged.push(name.slice(0, 8));
  }
  entries.sort(
    (a, b) =>
      Date.parse(a.loggedAt) - Date.parse(b.loggedAt) ||
      a.sequence - b.sequence,
  );
  return { entries, damaged: damaged.sort() };
}
export function saveTalkEntry(
  entry: NewTalkEntry,
  options: LogOptions = {},
): { entry: TalkEntry; created: boolean } {
  // The parser's own error can repeat an unknown key, which may be a name.
  const parsed = recordSchema.safeParse({ ...entry, version: 1 });
  if (!parsed.success) throw new Error("Invalid trade talk entry.");
  const record = parsed.data,
    id = identity(record),
    name = id + ".json";
  const folder = talkFolder(record.scope, options, true);
  if (!folder) throw new Error("Journal directory unavailable.");
  const created = publish(
    folder,
    name,
    canonical({ record, checksum: hash(record) }),
    "This may have been saved. Run `talks` to check before you run the command again.",
  );
  if (created) return { entry: { ...record, id }, created };
  const saved = read(folder, name, record.scope);
  if (!saved) throw new Error(`A saved round is damaged: ${id.slice(0, 8)}.`);
  return { entry: saved, created };
}
