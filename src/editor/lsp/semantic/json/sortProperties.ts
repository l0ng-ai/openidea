/**
 * IDEA's "Sort properties alphabetically" on the JSON object at the caret; with a selection, also on
 * the objects inside that object that the selection touches. A comment moves with its property;
 * commas, line breaks and blank lines keep their places.
 */
import type { ChangeSet, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

/** The light bulb parses the text after each pause in typing, on the UI thread. */
export const MAX_CHARS = 1_000_000;

interface JsonProperty {
  name: string;
  nameFrom: number;
  valueFrom: number;
  /** Its text with the comment lines right above it, up to the value and block comments before the comma. */
  from: number;
  to: number;
  /** The comment that ends its line, from after the comma (or `to`); empty at `tailFrom` when there is none. */
  tailFrom: number;
  tailTo: number;
  /** That comment is a `//` one, or ends with one. */
  cutsLine: boolean;
  /** The objects in its value, those in arrays included. */
  children: JsonObject[];
}

export interface JsonObject {
  from: number;
  to: number;
  properties: JsonProperty[];
  /** A `//` comment stands between a value and its comma, so another value can't take that place. */
  fixed: boolean;
}

interface Change {
  from: number;
  to: number;
  insert: string;
}

const COMMENT = /\/\/[^\n]*|\/\*[^]*?\*\//y;
const LINE_END = /[^\S\n]*(?:\n|$)/y;
const SPACE = /\s*/y;
const WORD = /[^\s"'{}[\]:,/]+/y;

function nameOf(token: string): string {
  try {
    if (token[0] === '"') return JSON.parse(token) as string;
  } catch {
    // An escape JSON does not have: the name as written.
  }
  return /^["']/.test(token) ? token.slice(1, -1) : token;
}

/** The outermost objects of a JSON text, which may have comments, trailing commas and JSON5 names; throws on a syntax error. */
function parseObjects(text: string): JsonObject[] {
  let pos = 0;

  const match = (re: RegExp): string => {
    re.lastIndex = pos;
    const found = re.exec(text)?.[0] ?? "";
    pos += found.length;
    return found;
  };
  const fail = (): never => {
    throw new SyntaxError(`Unexpected JSON at ${pos}`);
  };
  const string = (): string => {
    const quote = text[pos];
    if (quote !== '"' && quote !== "'") return "";
    const from = pos++;
    while (text[pos] !== quote) {
      if (pos >= text.length || text[pos] === "\n") fail();
      pos += text[pos] === "\\" ? 2 : 1;
    }
    return text.slice(from, ++pos);
  };
  const skipTrivia = () => {
    do match(SPACE);
    while (match(COMMENT));
  };

  /** Moves past the comments that end the current line, or stays when more follows on it; whether one is a `//` comment. */
  const skipLineEnd = (): boolean => {
    const start = pos;
    let lineComment = false;
    let end = pos;
    for (;;) {
      const space = match(SPACE);
      if (space.includes("\n") || pos === text.length) {
        pos = end;
        return lineComment;
      }
      const comment = match(COMMENT);
      if (!comment) {
        pos = start;
        return false;
      }
      lineComment = comment.startsWith("//");
      end = pos;
    }
  };

  /** Moves to the next token and returns where the comments right above it start. */
  const skipToLead = (): number => {
    let lead = -1;
    for (;;) {
      const space = match(SPACE);
      // A blank line cuts a comment off from what follows.
      if (space.indexOf("\n") !== space.lastIndexOf("\n")) lead = -1;
      const start = pos;
      if (!match(COMMENT)) return lead < 0 ? pos : lead;
      if (lead < 0) lead = start;
    }
  };

  const value = (objects: JsonObject[]) => {
    if (text[pos] === "{") objects.push(object());
    else if (text[pos] === "[") {
      pos++;
      for (skipTrivia(); text[pos] !== "]"; skipTrivia()) {
        value(objects);
        skipTrivia();
        if (text[pos] === ",") pos++;
        else if (text[pos] !== "]") fail();
      }
      pos++;
    } else if (!string() && !match(WORD)) fail();
  };

  const object = (): JsonObject => {
    const found: JsonObject = { from: pos++, to: 0, properties: [], fixed: false };
    skipLineEnd();
    for (;;) {
      const from = skipToLead();
      if (text[pos] === "}") break;
      const nameFrom = pos;
      const name = nameOf(string() || match(WORD) || fail());
      skipTrivia();
      if (text[pos] !== ":") fail();
      pos++;
      skipTrivia();
      const valueFrom = pos;
      const children: JsonObject[] = [];
      value(children);
      let to = pos;
      // Block comments before the comma, or without one on the value's line, belong to the value.
      let sameLineTo = pos;
      let lineEnded = false;
      let lineComment = false;
      for (;;) {
        if (match(SPACE).includes("\n")) lineEnded = true;
        const comment = match(COMMENT);
        if (!comment) break;
        to = pos;
        lineComment ||= comment.startsWith("//");
        if (!lineEnded && !lineComment) sameLineTo = pos;
      }
      const comma = text[pos] === ",";
      if (comma) {
        pos++;
        found.fixed ||= lineComment;
      } else if (text[pos] === "}") pos = to = sameLineTo;
      else fail();
      const tailFrom = pos;
      const cutsLine = skipLineEnd();
      found.properties.push({ name, nameFrom, valueFrom, from, to, tailFrom, tailTo: pos, cutsLine, children });
      if (!comma) {
        skipTrivia();
        break;
      }
    }
    found.to = ++pos;
    return found;
  };

  const roots: JsonObject[] = [];
  for (skipTrivia(); pos < text.length; skipTrivia()) value(roots);
  return roots;
}

export const childrenOf = (object: JsonObject) => object.properties.flatMap((p) => p.children);

/** The object at `from`, or with a selection every object it touches inside the one around it. */
function objectsAt(roots: JsonObject[], from: number, to: number): Set<JsonObject> {
  const empty = from === to;
  let around: JsonObject | undefined;
  let inside = roots;
  for (;;) {
    // Between two braces the caret belongs to the object on its right; right after a root, to that root.
    const next = inside.find((o) => o.from <= from && (empty && around ? to < o.to : to <= o.to));
    if (!next) break;
    around = next;
    inside = childrenOf(next);
  }
  const found = new Set(around ? [around] : []);
  const addTouched = (objects: JsonObject[]) => {
    for (const o of objects) {
      if (o.from > to || o.to < from) continue;
      found.add(o);
      addTouched(childrenOf(o));
    }
  };
  if (!empty) addTouched(inside);
  return found;
}

/** The properties of `object` in name order (IDEA's: case-sensitive, by UTF-16 unit), or null when they stay as they are. */
function sorted(text: string, object: JsonObject): JsonProperty[] | null {
  const { properties, fixed } = object;
  if (fixed || properties.every((p, i) => !i || properties[i - 1]!.name <= p.name)) return null;
  const order = [...properties].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // A `//` comment must not swallow what follows its new place on the line.
  const endsLine = (p: JsonProperty) => {
    LINE_END.lastIndex = p.tailTo;
    return LINE_END.test(text);
  };
  return order.every((p, i) => !p.cutsLine || endsLine(properties[i]!)) ? order : null;
}

/** The edits that sort `targets` among `objects` and the objects in them. */
function sortChanges(text: string, objects: readonly JsonObject[], targets: ReadonlySet<JsonObject>): Change[] {
  return objects.flatMap((object) => {
    const order = targets.has(object) ? sorted(text, object) : null;
    return object.properties.flatMap((place, i) => {
      const moved = order?.[i] ?? place;
      const nested = sortChanges(text, moved.children, targets);
      if (moved === place) return nested;
      let insert = "";
      let at = moved.from;
      for (const change of nested) {
        insert += text.slice(at, change.from) + change.insert;
        at = change.to;
      }
      insert += text.slice(at, moved.to) + text.slice(place.to, place.tailFrom);
      return { from: place.from, to: place.tailTo, insert: insert + text.slice(moved.tailFrom, moved.tailTo) };
    });
  });
}

/** The caret after `changes`: at the same place in the property it was on. */
function movedCaret(
  text: string,
  object: JsonObject,
  changes: ChangeSet,
  caret: number,
): { anchor: number } | undefined {
  const order = sorted(text, object);
  const on = object.properties.find((p) => p.from <= caret && caret <= p.to);
  if (!order || !on) return undefined;
  const place = object.properties[order.indexOf(on)]!;
  return { anchor: changes.mapPos(place.from, -1) + caret - on.from };
}

const parsed = new WeakMap<Text, { text: string; roots: JsonObject[] }>();

/** The objects of `doc`, none when it can't be parsed; kept until the next edit, as the bulb asks on each caret move. */
export function objectsOf(doc: Text): { text: string; roots: JsonObject[] } {
  let found = parsed.get(doc);
  if (!found) {
    const text = doc.toString();
    let roots: JsonObject[] = [];
    try {
      roots = parseObjects(text);
    } catch {
      // A syntax error, or nesting too deep to follow.
    }
    parsed.set(doc, (found = { text, roots }));
  }
  return found;
}

/** The objects the intention sorts, or null when it is not offered. */
function sortTargets({ state }: EditorView, readOnly: boolean): Set<JsonObject> | null {
  if (readOnly || state.readOnly || state.doc.length > MAX_CHARS) return null;
  const { text, roots } = objectsOf(state.doc);
  const { from, to } = state.selection.main;
  const targets = objectsAt(roots, from, to);
  return [...targets].some((object) => sorted(text, object)) ? targets : null;
}

export function jsonSortIntentions(view: EditorView): ContributedIntention[] {
  const targetsNow = () => sortTargets(view, docOf(view)?.readOnly ?? false);
  if (!targetsNow()) return [];
  return [
    {
      id: "json.sortProperties",
      label: tx("Sort properties alphabetically"),
      icon: "bulb",
      run: () => {
        // The document or caret may have moved since the list was shown.
        const targets = targetsNow();
        if (!targets) return;
        const { doc, selection } = view.state;
        const { text, roots } = objectsOf(doc);
        const changes = view.state.changes(sortChanges(text, roots, targets));
        const { empty, from, to } = selection.main;
        // A selection grows to the properties replaced around its ends.
        const range = empty
          ? movedCaret(text, [...targets][0]!, changes, from)
          : { anchor: changes.mapPos(from, -1), head: changes.mapPos(to, 1) };
        view.dispatch({
          changes,
          selection: range,
          scrollIntoView: true,
          userEvent: "input",
        });
      },
    },
  ];
}
