import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";

import { getJson, getText, isAllowedUrl, NetworkError } from "./net.ts";
import { fakeFetch, SHA_NEW } from "./testing/fixtures.ts";

const LEAGUE = "https://api.sleeper.app/v1/league/100000000000000001";

describe("isAllowedUrl", () => {
  it("allows the fixed public Sleeper and DynastyProcess reads", () => {
    for (const url of [
      LEAGUE,
      `${LEAGUE}/rosters`,
      `${LEAGUE}/drafts`,
      `${LEAGUE}/users`,
      `${LEAGUE}/matchups/14`,
      "https://api.sleeper.app/v1/state/nfl",
      `${LEAGUE}/winners_bracket`,
      `${LEAGUE}/transactions/1`,
      `${LEAGUE}/transactions/18`,
      "https://api.sleeper.app/v1/draft/200000000000000001",
      "https://api.sleeper.app/v1/draft/200000000000000001/picks",
      "https://api.github.com/repos/dynastyprocess/data/commits?path=files/values-players.csv&per_page=100&page=3",
      `https://raw.githubusercontent.com/dynastyprocess/data/${SHA_NEW}/files/values-picks.csv`,
      `https://raw.githubusercontent.com/dynastyprocess/data/${SHA_NEW}/files/db_playerids.csv`,
    ]) {
      assert.equal(isAllowedUrl(url), true, url);
    }
  });

  it("refuses everything else", () => {
    for (const url of [
      "https://sleeper.com/graphql",
      "https://api.sleeper.app/v1/players/nfl",
      `${LEAGUE}/transactions/0`,
      `${LEAGUE}/transactions/19`,
      `${LEAGUE}/matchups/19`,
      `${LEAGUE}/matchups/14?extra=1`,
      "https://api.sleeper.app/v1/state/nba",
      `${LEAGUE}/losers_bracket`,
      `${LEAGUE}/rosters?extra=1`,
      LEAGUE.replace("https:", "http:"),
      LEAGUE.replace("api.sleeper.app", "api.sleeper.app.example.com"),
      "https://api.github.com/repos/dynastyprocess/data/commits?path=files/values-players.csv&per_page=100&page=1&sha=x",
      "https://api.github.com/repos/someone/else/commits?path=files/values-players.csv&per_page=100&page=1",
      `https://raw.githubusercontent.com/dynastyprocess/data/master/files/values-picks.csv`,
      `https://raw.githubusercontent.com/dynastyprocess/data/${SHA_NEW}/files/../../secret.csv`,
      `https://raw.githubusercontent.com/dynastyprocess/data/${SHA_NEW}/files/database.csv`,
    ]) {
      assert.equal(isAllowedUrl(url), false, url);
    }
  });
});

describe("getText", () => {
  it("never calls fetch for a URL outside the allowlist", async () => {
    const fetchImpl = fakeFetch({});
    await assert.rejects(
      getText("https://sleeper.com/graphql", fetchImpl),
      NetworkError,
    );
    assert.deepEqual(fetchImpl.calls, []);
  });

  it("sends a plain GET: no credentials, no redirects, no session header", async () => {
    const fetchImpl = fakeFetch({ [LEAGUE]: "ok" });
    assert.equal(await getText(LEAGUE, fetchImpl), "ok");
    const [init] = fetchImpl.inits;
    assert.ok(init);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(init.body, undefined);
    assert.deepEqual(init.headers, {
      "User-Agent": "dynasty-gm-readonly/0.1",
    });
  });

  it("reports an HTTP error by host only, without the path or the body", async () => {
    await assert.rejects(getText(`${LEAGUE}/rosters`, fakeFetch({})), {
      name: "NetworkError",
      message: "api.sleeper.app returned HTTP 404. Retry later.",
    });
  });

  it("reports a failed connection without the underlying error", async () => {
    await assert.rejects(
      getText(LEAGUE, () => Promise.reject(new Error(`secret ${LEAGUE}`))),
      {
        name: "NetworkError",
        message:
          "Could not reach api.sleeper.app. Check the connection and retry.",
      },
    );
  });

  it("stops reading an oversized response", async () => {
    await assert.rejects(
      getText(LEAGUE, fakeFetch({ [LEAGUE]: "x".repeat(2000) }), 1000),
      /oversized response/,
    );
  });

  it("rejects bytes that are not valid UTF-8", async () => {
    const invalid = () => Promise.resolve(new Response(new Uint8Array([0xff])));
    await assert.rejects(getText(LEAGUE, invalid), /unreadable response/);
  });
});

describe("getJson", () => {
  const schema = z.object({ league_id: z.string() });

  it("returns validated data", async () => {
    const fetchImpl = fakeFetch({ [LEAGUE]: { league_id: "1", extra: true } });
    assert.deepEqual(await getJson(LEAGUE, schema, fetchImpl), {
      league_id: "1",
    });
  });

  it("rejects the wrong shape or non-JSON without echoing the payload", async () => {
    for (const body of [{ league_id: 7, secret: "private" }, "not json"]) {
      await assert.rejects(
        getJson(LEAGUE, schema, fakeFetch({ [LEAGUE]: body })),
        {
          name: "NetworkError",
          message: "api.sleeper.app returned unexpected data.",
        },
      );
    }
  });
});
