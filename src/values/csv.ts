/** Raised for value-source files that do not have the expected shape. */
export class ValueDataError extends Error {
  override readonly name = "ValueDataError";
}

/**
 * Minimal RFC 4180 reader: quoted fields, doubled quotes, LF or CRLF. Returns
 * one record per row keyed by the header. A row whose field count differs from
 * the header is an error rather than silently shifted columns.
 */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (quoted) {
      if (char !== '"') field += char;
      else if (text.charAt(i + 1) === '"') field += text.charAt(++i);
      else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text.charAt(i + 1) === "\n") i++;
      rows.push([...row, field]);
      row = [];
      field = "";
    } else field += char;
  }
  if (quoted) throw new ValueDataError("CSV ends inside a quoted field.");
  if (field !== "" || row.length > 0) rows.push([...row, field]);

  const [header, ...body] = rows;
  if (header === undefined) return [];
  return body
    .filter((cells) => cells.length > 1 || cells[0] !== "")
    .map((cells) => {
      if (cells.length !== header.length) {
        throw new ValueDataError("CSV row does not match its header.");
      }
      return Object.fromEntries(
        header.map((name, index) => [name, cells[index] ?? ""]),
      );
    });
}
