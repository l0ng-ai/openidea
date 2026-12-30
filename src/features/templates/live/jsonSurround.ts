/** What Surround With wraps in JSON: whole values or properties, without the commas around them. */
export interface JsonSurroundTarget {
  from: number;
  to: number;
  kind: "value" | "values" | "properties";
}

interface Token {
  text: string;
  from: number;
  to: number;
}

interface Container {
  open: string;
  from: number;
  /** The complete elements, or properties of an object. */
  items: { from: number; to: number }[];
  /** An object's property name whose value hasn't been read. */
  name: { from: number; colon: boolean } | null;
}

const TOKEN =
  /\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|[{}[\]:,]|(?:[^\s"'{}[\]:,/]|\/(?![/*]))+/g;

/** The tokens of `text`, comments aside. The editor's JSON grammar has no comments or JSON5 names, so it isn't used. */
function* tokens(text: string): Generator<Token> {
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    if (!/^\/[/*]/.test(token)) yield { text: token, from: index, to: index + token.length };
  }
}

/**
 * The values or properties that `from..to` covers, as in IDEA: a token selected in part counts as a
 * whole, and the commas at the edges don't count. With `extend` (a line at the caret) the last one
 * may go on after `to`. Null for a property name or anything incomplete.
 */
export function jsonSurroundTarget(text: string, from: number, to: number, extend: boolean): JsonSurroundTarget | null {
  let start = -1;
  let end = -1;
  for (const token of tokens(text)) {
    if (token.from >= to) break;
    if (token.to <= from || token.text === ",") continue;
    if (start < 0) start = token.from;
    end = token.to;
  }
  if (start < 0) return null;

  const endsAt = (item: { from: number; to: number }) =>
    item.to === end || (extend && item.from < end && item.to > end);
  const root: Container = { open: "", from: 0, items: [], name: null };
  const open = [root];
  /** The value `from..to` of the innermost container; the target if it is the one covered. */
  const addValue = (value: { from: number; to: number }): JsonSurroundTarget | null => {
    const parent = open.at(-1)!;
    if (parent.open !== "{") {
      parent.items.push(value);
    } else {
      if (!parent.name?.colon) return null;
      parent.items.push({ from: parent.name.from, to: value.to });
      parent.name = null;
    }
    return value.from === start && endsAt(value) ? { ...value, kind: "value" } : null;
  };
  const covered = ({ open: bracket, items }: Container): JsonSurroundTarget | null => {
    const first = items.findIndex((item) => item.from === start);
    const last = items.findIndex(endsAt);
    if (first < 0 || last < first || !bracket) return null;
    return { from: start, to: items[last]!.to, kind: bracket === "{" ? "properties" : "values" };
  };

  for (const token of tokens(text)) {
    const parent = open.at(-1)!;
    let found: JsonSurroundTarget | null = null;
    if (token.text === "{" || token.text === "[") {
      open.push({ open: token.text, from: token.from, items: [], name: null });
    } else if (token.text === "}" || token.text === "]") {
      if (parent === root) return null;
      open.pop();
      found = covered(parent) ?? addValue({ from: parent.from, to: token.to });
    } else if (token.text === ",") {
      parent.name = null;
    } else if (token.text === ":") {
      if (parent.name) parent.name.colon = true;
    } else if (parent.open === "{" && !parent.name?.colon) {
      parent.name = { from: token.from, colon: false };
    } else {
      found = addValue(token);
    }
    if (found) return { from: found.from, to: found.to, kind: found.kind };
  }
  return open.reduce<JsonSurroundTarget | null>((found, container) => found ?? covered(container), null);
}
