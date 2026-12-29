/** "Send to Agent": the editor selection or Project view files as `@` references (a library file's code or the file itself when it has none). */
import type { EditorState } from "@codemirror/state";
import { activeEditor, useEditorRegistry } from "@/editor/api";
import { noteCopySource } from "@/platform/clipboardSource";
import { isRemoteWindow } from "@/platform/remote";
import { isVirtualUri, virtualContainer, virtualName } from "@/platform/virtualDocs";
import { addReferences, addSnippet, attachOutsideFile, canReference, type ReferenceTarget } from "./store";

/** The selected lines; undefined without a selection. */
function selectedLines({ doc, selection }: EditorState): ReferenceTarget["lines"] {
  const sel = selection.main;
  if (sel.empty) return undefined;
  // A selection ending at a line start does not include that line.
  const end = doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to;
  return { from: doc.lineAt(sel.from).number, to: doc.lineAt(end).number };
}

/** Whether text is selected in the active editor. */
export const hasSelection = (): boolean => activeEditor()?.view.state.selection.main.empty === false;

/** The active editor's file, with the selected lines when there is a selection; empty without one to reference. */
export function selectionTarget(): ReferenceTarget[] {
  const handle = activeEditor();
  if (!handle || isVirtualUri(handle.ctx.path)) return [];
  return [{ path: handle.ctx.path, lines: selectedLines(handle.view.state) }];
}

/** Adds {@link selectionTarget} to the agent message. */
export function sendSelection(): boolean {
  const handle = activeEditor();
  if (!handle) return false;
  const { path } = handle.ctx;
  const { state } = handle.view;
  const lines = selectedLines(state);
  const virtual = isVirtualUri(path);
  if (!virtual && canReference(path)) return addReferences([{ path, lines }]) > 0;
  // A library's source (the standard library, a jar's sources, a decompiled class) has no `@`
  // reference: its selected code goes into the message, or the whole file is attached.
  if (lines) {
    const name = virtual ? [virtualContainer(path), virtualName(path)].filter(Boolean).join(" › ") : path;
    addSnippet(name, lines, state.sliceDoc(state.selection.main.from, state.selection.main.to));
    return true;
  }
  return !virtual && attachOutsideFile(path);
}

/** Files and folders (with a trailing slash) from the Project view. */
export const pathTargets = (paths: readonly string[]): ReferenceTarget[] => paths.map((path) => ({ path }));
/** Adds them to the agent message: `@` references, or attachments for files outside this window's projects. */
export function sendPaths(paths: readonly string[]): boolean {
  const attached = isRemoteWindow() ? [] : paths.filter((path) => !/[\\/]$/.test(path) && !canReference(path));
  const referenced = paths.filter((path) => !attached.includes(path));
  const added = referenced.length > 0 && addReferences(pathTargets(referenced)) > 0;
  return attached.map(attachOutsideFile).some(Boolean) || added;
}

/**
 * Notes the lines an editor's copy takes (the whole line when nothing is selected), so pasting
 * them into the composer references the file's lines.
 */
export function trackEditorCopies(): () => void {
  const onCopy = (e: ClipboardEvent) => {
    const handle = [...useEditorRegistry.getState().editors].find((h) =>
      h.view.contentDOM.contains(e.target as Node | null),
    );
    if (!handle || isVirtualUri(handle.ctx.path)) return noteCopySource("", null);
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
