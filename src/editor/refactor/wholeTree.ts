import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Tree } from "@lezer/common";

const PARSE_BUDGET_MS = 50;

/** What the parser has after a short time: in a long file, code below the end of the tree is missing. */
export const quickTree = (state: EditorState) =>
  ensureSyntaxTree(state, state.doc.length, PARSE_BUDGET_MS) ?? syntaxTree(state);

/** The tree of the whole file, parsed in slices that let the window respond; null when the text changes meanwhile. */
export async function wholeTree(view: EditorView): Promise<Tree | null> {
  const { doc } = view.state;
  while (view.state.doc === doc) {
    // A very large file has no parser.
    if (!view.state.facet(language)) return syntaxTree(view.state);
    const tree = ensureSyntaxTree(view.state, doc.length, PARSE_BUDGET_MS);
    if (tree) return tree;
    // oxlint-disable-next-line no-await-in-loop -- each slice continues the one before
    await new Promise((resolve) => setTimeout(resolve));
  }
  return null;
}
