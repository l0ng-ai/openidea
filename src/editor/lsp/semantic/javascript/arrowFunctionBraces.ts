/**
 * WebStorm's JSArrowFunctionBracesCanBeRemoved inspection and quick fix.
 *
 * `(x) => { return x + 1; }` is reported as "Redundant braces around arrow function body",
 * with the quick fix "Remove braces around arrow function body" that rewrites it to
 * `(x) => x + 1`. The returned expression is wrapped in parentheses when needed, as for an
 * object literal or a comma expression. Comments inside the braces or between `=>` and `{`,
 * directive prologues, blocks with several statements and incomplete code are left alone.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { NodeProp, type SyntaxNode, type Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JS_ARROW_FUNCTION_BRACES_INSPECTION,
  JS_ARROW_FUNCTION_BRACES_PRODUCER,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { parsedTo, rewriteIntention, type Rewrite } from "./conditional";
import { COMMENTS, type Source } from "./flipIf";

const INTENTION_ID = "javascript.removeArrowFunctionBraces";
const INSPECT_DELAY = 300;
/** What follows a function without a semicolon and would become part of its body (`\n(b)`, `\n[0]`). */
const CONTINUES = /^\s*[([`+\-/*.?]/;
const LOOKAHEAD = 200;

/** On unless the profile turns it off; the intention at the caret is offered either way. */
const isOn = () =>
  inspectionProfile()[JS_ARROW_FUNCTION_BRACES_INSPECTION]?.enabled ??
  enabledByDefault(JS_ARROW_FUNCTION_BRACES_INSPECTION);

export interface ArrowFunctionBraces {
  /** The whole arrow function. */
  from: number;
  to: number;
  /** The edit that replaces the braced body with the returned expression. */
  change: { from: number; to: number; insert: string };
  /** Where the caret goes after `change`. */
  caret: number;
}

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

function hasComment(node: SyntaxNode, from: number, to: number): boolean {
  let found = false;
  node.cursor().iterate((comment) => {
    if (COMMENTS.includes(comment.name) && comment.from >= from && comment.to <= to) found = true;
  });
  return found;
}

/** Whether `expression` needs parentheses as a concise arrow body. */
function needsParens(node: SyntaxNode, expression: string): boolean {
  return node.name === "ObjectExpression" || node.name === "SequenceExpression" || expression.startsWith("{");
}

/**
 * The braces around the arrow function body at `node`, when they can be removed. Positions in
 * `node` are local to `offset`: 0 in the main tree, the overlay's start in a Svelte expression.
 */
export function arrowFunctionBracesOf(node: SyntaxNode, source: Source, offset = 0): ArrowFunctionBraces | null {
  if (node.name !== "ArrowFunction") return null;
  let arrow: SyntaxNode | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "Arrow") arrow = child;
  }
  const block = node.lastChild;
  if (!arrow || !block || block.name !== "Block" || block.from < arrow.to) return null;
  // Incomplete code, a comment inside the braces or between `=>` and `{` would get lost.
  if (hasError(node)) return null;
  if (/[^\s]/.test(source(arrow.to, block.from))) return null;
  if (hasComment(node, arrow.to, block.to)) return null;

  const statements: SyntaxNode[] = [];
  for (let child = block.firstChild; child; child = child.nextSibling) {
    if (child.name === "{" || child.name === "}") continue;
    if (COMMENTS.includes(child.name)) return null;
    statements.push(child);
  }
  if (statements.length !== 1) return null;
  const statement = statements[0]!;
  if (statement.name !== "ReturnStatement") return null;
  const keyword = statement.firstChild;
  const value = keyword?.nextSibling ?? null;
  if (!keyword || keyword.name !== "return" || !value || value.name === ";") return null;

  // After `}` a line break ends the statement; after an expression these would continue it.
  if (CONTINUES.test(source(node.to, node.to + LOOKAHEAD))) return null;

  const expression = source(value.from, value.to);
  const insert = needsParens(value, expression) ? `(${expression})` : expression;
  const change = { from: offset + block.from, to: offset + block.to, insert };
  return { from: offset + node.from, to: offset + node.to, change, caret: change.from };
}

/** Visits `tree` and the expressions a mixed parser (Svelte) mounted on top of it. */
function collect(
  tree: Tree,
  offset: number,
  doc: Text,
  treeLength: number,
  docLength: number,
  out: ArrowFunctionBraces[],
): void {
  const source: Source = (from, to) => doc.sliceString(offset + from, offset + to);
  tree.iterate({
    enter(ref) {
      // Overlaid trees (Svelte's `{…}`) are not visited by `iterate`, so recurse into their mounts.
      if (ref.tree) {
        const mounted = ref.node.prop(NodeProp.mounted);
        const start = mounted?.overlay?.[0];
        if (mounted && start) collect(mounted.tree, offset + ref.from + start.from, doc, treeLength, docLength, out);
      }
      if (ref.name !== "ArrowFunction") return;
      // The rest of a long file may not be parsed yet.
      if (offset + ref.to >= treeLength && treeLength < docLength) return;
      const found = arrowFunctionBracesOf(ref.node, source, offset);
      if (found) out.push(found);
    },
  });
}

/** Every arrow function whose braces can be removed in `state`, in document order. */
export function arrowFunctionBraces(state: EditorState, tree: Tree = syntaxTree(state)): ArrowFunctionBraces[] {
  const out: ArrowFunctionBraces[] = [];
  collect(tree, 0, state.doc, tree.length, state.doc.length, out);
  return out.sort((a, b) => a.from - b.from);
}

/** The innermost arrow function whose braces can be removed and that contains `pos`. */
export function arrowFunctionBracesAt(state: EditorState, pos: number): ArrowFunctionBraces | null {
  const tree = syntaxTree(state);
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const seen = new Set<string>();
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== "ArrowFunction" || pos < node.from || pos > node.to) continue;
      const key = `${node.from}:${node.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!parsedTo(state, node.to)) continue;
      const found = arrowFunctionBracesOf(node, source);
      if (found) return found;
    }
  }
  return null;
}

function apply(view: EditorView, found: ArrowFunctionBraces) {
  view.dispatch({
    changes: found.change,
    selection: { anchor: found.caret },
    userEvent: "input",
    scrollIntoView: true,
  });
}

function mappedCaret(pos: number, found: ArrowFunctionBraces): number {
  const { change } = found;
  if (pos <= change.from) return pos;
  if (pos >= change.to) return pos + change.insert.length - (change.to - change.from);
  return change.from;
}

function rewriteAt(state: EditorState, pos: number): Rewrite | null {
  const found = arrowFunctionBracesAt(state, pos);
  return found ? { ...found.change, caret: mappedCaret(pos, found) } : null;
}

/** The action at the caret: replace the braced body with the returned expression. */
export function arrowFunctionBracesIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  const found = arrowFunctionBracesAt(state, state.selection.main.head);
  if (!found) return [];
  return rewriteIntention(view, INTENTION_ID, tx("Remove braces around arrow function body"), rewriteAt);
}

function fixOf(view: EditorView, found: ArrowFunctionBraces, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Remove braces around arrow function body"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      apply(view, found);
    },
  };
}

/** The fix for each removable arrow body of the diagnostic range `from..to`. */
export function arrowFunctionBracesFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  return arrowFunctionBraces(state)
    .filter((found) => found.from <= to && found.to >= from)
    .map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: ArrowFunctionBraces): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "info",
    message: tx("Redundant braces around arrow function body"),
    source: "JavaScript and TypeScript",
    code: JS_ARROW_FUNCTION_BRACES_INSPECTION,
  };
}

class ArrowFunctionBracesPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JS_ARROW_FUNCTION_BRACES_PRODUCER);
    this.offProfile = subscribeInspectionProfile(() => this.schedule());
    this.schedule();
  }

  update(u: ViewUpdate) {
    if (u.docChanged) this.schedule();
  }

  destroy() {
    this.schedule.cancel();
    this.offProfile();
    this.release?.();
  }

  private publish(items: Diagnostic[]) {
    if (!this.path) return;
    setFileDiagnostics(this.path, JS_ARROW_FUNCTION_BRACES_PRODUCER, items);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private run() {
    const doc = docOf(this.view);
    if (!doc || isLibrarySource(doc)) return;
    if (!isOn()) {
      this.publish([]);
      return;
    }
    const state = this.view.state;
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    this.publish(arrowFunctionBraces(state, tree).map((found) => diagnosticOf(state.doc, found)));
  }
}

/** Reports removable arrow function braces in JavaScript-family files. */
export function arrowFunctionBracesExtension(): Extension {
  return ViewPlugin.fromClass(ArrowFunctionBracesPlugin);
}
