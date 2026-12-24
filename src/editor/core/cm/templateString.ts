/** JavaScript and TypeScript: typing `${` in a quoted string turns it into a template string. */
import { EditorSelection, type EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { isolateHistory } from "@codemirror/commands";
import type { SyntaxNode } from "@lezer/common";

const JSX = new Set(["javascriptreact", "typescriptreact"]);
const JS = new Set([...JSX, "javascript", "typescript"]);

/** Nodes whose string is a value only after the given child: a property's value, not its name. */
const VALUE_AFTER: Record<string, string> = {
  Property: ":",
  PropertyDeclaration: "Equals",
  PatternProperty: "Equals",
  ExportDeclaration: "default",
};

/** Before a string: where TypeScript takes only a string literal, though the syntax tree shows a call. */
const MODULE_NAME = /(?:\btypeof\s+import|\bimport\s+(?:type\s+)?[\w$]+\s*=\s*require)\s*\(\s*$/;

/** Nodes whose string can't be a template: module names, types and names of members. */
const NOT_A_VALUE = new Set([
  "ImportDeclaration",
  "ImportGroup",
  "ImportType",
  "ExportGroup",
  "LiteralType",
  "PropertyType",
  "MethodDeclaration",
  "MethodType",
  "EnumBody",
]);

function isValue(state: EditorState, node: SyntaxNode, language: string): boolean {
  const parent = node.parent;
  if (!parent || parent.type.isError || NOT_A_VALUE.has(parent.name)) return false;
  const before = state.sliceDoc(state.doc.lineAt(node.from).from, node.from);
  // Markup without a closing tag yet, or with type arguments, parses as plain code: `name="…"` is an attribute there.
  if (JSX.has(language) && parent.name !== "VariableDeclaration" && /[\w$:-]=$/.test(before)) return false;
  if (MODULE_NAME.test(before)) return false;
  for (let n: SyntaxNode | null = parent; n; n = n.parent) {
    // A string of a language embedded in a template literal.
    if (n.type.isTop && n.parent) return false;
    // A directive, or a statement that would become a tagged template of the line above.
    if (n.name === "ExpressionStatement" && n.from === node.from) return false;
  }
  const after = VALUE_AFTER[parent.name];
  if (!after) return true;
  const child = parent.getChild(after);
  return !!child && child.from < node.from;
}

/** `\1` and `\07`: errors in a template string. */
const OCTAL_ESCAPE = /(?:^|[^\\])(?:\\\\)*\\(?:0\d|[1-9])/;

/** `text` between quotes, written for a template string of the same value. */
function templateText(text: string, quote: string): string {
  return text.replace(/\\[^]|`|\$(?=\{)/g, (m) => (m[0] !== "\\" ? `\\${m}` : m[1] === quote ? quote : m));
}

interface Edit {
  from: number;
  to?: number;
  insert: string;
}

/** The edits, quotes first, that turn the string around a `$|` caret into a template string; null when it can't be. */
function toTemplate(state: EditorState, pos: number, language: string): Edit[] | null {
  if (state.sliceDoc(pos - 1, pos) !== "$") return null;
  // `\$` asks for the literal text: it resolves to an escape, not to the string.
  const node = ensureSyntaxTree(state, state.doc.lineAt(pos).to, 50)?.resolveInner(pos, -1);
  if (node?.name !== "String" || pos >= node.to || !isValue(state, node, language)) return null;
  const { from, to } = node;
  // Not closed yet.
  if (node.lastChild?.type.isError) return null;
  const quote = state.sliceDoc(from, from + 1);
  const before = state.sliceDoc(from + 1, pos);
  const after = state.sliceDoc(pos, to - 1);
  if (OCTAL_ESCAPE.test(before) || OCTAL_ESCAPE.test(after)) return null;
  const changes: Edit[] = [
    { from, to: from + 1, insert: "`" },
    { from: to - 1, to, insert: "`" },
  ];
  const left = templateText(before, quote);
  const right = templateText(after, quote);
  if (left !== before) changes.push({ from: from + 1, to: pos, insert: left });
  if (right !== after) changes.push({ from: pos, to: to - 1, insert: right });
  return changes;
}

/**
 * Settings › Smart Keys › JavaScript: `"a $|"` + `{` → `` `a ${|}` ``. The brace goes in first and
 * the string is turned in a step of its own, so one undo brings the quotes back.
 */
export function templateStringOnBrace(language: string, pairBrackets: boolean): Extension {
  if (!JS.has(language)) return [];
  return EditorView.inputHandler.of((view, _from, _to, text) => {
    const { state } = view;
    if (text !== "{" || state.readOnly || state.selection.ranges.some((r) => !r.empty)) return false;
    // Vim records every change of an insert as typed text: `.` would repeat the new quotes too.
    if (view.dom.closest("[data-openidea-vim]")) return false;
    const edits: Edit[] = [];
    for (const r of state.selection.ranges) {
      const own = toTemplate(state, r.head, language);
      // Two carets in one string are left alone.
      if (!own || edits.some((e) => e.from === own[0]!.from)) return false;
      edits.push(...own);
    }
    const typed = state.changeByRange((r) => ({
      changes: { from: r.head, insert: pairBrackets && state.sliceDoc(r.head, r.head + 1) !== "}" ? "{}" : "{" },
      range: EditorSelection.cursor(r.head + 1),
    }));
    view.dispatch(typed, { scrollIntoView: true, userEvent: "input.type" });
    view.dispatch({
      changes: state.changes(edits).map(typed.changes),
      userEvent: "input.complete",
      annotations: isolateHistory.of("full"),
    });
    return true;
  });
}
