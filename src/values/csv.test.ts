import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseCsv, ValueDataError } from "./csv.ts";

describe("parseCsv", () => {
  it("reads quoted fields, embedded commas, doubled quotes, and CRLF", () => {
    assert.deepEqual(
      parseCsv('"name","note",n\r\n"Runner, Alpha","said ""hi""",1\r\nb,,2\n'),
      [
        { name: "Runner, Alpha", note: 'said "hi"', n: "1" },
        { name: "b", note: "", n: "2" },
      ],
    );
  });

  it("returns no rows for an empty file or a header alone", () => {
    assert.deepEqual(parseCsv(""), []);
    assert.deepEqual(parseCsv("a,b\n"), []);
  });

  it("keeps a final row that has no trailing newline", () => {
    assert.deepEqual(parseCsv("a,b\n1,2"), [{ a: "1", b: "2" }]);
  });

  it("rejects a row whose field count differs from the header", () => {
    assert.throws(() => parseCsv("a,b\n1,2,3\n"), ValueDataError);
    assert.throws(() => parseCsv("a,b\n1\n"), ValueDataError);
  });

  it("rejects a file that ends inside a quoted field", () => {
    assert.throws(() => parseCsv('a\n"unfinished\n'), ValueDataError);
  });
});
