/**
 * Links a save-time cleanup transaction (`input.save`: trailing-space trimming,
 * trailing blank lines, final newline) to the preceding undoable edit in the
 * same pane without composing their `ChangeSet`s. Undoing the cleanup also
 * undoes the edit before it, and redoing that edit replays the linked cleanup.
 * When no undoable edit precedes the save, the cleanup stays a standalone step.
 */
import { invertedEffects, isolateHistory, redo, undo } from "@codemirror/commands";
import { StateEffect, type EditorState, type Extension, type Transaction } from "@codemirror/state";

/** Marks a save-cleanup history event that undoes and redoes together with the edit before it. */
const linkedSaveCleanup = StateEffect.define<boolean>();

export const saveCleanupHistory: Extension = invertedEffects.of((tr) =>
  tr.effects.filter((effect) => effect.is(linkedSaveCleanup)).map((effect) => linkedSaveCleanup.of(effect.value)),
);

function peekHistory(state: EditorState, side: "undo" | "redo"): Transaction | null {
  let result: Transaction | null = null;
  (side === "undo" ? undo : redo)({
    state,
    dispatch: (tr) => {
      result = tr;
    },
  });
  return result;
}

function isLinkedSaveCleanup(tr: Transaction): boolean {
  return tr.effects.some((effect) => effect.is(linkedSaveCleanup));
}

/** Whether `state` has an undoable document edit immediately before a save cleanup. */
function hasPrecedingEdit(state: EditorState): boolean {
  const previous = peekHistory(state, "undo");
  return !!previous && (previous.docChanged || isLinkedSaveCleanup(previous));
}

/** Transaction options for a save cleanup on `state`: linked when an edit precedes it, standalone otherwise. */
export function saveCleanupTransactionOptions(state: EditorState) {
  return {
    userEvent: "input.save",
    annotations: isolateHistory.of("full"),
    ...(hasPrecedingEdit(state) ? { effects: linkedSaveCleanup.of(true) } : {}),
  };
}

/**
 * Runs the follow-up undo or redo step for a linked save cleanup after `transactions`
 * have been applied to `target`.
 */
export function followLinkedSaveCleanup(
  transactions: readonly Transaction[],
  target: { state: EditorState; dispatch: (tr: Transaction) => void },
): void {
  const last = transactions[transactions.length - 1];
  if (!last) return;
  if (last.isUserEvent("undo") && isLinkedSaveCleanup(last)) {
    const next = peekHistory(target.state, "undo");
    if (next && (next.docChanged || isLinkedSaveCleanup(next))) target.dispatch(next);
    return;
  }
  if (last.isUserEvent("redo")) {
    const next = peekHistory(target.state, "redo");
    if (next && isLinkedSaveCleanup(next)) target.dispatch(next);
  }
}
