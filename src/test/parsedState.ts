import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, type EditorStateConfig } from "@codemirror/state";

/**
 * An editor state with its whole syntax tree. A new state only parses for some milliseconds, so on
 * a busy machine the tree may end early.
 */
export function parsedState(config: EditorStateConfig): EditorState {
  const state = EditorState.create(config);
  ensureSyntaxTree(state, state.doc.length, 10_000);
  // The state keeps the tree it was created with; the next one takes what was parsed since.
  return state.update({}).state;
}
