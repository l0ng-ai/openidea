/** "Send to Agent": the editor selection or Project view files as `@` references (a library file's code or the file itself when it has none). */
import { activeEditor, useEditorRegistry } from "@/editor/api";
import { noteCopySource } from "@/platform/clipboardSource";
import { isVirtualUri } from "@/platform/virtualDocs";
import { addReferences, addSnippet, attachOutsideFile, canReference, type ReferenceTarget } from "./store";

/** The active editor's file, with the selected lines when there is a selection; empty without one to reference. */
export function selectionTarget(): ReferenceTarget[] {
  const handle = activeEditor();
  if (!handle || isVirtualUri(handle.ctx.path)) return [];
  const { state } = handle.view;
  const sel = state.selection.main;
  // A selection ending at a line start does not include that line.
  const end = sel.to > sel.from && state.doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to;
  const lines = sel.empty ? undefined : { from: state.doc.lineAt(sel.from).number, to: state.doc.lineAt(end).number };
  return [{ path: handle.ctx.path, lines }];
}

/** Adds {@link selectionTarget} to the agent message. */
export function sendSelection(): boolean {
  const handle = activeEditor();
  const [target] = selectionTarget();
  if (!handle || !target) return false;
  const { lines } = target;
  const { state } = handle.view;
  const sel = state.selection.main;
  // A library's source (the standard library, a jar's sources) has no `@` reference: its
  // selected code goes into the message, and the whole file is attached.
  if (!canReference(handle.ctx.path)) {
    if (!lines) return attachOutsideFile(handle.ctx.path);
    addSnippet(handle.ctx.path, lines, state.sliceDoc(sel.from, sel.to));
    return true;
  }
  return addReferences([target]) > 0;
}

/** Files and folders (with a trailing slash) from the Project view. */
export const pathTargets = (paths: readonly string[]): ReferenceTarget[] => paths.map((path) => ({ path }));
export const sendPaths = (paths: readonly string[]): boolean => addReferences(pathTargets(paths)) > 0;

/**
 * Notes the lines an editor's copy takes (the whole line when nothing is selected), so pasting
 * them into the composer references the file's lines.
 */
export function trackEditorCopies(): () => void {
  const onCopy = (e: ClipboardEvent) => {
    const handle = [...useEditorRegistry.getState().editors].find((h) =>
      h.view.contentDOM.contains(e.target as Node | null),
    );
    if (!handle || isVirtualUri(handle.ctx.path)) return;
    const { state } = handle.view;
    const sel = state.selection.main;
    const first = state.doc.lineAt(sel.from);
    // A selection ending at a line start does not include that line.
    const last = state.doc.lineAt(sel.to > sel.from && state.doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to);
    const text = sel.empty ? first.text : state.sliceDoc(sel.from, sel.to);
    noteCopySource(text, { kind: "file", path: handle.ctx.path, from: first.number, to: last.number });
  };
  document.addEventListener("copy", onCopy, true);
  return () => document.removeEventListener("copy", onCopy, true);
}
