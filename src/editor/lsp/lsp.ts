/** Shared plumbing: per-editor document facet, IPC wrapper and error policy. */
import { Facet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
  activeEditor,
  editorsFor,
  focusedDiffPane,
  whenAllSynced,
  type EditorDocContext,
  type WorkingCopyResolver,
  type WorkingCopyTarget,
} from "@/editor/api";
import type { Action } from "@/platform/actions";
import { IpcError, call, isCancelled, isTauri, unavailableText } from "@/platform/ipc";
import { hasInvokeRoute } from "@/platform/tauriCore";
import { tx } from "@/platform/i18n";
import type { IdeError, ReferencesIncomplete } from "@/bindings";
import { editorService } from "@/workbench/contributions";
import { showHint } from "./hint";

/** The backend document an editor shows (provided by this module's contribution). */
export const lspDoc = Facet.define<EditorDocContext, EditorDocContext | null>({
  combine: (values) => values[0] ?? null,
});

export function docOf(view: EditorView): EditorDocContext | null {
  return view.state.facet(lspDoc);
}

/** Set on a revision pane: navigation from it runs in the working copy (see `viaWorkingCopy`). */
export const workingCopyTarget = Facet.define<WorkingCopyResolver, WorkingCopyResolver | null>({
  combine: (values) => values[0] ?? null,
});

const WORKING_COPY_WAIT_MS = 3000;

/** Opens the working file at the position of `offset` in a revision pane and runs `fn` on its editor. */
export async function viaWorkingCopy(view: EditorView, offset: number, fn: (editor: EditorView) => unknown) {
  const target: WorkingCopyTarget | undefined = await view.state.facet(workingCopyTarget)?.(view, offset);
  if (!target) return;
  if ("hint" in target) return showHint(view, target.hint);
  try {
    await editorService().openFile(target.path, { selection: { line: target.line, col: target.col }, focus: true });
  } catch {
    return showHint(view, "The file could not be opened for navigation");
  }
  // Past the deadline the user is already at the mapped line in the working file: stop quietly.
  const editor = await untilFound(() => {
    const active = activeEditor();
    if (active?.tabId && active.ctx.path === target.path && docOf(active.view)) return active;
    return editorsFor(target.path).find((e) => e.tabId && docOf(e.view));
  }, Date.now() + WORKING_COPY_WAIT_MS);
  if (editor) void fn(editor.view);
}

async function untilFound<T>(find: () => T | undefined, deadline: number): Promise<T | undefined> {
  const found = find();
  if (found || Date.now() > deadline) return found;
  await new Promise((r) => setTimeout(r, 50));
  return untilFound(find, deadline);
}

const docUsable = (view: EditorView) => !!docOf(view);

/**
 * `action` also in a diff or a file preview (Find in Files, TODO): on its focused pane, never on
 * the text tab behind it. A revision pane has no document of its own: with the default `usable`
 * the action runs in the working copy instead (`usable` says which panes it can run on otherwise).
 */
export function alsoInDiff(
  action: Action,
  run: (view: EditorView) => unknown,
  usable: (view: EditorView) => boolean = docUsable,
): Action {
  const throughWorkingCopy = (view: EditorView) =>
    usable === docUsable && !docOf(view) && !!view.state.facet(workingCopyTarget);
  return {
    ...action,
    when: `(${action.when}) || diffEditorFocus || embeddedEditorFocus`,
    enabled: (c) => {
      if (!c.ctx.diffEditorFocus && !c.ctx.embeddedEditorFocus) return action.enabled?.(c) ?? true;
      const view = focusedDiffPane(false);
      return !!view && (usable(view) || throughWorkingCopy(view));
    },
    run: (c) => {
      // A caller that passed its own context (the diff's context menu with the
      // clicked position) is not asking for the focused pane's caret.
      if (c.arg !== undefined) return action.run(c);
      if (!c.ctx.diffEditorFocus && !c.ctx.embeddedEditorFocus) return action.run(c);
      const view = focusedDiffPane(false);
      if (!view) return;
      if (throughWorkingCopy(view)) void viaWorkingCopy(view, view.state.selection.main.head, run);
      else void run(view);
    },
  };
}

type Result<T> = { status: "ok"; data: T } | { status: "error"; error: IdeError };

/**
 * Runs an LSP command. Synchronous throws (no Tauri runtime in a plain browser)
 * become `unavailable` rejections so callers have a single error path.
 * `wanted` is checked once pending edits are synced: a request cancelled
 * meanwhile is not sent (the backend ignores cancelling an id it hasn't seen).
 */
export async function lspRequest<T>(run: () => Promise<Result<T>>, wanted?: () => boolean): Promise<T> {
  if (!isTauri() && !hasInvokeRoute())
    throw new IpcError({ kind: "unavailable", message: "No language server available" });
  try {
    // Edits typed just before (⌘B right after typing) must reach the server first.
    await whenAllSynced();
    if (wanted && !wanted()) throw new IpcError({ kind: "cancelled", message: "cancelled" });
    return await call(run());
  } catch (e) {
    if (e instanceof IpcError) throw e;
    throw new IpcError({ kind: "internal", message: e instanceof Error ? e.message : String(e) });
  }
}

/** Why a project-wide search may have missed usages of `word`, for a note beside its results. */
export function incompleteNote(reason: ReferencesIncomplete, word: string | null): string {
  switch (reason) {
    case "indexing":
      return tx("May be incomplete: the language server is still indexing");
    case "tooManyFiles":
      return word
        ? tx`May be incomplete: too many files mention '${word}' to search them all`
        : tx("May be incomplete: too many files mention the name to search them all");
    case "serverFailed":
      return tx("May be incomplete: the language server could not check this name");
    case "filesSkipped":
      return word
        ? tx`May be incomplete: some files that mention '${word}' are too large or unreadable`
        : tx("May be incomplete: some files that mention the name are too large or unreadable");
  }
}

export function isUnavailable(e: unknown): boolean {
  return e instanceof IpcError && e.kind === "unavailable";
}

export const NO_SERVER = "No language server available";

/**
 * Error policy: background requests fail silently; explicit actions show a
 * small hint at the caret ("No language server available" for missing servers,
 * "jdtls doesn't support X" when the running server lacks the feature).
 */
export function reportLspError(view: EditorView | null, e: unknown, explicit: boolean) {
  if (isCancelled(e)) return;
  if (!explicit || !view) {
    if (!isUnavailable(e)) console.debug("[lsp]", e);
    return;
  }
  showHint(view, isUnavailable(e) ? unavailableText(e, NO_SERVER) : e instanceof Error ? e.message : String(e));
}

/** Runs `fn` once `ms` after the last call; `cancel()` drops a pending run. */
export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  let t: ReturnType<typeof setTimeout> | undefined;
  const run = (...args: A) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  run.cancel = () => clearTimeout(t);
  return run;
}
