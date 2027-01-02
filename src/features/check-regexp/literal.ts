import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";

export interface RegExpLiteral {
  from: number;
  to: number;
  source: string;
  flags: string;
}

/** The JavaScript or TypeScript regular expression literal at `pos`, its two ends included. */
export function regExpLiteralAt(state: EditorState, pos: number): RegExpLiteral | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    const { name, from, to } = tree.resolveInner(pos, side);
    if (name !== "RegExp") continue;
    const literal = /^\/(.+)\/(\w*)$/.exec(state.sliceDoc(from, to));
    if (literal) return { from, to, source: literal[1]!, flags: literal[2]! };
  }
  return null;
}

/** `source` as a literal, or null while its text would not end where the literal does (`a\`, `[a`). */
export function regExpLiteralText(source: string, flags: string): string | null {
  if (/^\*|[\n\r\u2028\u2029]/.test(source)) return null;
  let text = "";
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (char === "\\") {
      if (i + 1 === source.length) return null;
      text += char + source[++i]!;
      continue;
    }
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    // With the `v` flag a class needs the escape too.
    text += char === "/" && (!inClass || flags.includes("v")) ? "\\/" : char;
  }
  return inClass ? null : `/${text || "(?:)"}/${flags}`;
}

/** The expression a check of `source` runs: as it is written to the file, or as typed while it can't be. */
export function checkedSource(source: string, flags: string): string {
  return regExpLiteralText(source, flags)?.slice(1, -1 - flags.length) ?? source;
}
