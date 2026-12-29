import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { Tree } from "@lezer/common";

const trees = new WeakMap<EditorState, Tree>();

/** The Python syntax tree of `state`, parsed to the end within one 50 ms budget shared by all callers for the same state. */
export function pythonSyntax(state: EditorState): Tree {
  const cached = trees.get(state);
  if (cached) return cached;
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  trees.set(state, tree);
  return tree;
}
