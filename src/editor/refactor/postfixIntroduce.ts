/**
 * Editors whose next refactoring is a postfix `.var`: after naming the introduced variable the
 * caret goes to the statement end, as IDEA does. One-shot, consumed at the entry of
 * `runRefactoring` and threaded down to the in-place rename. Apart from the refactorings, which
 * load on first use: the postfix templates mark their editor from start-up code.
 */
import type { EditorView } from "@codemirror/view";

const postfixIntroduce = new WeakSet<EditorView>();

/** Marks the introduce about to start in `view` as a postfix `.var`. */
export function markPostfixIntroduce(view: EditorView): void {
  postfixIntroduce.add(view);
}

export function consumePostfixIntroduce(view: EditorView): boolean {
  return postfixIntroduce.delete(view);
}
