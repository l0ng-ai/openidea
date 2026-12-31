/**
 * PhpStorm's two list-syntax intentions: `list($a, $b) = $x` ↔ `[$a, $b] = $x`. Only
 * destructuring targets (assignment left sides, `foreach` values and patterns nested in
 * them) are converted, always as a whole: PHP rejects a target that mixes `[]` and `list()`.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { docOf } from "../../lsp";

const COMMENTS = new Set(["LineComment", "BlockComment"]);
type Direction = "short" | "traditional";

/**
 * Whether the name at `from` follows a token that makes `list` a name: `Foo::list()`,
 * `$o->list()`, `\list()`, `function list()` or `new list()`.
 */
function isCalleeName(state: EditorState, from: number): boolean {
  let at = from;
  while (at > 0) {
    if (/\s/.test(state.sliceDoc(at - 1, at))) at--;
    else {
      const before = syntaxTree(state).resolveInner(at, -1);
      if (!COMMENTS.has(before.name)) break;
      at = before.from;
    }
  }
  const two = state.sliceDoc(Math.max(0, at - 2), at);
  if (two === "::" || two === "->") return true;
  if (state.sliceDoc(Math.max(0, at - 1), at) === "\\") return true;
  return /(?:^|[^\w$])(?:function|new)(?:\s|&)*$/i.test(state.sliceDoc(Math.max(0, at - 30), at));
}

/** The parser reports a reference in `list(&$a)` as an error, though PHP allows it. */
const isAmpersandError = (state: EditorState, node: SyntaxNode) =>
  node.name === "⚠" && state.sliceDoc(node.from, node.to) === "&";

/** Whether `node` has an error of its own, reading past `&` when `ampersands` allows it. */
function broken(node: SyntaxNode, state: EditorState, ampersands = false): boolean {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== "⚠") continue;
    if (!ampersands || !isAmpersandError(state, child)) return true;
    let next = child.nextSibling;
    while (next && COMMENTS.has(next.name)) next = next.nextSibling;
    if (!next || next.name === "⚠" || !/^[A-Za-z_]/.test(next.name)) return true;
  }
  return false;
}

/** The value expression of a `key => value` pair, after its `=>`. */
function pairValue(state: EditorState, pair: SyntaxNode): SyntaxNode | null {
  let arrow: SyntaxNode | null = null;
  for (let child = pair.firstChild; child; child = child.nextSibling)
    if (child.name === "=>") {
      arrow = child;
      break;
    }
  if (!arrow) return null;
  for (let child = arrow.nextSibling; child; child = child.nextSibling) {
    if (COMMENTS.has(child.name) || child.name === "&" || isAmpersandError(state, child)) continue;
    return child;
  }
  return null;
}

/**
 * A short array literal `[…]`. The `[` matters: the parser wraps a run of `&$a` references in
 * `list(&$a, &$b)` in an `ArrayExpression` that has no brackets, and that is not a pattern.
 */
const isShortArray = (node: SyntaxNode) => node.name === "ArrayExpression" && node.firstChild?.name === "[";

/**
 * The bracketless `ArrayExpression` the parser recovers a run of `&$a` references into, such as the
 * `&$a, &$b` of `list(&$a, &$b)`: it holds the elements of the list and empty error tokens at its ends.
 */
function isReferenceRecovery(node: SyntaxNode): boolean {
  if (node.name !== "ArrayExpression" || isShortArray(node)) return false;
  const first = node.firstChild;
  const last = node.lastChild;
  if (!first || first.name !== "⚠" || first.from !== first.to || !last || last.name !== "⚠" || last.from !== last.to)
    return false;
  for (let child = first.nextSibling; child && child !== last; child = child.nextSibling) {
    if (child.name === "⚠" && child.from !== child.to) return false;
  }
  return true;
}

/** The keyword, value list and parentheses of a `list(…)`, or null while it is incomplete. */
function traditionalList(state: EditorState, node: SyntaxNode) {
  const keyword = node.getChild("list");
  const values = node.getChild("ValueList");
  if (!keyword || !values) return null;
  const open = values.firstChild;
  const close = values.lastChild;
  const next = keyword.nextSibling;
  if (!open || !close || !next || open.name !== "(" || close.name !== ")") return null;
  if (broken(node, state) || broken(values, state, true)) return null;
  return { keyword, next, values, open, close };
}

/** The opening and closing brackets of a short `[…]`, or null while it is incomplete. */
function shortBrackets(state: EditorState, node: SyntaxNode) {
  const open = node.firstChild;
  const close = node.lastChild;
  if (!open || !close || open.name !== "[" || close.name !== "]" || open.to > close.from) return null;
  if (broken(node, state)) return null;
  return { open, close };
}

/** Whether `node` is the value target of a `foreach`. */
function isForeachTarget(spec: SyntaxNode, node: SyntaxNode): boolean {
  const as = spec.getChild("as");
  return !!as && node.from >= as.to;
}

/**
 * The outermost pattern of the destructuring target `node` belongs to: left of `=` or a `foreach`
 * value. Null when `node` is not a destructuring target.
 */
function outermostPattern(state: EditorState, node: SyntaxNode): SyntaxNode | null {
  let current = node;
  for (;;) {
    const parent = current.parent;
    if (!parent) return null;
    if (parent.name === "AssignmentExpression") {
      const op = parent.getChild("AssignOp");
      const isTarget =
        !!op && state.sliceDoc(op.from, op.to) === "=" && current.from < op.from && current.to <= op.from;
      return isTarget ? current : null;
    }
    if (parent.name === "ForSpec") return isForeachTarget(parent, current) ? current : null;
    if (parent.name === "Pair") {
      const value = pairValue(state, parent);
      if (!value || value.from !== current.from || value.to !== current.to) return null;
      const owner = parent.parent;
      if (!owner) return null;
      if (owner.name === "ForSpec") return current;
      if (owner.name === "ValueList") {
        const list = owner.parent;
        if (!list || list.name !== "ListExpression") return null;
        current = list;
        continue;
      }
      if (isShortArray(owner)) {
        current = owner;
        continue;
      }
      return null;
    }
    if (parent.name === "ValueList") {
      const list = parent.parent;
      if (!list || list.name !== "ListExpression") return null;
      current = list;
      continue;
    }
    if (isShortArray(parent)) {
      current = parent;
      continue;
    }
    return null;
  }
}

/**
 * Adds the edits for the pattern at `node` and the patterns nested in it; false when any of
 * them is incomplete.
 */
function collectPattern(state: EditorState, node: SyntaxNode, to: Direction, changes: ChangeSpec[]): boolean {
  if (node.name === "ListExpression") {
    const keyword = node.getChild("list");
    if (!keyword) return false;
    // A call such as `Foo::list($a)` sits in an element position but is not a list pattern.
    if (isCalleeName(state, keyword.from)) return true;
    const list = traditionalList(state, node);
    if (!list) return false;
    const { open, close, values, next } = list;
    if (to === "short") {
      changes.push(
        // A comment may stand between the keyword and the parenthesis.
        { from: list.keyword.from, to: next.from },
        { from: open.from, to: open.to, insert: "[" },
      );
    }
    if (!collectElements(state, values, to, changes)) return false;
    if (to === "short") changes.push({ from: close.from, to: close.to, insert: "]" });
    return true;
  }
  if (isShortArray(node)) {
    const brackets = shortBrackets(state, node);
    if (!brackets) return false;
    if (to === "traditional") changes.push({ from: brackets.open.from, to: brackets.open.to, insert: "list(" });
    if (!collectElements(state, node, to, changes)) return false;
    if (to === "traditional") changes.push({ from: brackets.close.from, to: brackets.close.to, insert: ")" });
    return true;
  }
  return true;
}

/** Visits the target expressions of `container` (a `ValueList` or a short array), descending into patterns. */
function collectElements(state: EditorState, container: SyntaxNode, to: Direction, changes: ChangeSpec[]): boolean {
  for (let child = container.firstChild; child; child = child.nextSibling) {
    if (child.name === "ArrayExpression" && !isShortArray(child)) {
      if (!isReferenceRecovery(child) || !collectElements(state, child, to, changes)) return false;
      continue;
    }
    let target = child;
    if (child.name === "Pair") {
      if (broken(child, state, true)) return false;
      const value = pairValue(state, child);
      if (!value) return false;
      target = value;
    }
    if (target.name !== "ListExpression" && !isShortArray(target)) continue;
    if (!collectPattern(state, target, to, changes)) return false;
  }
  return true;
}

/** The edits that convert the list-syntax destructuring whose keyword or opening token is at `pos`, or null. */
export function shortListChanges(
  state: EditorState,
  pos: number,
): { to: "short" | "traditional"; changes: ChangeSpec[] } | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
    while (node && node.name !== "ListExpression" && !isShortArray(node)) node = node.parent;
    if (!node) continue;
    if (node.name === "ListExpression") {
      const keyword = node.getChild("list");
      const values = node.getChild("ValueList");
      const open = values?.firstChild;
      const close = values?.lastChild;
      if (!keyword || !open || !close || open.name !== "(" || close.name !== ")" || pos < keyword.from) continue;
      if (pos > open.to) continue;
      if (isCalleeName(state, keyword.from)) continue;
      const pattern = outermostPattern(state, node);
      const changes: ChangeSpec[] = [];
      if (!pattern || !collectPattern(state, pattern, "short", changes)) continue;
      return { to: "short", changes };
    }
    const open = node.firstChild;
    const close = node.lastChild;
    if (!open || !close || open.name !== "[" || close.name !== "]" || pos < open.from) continue;
    if (pos > open.to) continue;
    const pattern = outermostPattern(state, node);
    const changes: ChangeSpec[] = [];
    if (!pattern || !collectPattern(state, pattern, "traditional", changes)) continue;
    return { to: "traditional", changes };
  }
  return null;
}

/** Whether the project is set to a PHP version without short list syntax. */
function lacksShortList(): boolean {
  const level = useProject.getState().settings?.languages?.php?.languageLevel;
  return !!level && Number(level) < 7.1;
}

export function phpShortListIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = shortListChanges(state, state.selection.main.head);
  if (!found || (found.to === "short" && lacksShortList())) return [];
  return [
    {
      id: found.to === "short" ? "php.shortList" : "php.traditionalList",
      label: found.to === "short" ? tx("Convert to short list syntax") : tx("Convert to traditional list syntax"),
      icon: "bulb",
      // The document may have changed while the popup waited for the language server.
      run: () => {
        const now = shortListChanges(view.state, view.state.selection.main.head);
        if (now?.to === found.to) view.dispatch({ changes: now.changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
