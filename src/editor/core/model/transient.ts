import { ChangeSet, type Text, type Transaction } from "@codemirror/state";
import { transientChange } from "@/editor/api";
import { minimalChanges } from "../sync/diff";

/**
 * Tracks the temporary changes that make a view's document differ from the document model —
 * the preedit of an IME composition that Vim's Normal/Visual mode keeps out of the model.
 * Edits are translated between the view's coordinates and the model's, so a real edit made
 * while a composition is active neither reaches the model with the wrong document length nor
 * gets lost when the preedit is removed.
 */
export class TransientDoc {
  /** Model document → view document; null when they are equal. */
  private changes: ChangeSet | null = null;

  get active(): boolean {
    return this.changes !== null;
  }

  /**
   * Records a transaction applied to the view. Returns the change to apply to the model (in
   * model coordinates), or null when the transaction is temporary. `model` is the model text
   * before the transaction.
   */
  local(tr: Transaction, model: Text): ChangeSet | null {
    if (!tr.docChanged) return null;
    if (tr.annotation(transientChange)) {
      const next = this.changes ? this.changes.compose(tr.changes) : tr.changes;
      // Putting back what a preedit replaced leaves a change over equal text: edits inside it
      // could not be mapped to the model.
      this.changes = next.empty || tr.newDoc.eq(model) ? null : next;
      return null;
    }
    const transient = this.changes;
    if (!transient) return tr.changes;
    // Map the edit over the inverse of the temporary changes to get model coordinates.
    const edit = tr.changes.map(transient.invert(model));
    const modelAfter = edit.apply(model);
    // Carry the temporary changes over the edit, unless the edit touched the preedit itself
    // (boundary insertions and replacements make a plain OT mapping lose or move preedit text).
    let next = transient.map(edit, true);
    if (modelAfter.eq(tr.newDoc)) next = ChangeSet.empty(modelAfter.length);
    else if (!next.apply(modelAfter).eq(tr.newDoc)) {
      const diff = minimalChanges(modelAfter.toString(), tr.newDoc.toString());
      next = diff.length ? ChangeSet.of(diff, modelAfter.length) : ChangeSet.empty(modelAfter.length);
    }
    this.changes = next.empty ? null : next;
    return edit;
  }

  /** Maps a model change into view coordinates and updates the temporary changes over it. */
  external(changes: ChangeSet): ChangeSet {
    const transient = this.changes;
    if (!transient) return changes;
    const mapped = changes.map(transient);
    const next = transient.map(changes, true);
    this.changes = next.empty ? null : next;
    return mapped;
  }

  /** The change reverting the view document to the model text. */
  restore(model: Text): ChangeSet | null {
    return this.changes ? this.changes.invert(model) : null;
  }

  reset() {
    this.changes = null;
  }
}
