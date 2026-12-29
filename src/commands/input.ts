import type { Asset, DraftPickAsset, RosterId } from "../domain/types.ts";
import type { ValueTable } from "../values/dynastyprocess.ts";
/** Safe, user-facing messages only. */
export class CliError extends Error {
  override readonly name = "CliError";
}

const PICK =
  /^(\d{4}) (?:round )?(\d)(?:st|nd|rd|th)?(?: pick)?(?: from roster (\d+))?$/i;

/** Turns "Player A, 2027 1st from roster 4" into assets. */
export function parseAssets(
  text: string,
  values: ValueTable,
  senderRosterId: RosterId,
): Asset[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part): Asset => {
      const pick = PICK.exec(part);
      if (pick) {
        return {
          kind: "draft_pick",
          season: Number(pick[1]),
          round: Number(pick[2]),
          originalRosterId:
            pick[3] === undefined ? senderRosterId : Number(pick[3]),
        };
      }
      const explicit = /^player:([A-Za-z0-9_-]+)$/i.exec(part);
      if (explicit?.[1]) return { kind: "player", playerId: explicit[1] };
      const [playerId, ...more] = values.findByName(part);
      if (playerId === undefined || more.length > 0) {
        throw new CliError(
          playerId === undefined
            ? `No valued player is named "${part}". Check the spelling or use player:<Sleeper ID> for an unlisted player.`
            : `More than one valued player is named "${part}".`,
        );
      }
      return { kind: "player", playerId };
    });
}

/** Exact assets, plus the parts too vague to save exactly. */
export function parsePackage(
  text: string,
  values: ValueTable,
  sender: RosterId,
  heldPicks: (
    season: number,
    round: number,
  ) => readonly DraftPickAsset[] | undefined,
): { assets: Asset[]; vague: string[]; assumed: DraftPickAsset[] } {
  const parts = text.split(",").flatMap((part) => {
    const typed = part.trim();
    return parseAssets(typed, values, sender).map((asset) => ({
      typed,
      asset,
      bare: PICK.test(typed) && !/ from roster /i.test(typed),
    }));
  });
  const assets: Asset[] = [],
    vague: string[] = [],
    assumed: DraftPickAsset[] = [];
  for (const { typed, asset, bare } of parts) {
    if (asset.kind === "player" || !bare) {
      assets.push(asset);
      continue;
    }
    const { season, round } = asset;
    // Two picks named and one held: the held one cannot stand for both.
    const alike = parts.filter(
      (p) =>
        p.asset.kind === "draft_pick" &&
        p.asset.season === season &&
        p.asset.round === round,
    );
    const [held, ...more] =
      alike.length === 1 ? (heldPicks(season, round) ?? []) : [];
    if (held && more.length === 0) {
      assets.push(held);
      assumed.push(held);
    } else vague.push(typed);
  }
  return { assets, vague, assumed };
}

/** The calendar date where this runs, YYYY-MM-DD. */
export function localDate(time: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(time.getFullYear())}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** "12 Nov", read from the text so that no time zone can move it. */
export function day(date: string): string {
  const [, month, dayOfMonth] = date.split("-");
  return `${String(Number(dayOfMonth))} ${MONTHS[Number(month) - 1] ?? ""}`;
}
/** "12 Nov 2026" */
export function fullDay(date: string): string {
  return `${day(date)} ${date.slice(0, 4)}`;
}

export function journalError(error: unknown): CliError {
  if (error instanceof Error && !("code" in error) && error.name === "Error")
    return new CliError(error.message);
  return new CliError(
    "The private journal could not be read or updated. Check its path, permissions, and evidence.",
  );
}

/** The one roster this account owns. */
export function accountRoster(
  rosters: readonly {
    roster_id: number;
    owner_id?: string | null | undefined;
  }[],
  userId: string,
) {
  const mine = rosters.filter((r) => r.owner_id === userId);
  if (mine.length !== 1 || !mine[0])
    throw new CliError(
      "Your account must own exactly one roster in this league.",
    );
  return mine[0].roster_id;
}
