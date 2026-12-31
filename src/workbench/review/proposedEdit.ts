/**
 * Edits an agent outside the IDE wants to make, shown as a diff the user accepts or rejects. The
 * diff tab carries only the edit's id; whatever closes the tab without a decision rejects the edit.
 */
import { editorService } from "@/workbench/contributions";

export const PROPOSED_EDIT_KIND = "review.proposedEdit";

const pending = new Map<number, (accept: boolean) => void>();

type Context = { kind: string; id?: unknown } | undefined;

export function proposedEditId(context: Context): number | null {
  return context?.kind === PROPOSED_EDIT_KIND && typeof context.id === "number" ? context.id : null;
}

/** The tab key of the edit's diff: two edits with equal texts are two tabs. */
export const proposedEditKey = (id: number) => `diff:proposed:${id}`;

/** Returns the diff's `context`, or null when the edit is already shown. */
export function addProposedEdit(id: number, answer: (accept: boolean) => void) {
  if (pending.has(id)) return null;
  pending.set(id, answer);
  return { kind: PROPOSED_EDIT_KIND, id };
}

export function answerProposedEdit(id: number, accept: boolean) {
  const answer = pending.get(id);
  if (!answer) return;
  answer(accept);
  dropProposedEdit(id);
}

/** The user closed the diff: without a decision that rejects the edit. */
export function proposedEditTabClosed(id: number) {
  const answer = pending.get(id);
  pending.delete(id);
  answer?.(false);
}

/** Closes the diff without an answer: the agent withdrew the edit. */
export function dropProposedEdit(id: number) {
  if (!pending.delete(id)) return;
  void editorService().closeInput?.(proposedEditKey(id));
}
