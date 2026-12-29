/**
 * The only place the TypeScript code opens a network connection.
 *
 * Read-only by construction: GET only, no credentials or cookies, a fixed
 * allowlist of URL shapes, no redirects, a response size cap, and
 * application-authored errors that never echo a URL path (paths contain the
 * private league ID) or an upstream body.
 */
import type { z } from "zod";

/** Safe, application-authored messages only. */
export class NetworkError extends Error {
  override readonly name = "NetworkError";
}

const ALLOWED: readonly RegExp[] = [
  // Public Sleeper reads (no session): league, rosters, league users (names
  // for recon, review, talk, talks and evaluate only), drafts, playoff bracket,
  // weekly matchups and transactions, and the NFL week.
  /^https:\/\/api\.sleeper\.app\/v1\/league\/\d{1,24}(\/(rosters|users|traded_picks|drafts|winners_bracket|(?:matchups|transactions)\/([1-9]|1[0-8])))?$/,
  /^https:\/\/api\.sleeper\.app\/v1\/state\/nfl$/,
  /^https:\/\/api\.sleeper\.app\/v1\/draft\/\d{1,24}(\/picks)?$/,
  // DynastyProcess open data: the commit list for the values file, and files at a commit.
  /^https:\/\/api\.github\.com\/repos\/dynastyprocess\/data\/commits\?path=files\/values-players\.csv&per_page=100&page=\d{1,2}$/,
  /^https:\/\/raw\.githubusercontent\.com\/dynastyprocess\/data\/[0-9a-f]{40}\/files\/(values-players|values-picks|db_playerids)\.csv$/,
];

export function isAllowedUrl(url: string): boolean {
  return ALLOWED.some((pattern) => pattern.test(url));
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const MAX_BYTES = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export async function getText(
  url: string,
  fetchImpl: Fetch = fetch,
  maxBytes: number = MAX_BYTES,
): Promise<string> {
  if (!isAllowedUrl(url)) {
    throw new NetworkError(
      "This tool only reads its fixed Sleeper and DynastyProcess endpoints.",
    );
  }
  const host = new URL(url).host;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(30_000),
      headers: { "User-Agent": "dynasty-gm-readonly/0.1" },
    });
  } catch {
    throw new NetworkError(
      `Could not reach ${host}. Check the connection and retry.`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new NetworkError(
      `${host} returned HTTP ${String(response.status)}. Retry later.`,
    );
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    const reader = response.body?.getReader();
    while (reader && total <= maxBytes) {
      const chunk: { done: boolean; value?: unknown } = await reader.read();
      if (chunk.done || !(chunk.value instanceof Uint8Array)) break;
      total += chunk.value.byteLength;
      chunks.push(chunk.value);
    }
    await reader?.cancel();
    if (total <= maxBytes) return utf8.decode(Buffer.concat(chunks));
  } catch {
    throw new NetworkError(`${host} returned an unreadable response.`);
  }
  throw new NetworkError(
    `${host} returned an oversized response; the read was stopped.`,
  );
}

/** Fetches JSON and validates it; a mismatch never echoes the payload. */
export async function getJson<T>(
  url: string,
  schema: z.ZodType<T>,
  fetchImpl: Fetch = fetch,
): Promise<T> {
  const text = await getText(url, fetchImpl);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new NetworkError(`${new URL(url).host} returned unexpected data.`);
  }
  return result.data;
}
