/** End index (exclusive) of the string literal that starts at `start`. */
function stringEnd(text: string, start: number): number {
  let end = start + 1;
  while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
  return end + 1;
}

function lineCommentEnd(text: string, start: number): number {
  let index = start;
  while (index < text.length && text[index] !== "\n") index += 1;
  return index;
}

function blockCommentEnd(text: string, start: number): number {
  const end = text.indexOf("*/", start + 2);
  return end === -1 ? text.length : end + 2;
}

/** Drops comments and trailing commas, keeping string literals untouched. */
function toJson(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index] as string;
    const next = text[index + 1];
    if (char === '"') {
      const end = stringEnd(text, index);
      out += text.slice(index, end);
      index = end;
    } else if (char === "/" && next === "/") {
      index = lineCommentEnd(text, index);
    } else if (char === "/" && next === "*") {
      index = blockCommentEnd(text, index);
    } else {
      // Outside a string a comma here is a separator: a string would end in a quote.
      if (char === "}" || char === "]") out = out.trimEnd().replace(/,$/, "");
      out += char;
      index += 1;
    }
  }
  return out;
}

/** Parses JSON with comments and trailing commas, as tsconfig allows. Returns null when it is not JSON. */
export function parseJsonc(text: string): unknown {
  const out = toJson(text);
  try {
    return JSON.parse(out.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}
