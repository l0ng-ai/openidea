/**
 * IDEA's "Expand collection", "Expand all collections inside" and "Inline collection": rewrite the
 * flow collection at the caret (`[a, b]`, `{k: v}`) as a block one, and a block one as a flow one.
 * Not offered where the other style has no place for a comment, a block scalar or a multi-line one.
 */
import { ensureSyntaxTree, getIndentUnit } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

/** The light bulb asks on the UI thread. */
const PARSE_MS = 50;
const MAX_CHARS = 100_000;

interface Entry {
  /** The key's text; none for a sequence item. */
  key?: string;
  value: Value;
}

interface Value {
  node: SyntaxNode | null;
  /** The anchor and tag before the value. */
  props: string;
  /** The text of a scalar or an alias. */
  text: string;
  collection?: { sequence: boolean; entries: Entry[] };
}

/** Thrown for what can't be rewritten. */
class Unsupported extends Error {}

const isCollection = (node: SyntaxNode | null | undefined) =>
  !!node && /^(Block|Flow)(Mapping|Sequence)$/.test(node.name);
const isProperties = (node: SyntaxNode) => node.name === "Anchored" || node.name === "Tagged";

/** The value inside its anchor and tag. */
function bare(node: SyntaxNode | null): SyntaxNode | null {
  let value = node;
  while (value && isProperties(value)) value = value.lastChild;
  return value;
}

/** The value of a pair, with its anchor and tag. */
function pairValue(pair: SyntaxNode): SyntaxNode | null {
  const last = pair.lastChild;
  return last && last.name !== "Key" && last.name !== ":" && last.name !== "Comment" ? last : null;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
}

function scalar(state: EditorState, node: SyntaxNode): string {
  const text = state.sliceDoc(node.from, node.to);
  if (!/^(Literal|QuotedLiteral|Alias)$/.test(node.name) || text.includes("\n")) throw new Unsupported();
  return text;
}

function readPair(state: EditorState, pair: SyntaxNode): Entry {
  const [key, colon, value, ...rest] = childrenOf(pair);
  const name = key?.firstChild;
  if (key?.name !== "Key" || !name || name.name === "Alias" || (colon && colon.name !== ":") || rest.length)
    throw new Unsupported();
  return { key: scalar(state, name), value: readValue(state, value ?? null) };
}

function readValue(state: EditorState, node: SyntaxNode | null): Value {
  let props = "";
  let value = node;
  while (value && isProperties(value)) {
    const children = childrenOf(value);
    const [prop, inner] = children;
    if (children.length !== 2) throw new Unsupported();
    props += `${state.sliceDoc(prop!.from, prop!.to)} `;
    value = inner!;
  }
  if (!value) return { node: null, props, text: "" };
  if (!isCollection(value)) return { node: value, props, text: scalar(state, value) };
  const sequence = value.name.endsWith("Sequence");
  const entries: Entry[] = [];
  for (const child of childrenOf(value)) {
    if (/^[-[\]{},]$/.test(child.name)) continue;
    if (child.name !== (sequence ? "Item" : "Pair")) throw new Unsupported();
    entries.push(sequence ? { value: readValue(state, child.firstChild) } : readPair(state, child));
  }
  return { node: value, props, text: "", collection: { sequence, entries } };
}

/** `[a: b]`: a pair in a flow sequence is a mapping without braces. */
const isBarePair = (node: SyntaxNode | null) => node?.name === "FlowMapping" && node.firstChild?.name === "Pair";

/** Outside quotes these characters end a scalar in a flow collection. */
const inFlow = (text: string) =>
  /[,[\]{}]/.test(text) && !/^["']/.test(text) ? `'${text.replace(/'/g, "''")}'` : text;

function flowText({ props, text, collection }: Value): string {
  if (!collection) {
    if (/^\*.*[,[\]{}]/.test(text)) throw new Unsupported();
    return props + (inFlow(text) || "null");
  }
  const parts = collection.entries.map(
    ({ key, value }) => (key === undefined ? "" : `${inFlow(key)}: `) + flowText(value),
  );
  const inside = parts.join(", ");
  return props + (collection.sequence ? `[${inside}]` : `{${inside}}`);
}

/** The lines of a block collection whose first line starts at column `indent`. */
function blockText(
  collection: NonNullable<Value["collection"]>,
  indent: number,
  unit: number,
  expands: Expands,
): string {
  return collection.entries
    .map(({ key, value }) => {
      const nested = value.collection && expands(value.node!) ? value.collection : null;
      if (key === undefined) {
        const text = nested ? blockText(nested, indent + 2, unit, expands) : keptText(value);
        const own = nested && value.props ? `${value.props.trimEnd()}\n${" ".repeat(indent + 2)}` : "";
        // Unicode spaces at the end of a plain scalar are part of its value.
        return text ? `- ${own}${text}` : "-";
      }
      // In column zero a plain key can become a document marker.
      const name = indent === 0 && /^(?:---|\.\.\.)[ \t]/.test(key) ? JSON.stringify(key) : key;
      const at = indent + unit;
      if (!nested) {
        const text = keptText(value);
        return text ? `${name}: ${text}` : `${name}:`;
      }
      return `${`${name}: ${value.props}`.trimEnd()}\n${" ".repeat(at)}${blockText(nested, at, unit, expands)}`;
    })
    .join(`\n${" ".repeat(indent)}`);
}

type Expands = (node: SyntaxNode) => boolean;

/** A value that stays on its key's or dash's line. */
const keptText = (value: Value) => (value.collection ? flowText(value) : value.props + value.text);

interface Edit {
  from: number;
  to: number;
  insert: string;
}

const hasEntries = (node: SyntaxNode) => !!(node.getChild("Pair") ?? node.getChild("Item"));

/** The collection the caret is on: the value of the key at the caret, or else the innermost one around it. */
function collectionAt(state: EditorState): SyntaxNode | null {
  const { head, empty } = state.selection.main;
  if (!empty || state.doc.length > MAX_CHARS) return null;
  const tree = ensureSyntaxTree(state, state.doc.length, PARSE_MS);
  if (!tree) return null;
  // At the end of a line the caret is on what it follows, not on the collection that goes on below.
  const atEnd = /^\s*(#|$)/.test(state.sliceDoc(head, state.doc.lineAt(head).to));
  for (const side of atEnd ? ([-1, 1] as const) : ([1, -1] as const)) {
    let node: SyntaxNode | null = tree.resolveInner(head, side);
    if (/^(Stream|Document|Comment)$/.test(node.name)) continue;
    for (; node; node = node.parent) {
      if (isCollection(node) && !isBarePair(node) && hasEntries(node)) return node;
      if (node.name !== "Pair") continue;
      const value = bare(pairValue(node));
      if (value && isCollection(value) && hasEntries(value) && head < value.from) return value;
    }
  }
  return null;
}

function hasNode(root: SyntaxNode, test: (node: SyntaxNode) => boolean): boolean {
  let found = false;
  root.cursor().iterate((node) => {
    found ||= node.type.isError || test(node.node);
    return !found;
  });
  return found;
}

/**
 * The node of `collection` with its anchor and tag, the entry that holds it and the `:` or `-`
 * before it; null where the parser misread the entry (a first key like `-w` leaves a pair without a key).
 */
function placeOf(collection: SyntaxNode) {
  let whole = collection;
  while (whole.parent && isProperties(whole.parent)) whole = whole.parent;
  const holder = whole.parent;
  if (!holder || (holder.name === "Pair" && !holder.getChild("Key"))) return null;
  const marker = holder.name === "Pair" ? holder.getChild(":") : holder.name === "Item" ? holder.prevSibling : null;
  return { whole, holder, marker };
}

function expandEdit(state: EditorState, target: SyntaxNode, all: boolean): Edit | null {
  if (!target.name.startsWith("Flow")) return null;
  // A block collection can't stand inside a flow one: everything around the target expands too.
  const around = new Set<number>([target.from]);
  let root = target;
  for (
    let node = target.parent;
    node && node.name !== "BlockMapping" && node.name !== "BlockSequence";
    node = node.parent
  ) {
    if (node.name === "Key") return null;
    if (!isCollection(node)) continue;
    around.add(node.from);
    root = node;
  }
  const place = placeOf(root);
  if (!place) return null;
  const { whole, holder, marker } = place;
  if (hasNode(whole, (node) => node.name === "Comment" || node.name === "?")) return null;
  const value = readValue(state, whole);
  const inTarget = (node: SyntaxNode) => all && node.from >= target.from && node.to <= target.to;
  const expands: Expands = (node) => hasEntries(node) && (isBarePair(node) || around.has(node.from) || inTarget(node));

  // A comment between the key and the collection.
  if (marker && state.sliceDoc(marker.to, whole.from).trim()) return null;
  const line = state.doc.lineAt(whole.to);
  const rest = state.sliceDoc(whole.to, line.to);
  if (rest.trim() && !/^\s+#/.test(rest)) return null;
  const head = `${value.props}${rest.trim()}`.trimEnd();
  const unit = getIndentUnit(state);
  const start = state.doc.lineAt(holder.from);
  if (holder.name === "Pair") {
    if (!marker) return null;
    const indent = holder.from - start.from + unit;
    const lines = blockText(value.collection!, indent, unit, expands);
    return { from: marker.to, to: line.to, insert: `${head && ` ${head}`}\n${" ".repeat(indent)}${lines}` };
  }
  if (holder.name === "Document") {
    // `--- [a, b]`: the entries go below the line.
    const above = state.sliceDoc(state.doc.lineAt(whole.from).from, whole.from);
    const lines = blockText(value.collection!, 0, unit, expands);
    const lead = above.trim() && head ? ` ${head}` : head;
    return {
      from: whole.from - (above.length - above.trimEnd().length),
      to: line.to,
      insert: `${lead}${above.trim() || head ? "\n" : ""}${lines}`,
    };
  }
  if (marker?.name !== "-") return null;
  const indent = marker.from - state.doc.lineAt(marker.from).from + 2;
  const lines = blockText(value.collection!, indent, unit, expands);
  return { from: marker.to, to: line.to, insert: ` ${head && `${head}\n${" ".repeat(indent)}`}${lines}` };
}

function inlineEdit(state: EditorState, target: SyntaxNode): Edit | null {
  if (!target.name.startsWith("Block")) return null;
  const place = placeOf(target);
  // The collection a document consists of stays.
  if (!place?.marker || !/^[:-]$/.test(place.marker.name)) return null;
  const { whole, marker } = place;
  if (hasNode(whole, (node) => node.name === "Comment" || node.name === "?" || node.name === "BlockLiteral"))
    return null;
  const last = lastTokenEnd(whole);
  // A comment beside the last entry is about that entry.
  if (state.sliceDoc(last, state.doc.lineAt(last).to).trim()) return null;
  const text = flowText(readValue(state, whole));
  const first = whole.name.startsWith("Block") ? firstToken(whole) : whole.from;
  const comment = state.sliceDoc(marker.to, first).trim();
  if (comment.includes("\n")) return null;
  return { from: marker.to, to: last, insert: ` ${text}${comment && ` ${comment}`}` };
}

/** Block collections begin and end with blanks in some places of the tree. */
function firstToken(node: SyntaxNode): number {
  let first = node;
  while (first.firstChild) first = first.firstChild;
  return first.from;
}

function lastTokenEnd(node: SyntaxNode): number {
  let end = node.from;
  node.cursor().iterate((child) => {
    if (!child.node.firstChild && child.to > child.from) end = Math.max(end, child.to);
  });
  return end;
}

const attempt = (edit: () => Edit | null): Edit | null => {
  try {
    return edit();
  } catch (error) {
    if (error instanceof Unsupported) return null;
    throw error;
  }
};

export function yamlCollectionIntentions(view: EditorView): ContributedIntention[] {
  const plan = (kind: "expand" | "expandAll" | "inline"): Edit | null => {
    const { state } = view;
    if (state.readOnly || docOf(view)?.readOnly) return null;
    const target = collectionAt(state);
    if (!target) return null;
    return attempt(() =>
      kind === "inline" ? inlineEdit(state, target) : expandEdit(state, target, kind === "expandAll"),
    );
  };
  const intention = (kind: "expand" | "expandAll" | "inline", label: string): ContributedIntention => ({
    id: `yaml.${kind}Collection`,
    label,
    icon: "bulb",
    run: () => {
      // The document or caret may have moved since the list was shown.
      const edit = plan(kind);
      if (!edit) return;
      const { head } = view.state.selection.main;
      const caret = head <= edit.from ? head : edit.from + /^\s*/.exec(edit.insert)![0].length;
      view.dispatch({ changes: edit, selection: { anchor: caret }, scrollIntoView: true, userEvent: "input" });
    },
  });
  const expand = plan("expand");
  const all = expand && plan("expandAll");
  return [
    ...(expand ? [intention("expand", tx("Expand collection"))] : []),
    ...(all && all.insert !== expand!.insert ? [intention("expandAll", tx("Expand all collections inside"))] : []),
    ...(plan("inline") ? [intention("inline", tx("Inline collection"))] : []),
  ];
}
