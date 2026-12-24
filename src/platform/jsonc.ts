/** Index past the whitespace and comments at `from` in JSON with comments. */
export function skipTrivia(text: string, from: number): number {
  let i = from;
  for (;;) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? text.length : end + 1;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else return i;
  }
}

/** JSON with comments as plain JSON: comments and trailing commas removed (strings kept). */
export function stripJsonc(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (text.startsWith("//", i) || text.startsWith("/*", i)) {
      const end = skipTrivia(text, i);
      out += " ";
      i = end - 1;
    } else if (c === ",") {
      const next = text[skipTrivia(text, i + 1)];
      if (next !== "}" && next !== "]") out += c;
    } else out += c;
  }
  return out;
}
