/**
 * PhpStorm's fix for traditional array literals: turns the `array(…)` whose keyword is at the caret
 * into `[…]`, together with the ones nested in it.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

const COMMENTS = new Set(["LineComment", "BlockComment"]);

/** Whether the name at `from` follows `::`: `Foo::array(…)` calls a method, but the parser can read it as a literal. */
export function isMethodName(state: EditorState, from: number): boolean {
  let at = from;
  while (at > 0) {
    if (/\s/.test(state.sliceDoc(at - 1, at))) at--;
    else {
      const before = syntaxTree(state).resolveInner(at, -1);
      if (!COMMENTS.has(before.name)) break;
      at = before.from;
    }
  }
  return state.sliceDoc(Math.max(0, at - 2), at) === "::";
}

/**
 * The keyword and parentheses of an `array(…)` literal; null for `[…]` and while the literal is
 * incomplete. Errors deeper inside don't count: the parser reports some valid code, such as `Foo::list()`.
 */
export function traditionalArray(state: EditorState, node: SyntaxNode) {
  const keyword = node.name === "ArrayExpression" ? node.getChild("array") : null;
  const values = keyword && node.getChild("ValueList");
  const open = values?.firstChild;
  const close = values?.lastChild;
  if (!keyword || open?.name !== "(" || close?.name !== ")") return null;
  if (node.getChild("⚠") || values!.getChild("⚠") || isMethodName(state, keyword.from)) return null;
  return { keyword, open, close };
}

/** The edits that shorten the `array(…)` whose keyword or opening parenthesis is at `pos`, or null when none is there. */
export function shortArrayChanges(state: EditorState, pos: number): ChangeSpec[] | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
    while (node && !(node.name === "ArrayExpression" && node.getChild("array"))) node = node.parent;
    const literal = node && traditionalArray(state, node);
    if (!literal || pos < literal.keyword.from || pos > literal.open.to) continue;
    const changes: ChangeSpec[] = [];
    node!.cursor().iterate((n) => {
      const array = n.name === "ArrayExpression" ? traditionalArray(state, n.node) : null;
      if (!array) return;
      const { keyword, open, close } = array;
      changes.push(
        // A comment may stand between the keyword and the parenthesis.
        { from: keyword.from, to: keyword.nextSibling!.from },
        { from: open.from, to: open.to, insert: "[" },
        { from: close.from, to: close.to, insert: "]" },
      );
    });
    return changes;
  }
  return null;
}

export function phpShortArrayIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  if (!shortArrayChanges(state, state.selection.main.head)) return [];
  return [
    {
      id: "php.shortArray",
      label: tx("Convert to short array syntax"),
      icon: "bulb",
      // The document may have changed while the popup waited for the language server.
      run: () => {
        const changes = shortArrayChanges(view.state, view.state.selection.main.head);
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
