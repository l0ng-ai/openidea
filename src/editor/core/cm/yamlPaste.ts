import { EditorState, Prec, type Extension, type Transaction, type TransactionSpec } from "@codemirror/state";
import { ensureSyntaxTree, getIndentUnit, language } from "@codemirror/language";
import type { SyntaxNode, Tree } from "@lezer/common";
import { indentedPaste } from "./stringClipboard";
import type { indentPastedText } from "./prefs";
import { decodeQuotedYamlKey } from "./yamlKey";
import { emptyItem, isComplete } from "./yamlSequence";

/** `server.ssl.enabled`, optionally with the colon. Not `app.kubernetes.io/name`, one key, or `10.0.0.1`. */
const KEY_SEQUENCE = /^[\p{L}_$][\p{L}\p{N}_$-]*(?:\.[\p{L}\p{N}_$][\p{L}\p{N}_$-]*)+:?\s*$/u;

const SCALARS_AND_FLOW = new Set(["Literal", "QuotedLiteral", "BlockLiteral", "FlowMapping", "FlowSequence"]);

function* ancestors(node: SyntaxNode | null): Generator<SyntaxNode> {
  for (; node; node = node.parent) yield node;
}

const column = (state: EditorState, pos: number) => pos - state.doc.lineAt(pos).from;

/** Column of a block mapping's keys; the node itself starts before their indentation. */
function mappingColumn(state: EditorState, mapping: SyntaxNode): number {
  const first = mapping.getChild("Pair");
  return first ? column(state, first.from) : -1;
}

/** The innermost node at the nearest code before (-1) or after (1) `pos`, skipping blanks and comments. */
function codeBeside(state: EditorState, tree: Tree, pos: number, side: -1 | 1): SyntaxNode | null {
  for (;;) {
    const line = state.doc.lineAt(pos);
    const text = side < 0 ? line.text.slice(0, pos - line.from) : line.text.slice(pos - line.from);
    if (!text.trim()) {
      if (side < 0 ? line.number === 1 : line.number === state.doc.lines) return null;
      pos = side < 0 ? line.from - 1 : line.to + 1;
      continue;
    }
    const at = side < 0 ? line.from + text.trimEnd().length : line.to - text.trimStart().length;
    const node = tree.resolveInner(at, side);
    if (node.name !== "Comment") return node;
    pos = side < 0 ? node.from : node.to;
  }
}

/** End of the last line with content of a pair, after its trailing comment. */
function endOfPair(state: EditorState, pair: SyntaxNode): number {
  return state.doc.lineAt(pair.from + state.sliceDoc(pair.from, pair.to).trimEnd().length).to;
}

/** Whether a pair ends with a `|+` or `>+` scalar, whose value includes the blank lines after it. */
function keepsBlankLines(state: EditorState, pair: SyntaxNode): boolean {
  let last: SyntaxNode | null = pair;
  while (last && last.name !== "BlockLiteral") last = last.lastChild;
  const header = last?.getChild("BlockLiteralHeader");
  return !!header && state.sliceDoc(header.from, header.to).includes("+");
}

const STRING_TAGS = new Set(["!", "!!str", "!<tag:yaml.org,2002:str>"]);

function findPair(state: EditorState, mapping: SyntaxNode, key: string): SyntaxNode | undefined {
  return mapping.getChildren("Pair").find((pair) => {
    let name = pair.getChild("Key")?.firstChild;
    while (name?.name === "Anchored" || name?.name === "Tagged") {
      const tag = name.getChild("Tag");
      if (tag && !STRING_TAGS.has(state.sliceDoc(tag.from, tag.to))) return false;
      name = name.lastChild;
    }
    if (!name) return false;
    const raw = state.sliceDoc(name.from, name.to);
    return (name.name === "QuotedLiteral" ? decodeQuotedYamlKey(raw) : raw) === key;
  });
}

/** Where keys pasted at the caret go: into `mapping`, or under a key without a value (`mapping` null). */
function pasteTarget(state: EditorState, tree: Tree, caret: number): { mapping: SyntaxNode | null } | null {
  const line = state.doc.lineAt(caret);
  const col = caret - line.from;
  if (line.text.slice(col).trim()) {
    for (const node of ancestors(tree.resolveInner(caret, 1)))
      if (node.name === "Pair" && node.from === caret && node.parent?.name === "BlockMapping")
        return { mapping: node.parent };
    return null;
  }
  if (line.text.trim()) return null;
  for (const node of ancestors(tree.resolveInner(caret)))
    if (SCALARS_AND_FLOW.has(node.name) && node.from < caret && state.sliceDoc(caret, node.to).trim()) return null;
  const before = codeBeside(state, tree, caret, -1);
  for (const side of [before, codeBeside(state, tree, caret, 1)])
    for (const node of ancestors(side))
      if (node.name === "BlockMapping" && mappingColumn(state, node) === col) return { mapping: node };
  for (const node of ancestors(before)) {
    if (node.name !== "Pair") continue;
    const empty = node.lastChild?.name === ":" && node.parent?.name === "BlockMapping";
    return empty && column(state, node.from) < col ? { mapping: null } : null;
  }
  return null;
}

/** The edit that adds the keys missing from the file and puts the caret after the last one. */
function expandKeys(state: EditorState, keys: string[], caret: number): TransactionSpec | null {
  const tree = ensureSyntaxTree(state, state.doc.length, 100);
  const target = tree && pasteTarget(state, tree, caret);
  if (!target) return null;
  const unit = getIndentUnit(state);
  const insert = (names: string[], indent: number, from: number, to: number, prefix = "", suffix = "") => {
    const lines = names.map((name, i) => `${" ".repeat(i && indent + i * unit)}${name}:`).join("\n");
    return {
      changes: { from, to, insert: prefix + lines + suffix },
      selection: { anchor: from + prefix.length + lines.length },
    };
  };
  const insertAfter = (names: string[], indent: number, pair: SyntaxNode) => {
    if (keepsBlankLines(state, pair)) return null;
    const end = endOfPair(state, pair);
    return insert(names, indent, end, end, `\n${" ".repeat(indent)}`);
  };

  let mapping = target.mapping;
  for (let i = 0; mapping;) {
    // A file may have some of the keys joined with dots already: the longest match wins.
    let next = keys.length;
    let pair: SyntaxNode | undefined;
    while (next > i && !(pair = findPair(state, mapping, keys.slice(i, next).join(".")))) next--;
    if (!pair) {
      const pairs = mapping.getChildren("Pair");
      // On a blank line among the lines of a value, the keys go after that value.
      const after = i
        ? pairs.at(-1)
        : pairs.find((p) => p.from < caret && caret < p.to && state.sliceDoc(caret, p.to).trim());
      if (after) return insertAfter(keys.slice(i), mappingColumn(state, mapping), after);
      break;
    }
    if (next === keys.length) return { selection: { anchor: pair.getChild(":")?.to ?? pair.to } };
    let value = pair.lastChild;
    if (value?.name === ":") return insertAfter(keys.slice(next), column(state, pair.from) + unit, pair);
    while (value?.name === "Anchored" || value?.name === "Tagged") value = value.lastChild;
    if (value?.name !== "BlockMapping") return null;
    mapping = value;
    i = next;
  }
  const line = state.doc.lineAt(caret);
  const col = caret - line.from;
  return line.text.slice(col).trim()
    ? insert(keys, col, caret, caret, "", `\n${" ".repeat(col)}`)
    : insert(keys, col, caret, line.to);
}

/** The text of a paste at a single caret; empty for any other transaction. */
function textPastedAtCaret(tr: Transaction): string {
  const { main, ranges } = tr.startState.selection;
  if (!tr.docChanged || !tr.isUserEvent("input.paste") || ranges.length > 1 || !main.empty) return "";
  let text = "";
  tr.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
    text = from === main.head && to === from ? inserted.toString() : "";
  });
  return text;
}

/** Pasting `server.ssl.enabled` where a key goes adds nested keys, reusing those already there, as in IDEA. */
export const yamlKeySequencePaste: Extension =
  // Transaction filters run in reverse precedence: expand before paste reindentation.
  Prec.lowest(
    EditorState.transactionFilter.of((tr) => {
      const text = textPastedAtCaret(tr);
      if (!KEY_SEQUENCE.test(text)) return tr;
      const keys = text.trim().replace(/:$/, "").split(".");
      const spec = expandKeys(tr.startState, keys, tr.startState.selection.main.head);
      if (!spec) return tr;
      return { ...spec, userEvent: "input.paste", scrollIntoView: true, annotations: indentedPaste.of(true) };
    }),
  );

const MARKER = /^-[ \t]+/;
const BLANK_LINES_ABOVE = /^(?:[ \t]*\n)+/;
const DOCUMENT_MARKER = /^(?:---|\.\.\.)(?:[ \t]|$)/;
const FLOW = new Set(["QuotedLiteral", "FlowMapping", "FlowSequence"]);

/** Unicode spaces are data in a YAML plain scalar, even at the end of a pasted block. */
function trimYamlEnd(text: string): string {
  let end = text.length;
  while (end && " \t\n".includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/**
 * The values of pasted lines that are one list item each, with or without a `- `; blank lines and comments stay
 * as they are. `null` for anything else: a mapping, a nested list, a value on several lines, a single value.
 */
function pastedValues(state: EditorState, text: string): string[] | null {
  const lines = trimYamlEnd(text.replace(BLANK_LINES_ABOVE, "")).split("\n");
  const isItem = (line: string) => /^[ \t]*[^ \t#]/.test(line);
  const indent = (line: string) => line.search(/[^ \t]/);
  const marked = (line: string) => MARKER.test(line.slice(indent(line)));
  const items = lines.filter(isItem);
  const [first, ...rest] = items;
  if (first === undefined || (!rest.length && !marked(first))) return null;
  // The first line may have been copied without its indentation.
  if (rest.some((line) => indent(line) !== indent(rest[0]!))) return null;
  // `one⏎  two` is one value on two lines.
  if (rest.length && indent(rest[0]!) > indent(first) && !rest.some(marked)) return null;

  const values = lines.map((line) =>
    trimYamlEnd(line)
      .replace(/^[ \t]+/, "")
      .replace(MARKER, ""),
  );
  const list = values.filter((_, i) => isItem(lines[i]!));
  // A value left with only a comment is an empty item.
  if (list.some((value) => value.startsWith("#") || DOCUMENT_MARKER.test(value))) return null;
  const seen = countNodes(state.facet(language)?.parser.parse(list.map((value) => `- ${value}`).join("\n")));
  const nested = seen.BlockSequence !== 1 || seen.BlockMapping || seen.BlockLiteral;
  return nested || seen["⚠"] || seen["-"] !== list.length ? null : values;
}

/** How many nodes of each name YAML has; `⚠` are its errors. */
function countNodes(tree: Tree | undefined): Record<string, number | undefined> {
  const seen: Record<string, number | undefined> = {};
  tree?.iterate({ enter: ({ name }) => void (seen[name] = (seen[name] ?? 0) + 1) });
  return seen;
}

/** The column of the list that has a place for an item on the blank line of the caret. */
function listColumnAt(state: EditorState, tree: Tree, caret: number): number | null {
  for (const node of ancestors(tree.resolveInner(caret)))
    if (SCALARS_AND_FLOW.has(node.name) && node.from < caret && state.sliceDoc(caret, node.to).trim()) return null;
  const col = column(state, caret);
  const before = codeBeside(state, tree, caret, -1);
  for (const node of ancestors(before)) {
    if (FLOW.has(node.name) && !isComplete(state, node)) return null;
    // Without indentation the line below a script (`- |`) goes on with the script.
    if (!col && node.name === "BlockLiteral") return null;
  }
  const after = codeBeside(state, tree, caret, 1);
  // Between two items the line may have no indentation.
  if (!col && after?.name === "-" && after.parent!.from < caret) return column(state, after.from);
  if (after && column(state, after.from) > col) return null;
  for (const side of [before, after])
    for (const node of ancestors(side))
      if (node.name === "BlockSequence" && column(state, node.getChild("-")!.from) === col) return col;
  return null;
}

/** The edit that makes each pasted line an item of the list at the caret. */
function pasteItems(state: EditorState, text: string, caret: number): TransactionSpec | null {
  const values = pastedValues(state, text);
  if (!values) return null;
  const line = state.doc.lineAt(caret);
  const insert = (col: number, from: number, to: number, marker = "- ", below = "") => {
    const lines = values.map((value) => value && " ".repeat(col) + (value.startsWith("#") ? "" : marker) + value);
    // The text before `from` is the indentation of the first line, or an outer `- `.
    const block = lines.join("\n").slice(from - line.from);
    // Whole lines leave the caret on the line below them.
    const anchor = from + block.length + (text.endsWith("\n") ? below.length : 0);
    return { changes: { from, to, insert: block + below }, selection: { anchor } };
  };

  const dash = emptyItem(state, caret);
  if (dash) return insert(column(state, dash.from), dash.from, line.to, state.sliceDoc(dash.from, caret));
  const indentation = state.sliceDoc(line.from, caret);
  if (indentation.trim()) return null;
  const tree = ensureSyntaxTree(state, state.doc.length, 100);
  if (!tree) return null;
  const nextLine = `\n${indentation}`;
  if (state.sliceDoc(caret, line.to).trim()) {
    const next = tree.resolveInner(caret, 1);
    return next.name === "-" && next.from === caret ? insert(indentation.length, caret, caret, "- ", nextLine) : null;
  }
  const col = listColumnAt(state, tree, caret);
  return col === null ? null : insert(col, line.from, line.to, "- ", text.endsWith("\n") ? nextLine : "");
}

/** `- |` and copied items that hold keys or lists: the first one brings the marker that is there already. */
function pasteBlocks(
  state: EditorState,
  text: string,
  caret: number,
  indentBlock: typeof indentPastedText,
): TransactionSpec | null {
  const source = text.replace(BLANK_LINES_ABOVE, "");
  const dash = MARKER.test(source.replace(/^[ \t]+/, "")) ? emptyItem(state, caret) : null;
  if (!dash) return null;
  let block = trimYamlEnd(source);
  const tree = state.facet(language)?.parser.parse(block);
  // Trailing spaces and line breaks can be data in a block scalar. A newline
  // already at the caret supplies the last line break of a whole-line paste.
  if (tree?.resolveInner(block.length, -1).parent?.name === "BlockLiteral") {
    block = source.endsWith("\n") && state.sliceDoc(caret, caret + 1) === "\n" ? source.slice(0, -1) : source;
  }
  const col = column(state, dash.from);
  // Lines that are YAML as they stand keep their layout; else the first one was copied without its indentation.
  const whole = !/^\s/.test(block) && !countNodes(tree)["⚠"];
  const insert = whole
    ? block.replace(/\n(?=.*\S)/g, `\n${" ".repeat(col)}`)
    : indentBlock(block, col, " ", state.tabSize, getIndentUnit(state), true).trimStart();
  return { changes: { from: dash.from, to: caret, insert }, selection: { anchor: dash.from + insert.length } };
}

/** Lines pasted into a list become its items, with one `- ` each whether they were copied with it or not, as in IDEA. */
export const yamlListPaste = (indentBlock: typeof indentPastedText): Extension =>
  Prec.lowest(
    EditorState.transactionFilter.of((tr) => {
      const text = textPastedAtCaret(tr);
      if (!/[^ \t\n]/.test(text)) return tr;
      const state = tr.startState;
      const caret = state.selection.main.head;
      const spec = pasteItems(state, text, caret) ?? pasteBlocks(state, text, caret, indentBlock);
      if (!spec) return tr;
      return { ...spec, userEvent: "input.paste", scrollIntoView: true, annotations: indentedPaste.of(true) };
    }),
  );
