/**
 * PyCharm's "Transform explicit iterations with 'yield' into 'yield from' expressions":
 * `for x in items: yield x` becomes `yield from items`.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { hasError } from "./deMorgan";
import { loopVariablesClash } from "./loopVariables";

function endsWithLineBreak(state: EditorState, node: SyntaxNode): boolean {
  // A node ending at the start of a line ends on a line break, which counts as one position
  // even when `state.lineBreak` is "\r\n". `lineAt` returns the preceding line at a line end.
  return node.to > node.from && state.doc.lineAt(node.to).from === node.to;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
}

function hasComment(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name }) => {
    if (name === "Comment") found = true;
    return !found;
  });
  return found;
}

/** The ForStatements around `pos`, innermost first. */
function forStatementsAt(state: EditorState, tree: Tree, pos: number): SyntaxNode[] {
  const found = new Map<string, SyntaxNode>();
  const collect = (node: SyntaxNode | null) => {
    for (; node; node = node.parent) if (node.name === "ForStatement") found.set(`${node.from}:${node.to}`, node);
  };
  collect(tree.resolveInner(pos, 1));
  collect(tree.resolveInner(pos, -1));
  // Leading whitespace on the `for` line belongs to the enclosing body, not the loop.
  const line = state.doc.lineAt(pos);
  const start = line.from + /^[ \t]*/.exec(line.text)![0].length;
  if (start !== pos) collect(tree.resolveInner(start, 1));
  return [...found.values()].sort((a, b) => a.to - a.from - (b.to - b.from));
}

/** Whether `pos` is in the loop or on the indentation of its `for` line. */
function caretInFor(state: EditorState, node: SyntaxNode, pos: number, endsWithEol: boolean): boolean {
  if (pos >= node.from) {
    if (pos < node.to) return true;
    return pos === node.to && node.to === state.doc.length && !endsWithEol;
  }
  const line = state.doc.lineAt(node.from);
  return pos >= line.from && !line.text.slice(pos - line.from, node.from - line.from).trim();
}

/** Whether `node` is directly in an `async def`, where `yield from` is a syntax error. */
function inAsyncFunction(node: SyntaxNode): boolean {
  let up = node.parent;
  while (up && up.name !== "FunctionDefinition") up = up.parent;
  return !!up?.getChild("async");
}

/** The change that turns the loop `node` into `yield from`, or null when it isn't a simple one. */
function changesFor(state: EditorState, tree: Tree, node: SyntaxNode): ChangeSpec[] | null {
  // The rest of a long file may not be parsed yet.
  if (node.to >= tree.length && tree.length < state.doc.length) return null;

  const children = childrenOf(node);
  // `async for` parses as a ForStatement with a leading `async` token.
  if (children[0]?.name !== "for") return null;
  const inIndex = children.findIndex((child) => child.name === "in");
  if (inIndex < 0) return null;
  const targets = children.slice(1, inIndex);
  if (targets.length !== 1 || targets[0]!.name !== "VariableName") return null;
  const target = state.sliceDoc(targets[0]!.from, targets[0]!.to);

  const bodyIndex = children.findIndex((child) => child.name === "Body");
  // `else:` adds an `else` token and a second Body after the first.
  if (bodyIndex < 0 || bodyIndex !== children.length - 1 || node.getChild("else")) return null;
  const body = children[bodyIndex]!;
  const colon = body.firstChild;
  if (!colon || colon.name !== ":") return null;
  const statement = colon.nextSibling;
  if (!statement || statement.name !== "YieldStatement" || statement.nextSibling) return null;
  const yielded = childrenOf(statement);
  if (yielded.length !== 2 || yielded[0]!.name !== "yield" || yielded[1]!.name !== "VariableName") return null;
  if (state.sliceDoc(yielded[1]!.from, yielded[1]!.to) !== target) return null;

  // Malformed code, `async def` (where `yield from` is a syntax error), or a comment
  // inside the loop must still refuse the rewrite before any change is built.
  if (hasError(node) || inAsyncFunction(node) || hasComment(node)) return null;

  // `yield from` leaves the loop variable unset.
  if (loopVariablesClash(state, node, node, new Set([target]), tree.length)) return null;

  const sources = children.slice(inIndex + 1, bodyIndex);
  if (!sources.length) return null;
  let sourceText: string;
  if (sources.length === 1) {
    const source = sources[0]!;
    if (source.to > body.from) return null;
    sourceText = state.sliceDoc(source.from, source.to).trim();
  } else {
    // `for x in a, b:` has the tuple's parts as siblings; `yield from a, b` is not valid Python.
    const first = sources[0]!;
    const last = sources[sources.length - 1]!;
    if (last.to > body.from) return null;
    sourceText = `(${state.sliceDoc(first.from, last.to).trim()})`;
  }
  if (!sourceText) return null;

  // The ForStatement range includes the line break that ends its body; keep it so the next statement stays on its line.
  const to = node.to - (endsWithLineBreak(state, node) ? 1 : 0);
  return [{ from: node.from, to, insert: `yield from ${sourceText}` }];
}

/** The changes for the simple loop at `pos`, or null when there is none. */
function changesAt(state: EditorState, pos: number): ChangeSpec[] | null {
  const tree = syntaxTree(state);
  for (const node of forStatementsAt(state, tree, pos)) {
    if (!caretInFor(state, node, pos, endsWithLineBreak(state, node))) continue;
    const changes = changesFor(state, tree, node);
    if (changes) return changes;
  }
  return null;
}

export function pythonYieldFromIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly || !state.selection.main.empty) return [];
  if (!changesAt(state, state.selection.main.head)) return [];
  return [
    {
      id: "python.yieldFrom",
      label: tx`Transform explicit iterations with 'yield' into 'yield from' expressions`,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = changesAt(view.state, view.state.selection.main.head);
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
