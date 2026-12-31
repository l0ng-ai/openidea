import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

const KEY_ESCAPES: Record<string, string> = {
  "0": "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\u0085",
  _: "\u00a0",
  L: "\u2028",
  P: "\u2029",
};

/** Compare a quoted mapping key by value while preserving its original spelling in the document. */
export function decodeQuotedYamlKey(raw: string): string | null {
  if (raw.length < 2 || raw[0] !== raw.at(-1)) return null;
  const value = raw.slice(1, -1);
  if (raw[0] === "'") return value.replaceAll("''", "'");
  if (!value.includes("\\")) return value;
  // Consume escaped backslashes in the same pass so a literal \u sequence stays literal.
  return value.replace(/\\(x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)/g, (escape, code: string) => {
    if (code.length === 1) return KEY_ESCAPES[code] ?? escape;
    const point = Number.parseInt(code.slice(1), 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : escape;
  });
}

const STRING_TAGS = new Set(["!", "!!str", "!<tag:yaml.org,2002:str>"]);

/** Compare a mapping key by its value, past anchors and explicit string tags. */
export function yamlKeyName(state: EditorState, pair: SyntaxNode): string | null {
  let name = pair.getChild("Key")?.firstChild;
  while (name?.name === "Anchored" || name?.name === "Tagged") {
    const tag = name.getChild("Tag");
    if (tag && !STRING_TAGS.has(state.sliceDoc(tag.from, tag.to))) return null;
    name = name.lastChild;
  }
  if (!name) return null;
  const raw = state.sliceDoc(name.from, name.to);
  return name.name === "QuotedLiteral" ? decodeQuotedYamlKey(raw) : raw;
}
