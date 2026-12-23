import { EditorState, Prec, type Extension, type TransactionSpec } from "@codemirror/state";
import { ensureSyntaxTree, getIndentUnit } from "@codemirror/language";
import type { SyntaxNode, Tree } from "@lezer/common";
import { indentedPaste } from "./stringClipboard";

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

function findPair(state: EditorState, mapping: SyntaxNode, key: string): SyntaxNode | undefined {
  return mapping.getChildren("Pair").find((pair) => {
    const name = pair.getChild("Key");
    return name && state.sliceDoc(name.from, name.to).replace(/^(["'])(.*)\1$/, "$2") === key;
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
    const value = pair.lastChild!;
    if (next === keys.length) return { selection: { anchor: pair.getChild(":")?.to ?? pair.to } };
    if (value.name === ":") return insertAfter(keys.slice(next), column(state, pair.from) + unit, pair);
    if (value.name !== "BlockMapping") return null;
    mapping = value;
    i = next;
  }
  const line = state.doc.lineAt(caret);
  const col = caret - line.from;
  return line.text.slice(col).trim()
    ? insert(keys, col, caret, caret, "", `\n${" ".repeat(col)}`)
    : insert(keys, col, caret, line.to);
}

/** Pasting `server.ssl.enabled` where a key goes adds nested keys, reusing those already there, as in IDEA. */
export const yamlKeySequencePaste: Extension =
  // Transaction filters run in reverse precedence: expand before paste reindentation.
  Prec.lowest(
    EditorState.transactionFilter.of((tr) => {
      const state = tr.startState;
      const { main, ranges } = state.selection;
      if (!tr.docChanged || !tr.isUserEvent("input.paste") || ranges.length > 1 || !main.empty) return tr;
      let text = "";
      tr.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
        text = from === main.head && to === from ? inserted.toString() : "";
      });
      if (!KEY_SEQUENCE.test(text)) return tr;
      const keys = text.trim().replace(/:$/, "").split(".");
      const spec = expandKeys(state, keys, main.head);
      if (!spec) return tr;
      return { ...spec, userEvent: "input.paste", scrollIntoView: true, annotations: indentedPaste.of(true) };
    }),
  );
