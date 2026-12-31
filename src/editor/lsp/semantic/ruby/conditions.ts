/**
 * RubyMine's fixes for a condition that reads better with the opposite keyword (`if !a` as
 * `unless a`, `while !a` as `until a`, and `unless … else` as `if … else`), and its conversion
 * between `{ … }` and `do … end` blocks. The editor has no Ruby parse tree of its own, so the
 * backend finds them (`ruby_conditions.rs`, `ruby_blocks.rs`).
 */
import type { EditorView } from "@codemirror/view";
import { whenSynced, type ContributedIntention } from "@/editor/api";
import { structure } from "@/editor/structure";
import { tx } from "@/platform/i18n";
import { isCancelled } from "@/platform/ipc";
import { docOf, isUnavailable } from "../../lsp";
import { offsetToPos, textEditsToChanges } from "../../positions";

export async function conditionIntentions(view: EditorView, signal: AbortSignal): Promise<ContributedIntention[]> {
  const doc = docOf(view);
  const { state } = view;
  const { empty, head } = state.selection.main;
  if (!doc || doc.readOnly || state.readOnly || !empty) return [];
  await whenSynced(view);
  if (signal.aborted || view.state.doc !== state.doc) return [];
  const found = await structure.rewriteAt(doc.doc, offsetToPos(state.doc, head), { signal }).catch((e: unknown) => {
    // A file too large to parse has no such action.
    if (isCancelled(e) || isUnavailable(e)) return null;
    throw e;
  });
  if (!found || signal.aborted || view.state.doc !== state.doc) return [];
  const { from, to, edits } = found;
  const run = () => {
    // The edits are for the text the backend saw.
    if (view.state.doc !== state.doc) return;
    view.dispatch({ changes: textEditsToChanges(state.doc, edits), userEvent: "input", scrollIntoView: true });
  };
  return [{ id: "ruby.rewrite", label: tx`Replace '${from}' with '${to}'`, icon: "bulb", run }];
}
