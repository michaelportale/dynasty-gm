import assert from "node:assert/strict";
import { it } from "node:test";
import { compareIncoming, type ComparableBid } from "./competing-offers.ts";

const bid = (id: string, assets: string[]): ComparableBid => ({
  id,
  partner: "Manager A",
  sends: assets.map((key) => ({ key, label: key })),
  gives: assets.join(" + "),
  receives: "An offered return",
  price: "market delta +120",
});
it("groups only direct competitors and preserves complete terms and pick origin", () => {
  const lines = compareIncoming(
    [
      bid("A", ["2028:1:2"]),
      bid("B", ["2028:1:2", "2028:1:3"]),
      bid("C", ["2028:1:3"]),
      bid("D", ["2028:1:4"]),
    ],
    "2026-11-13",
  ).join("\n");
  assert.match(lines, /Hold.*2028:1:2/);
  assert.match(lines, /Hold.*2028:1:3/);
  assert.match(lines, /B.*2028:1:2 \+ 2028:1:3.*An offered return/);
  assert.doesNotMatch(lines, /2028:1:4/);
  assert.equal(
    compareIncoming([bid("E", ["2028:1:2"]), bid("F", ["2028:1:3"])], "date")
      .length,
    0,
  );
});
