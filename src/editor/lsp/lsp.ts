/** Shared plumbing: per-editor document facet, IPC wrapper and error policy. */
import { Facet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { focusedDiffPane, whenAllSynced, type EditorDocContext } from "@/editor/api";
import type { Action } from "@/platform/actions";
import { IpcError, call, isCancelled, isTauri, unavailableText } from "@/platform/ipc";
import { hasInvokeRoute } from "@/platform/tauriCore";
import { tx } from "@/platform/i18n";
import type { IdeError, ReferencesIncomplete } from "@/bindings";
import { showHint } from "./hint";

/** The backend document an editor shows (provided by this module's contribution). */
export const lspDoc = Facet.define<EditorDocContext, EditorDocContext | null>({
  combine: (values) => values[0] ?? null,
});

export function docOf(view: EditorView): EditorDocContext | null {
  return view.state.facet(lspDoc);
}

/**
 * `action` also in a diff or a file preview (Find in Files, TODO): on its focused pane, never on
 * the text tab behind it. A revision pane has no document to navigate from, so the action stays
 * disabled there (`usable` says which panes it can run on otherwise).
 */
export function alsoInDiff(
  action: Action,
  run: (view: EditorView) => unknown,
  usable: (view: EditorView) => boolean = (view) => !!docOf(view),
): Action {
  return {
    ...action,
    when: `(${action.when}) || diffEditorFocus || embeddedEditorFocus`,
    enabled: (c) => {
      if (!c.ctx.diffEditorFocus && !c.ctx.embeddedEditorFocus) return action.enabled?.(c) ?? true;
      const view = focusedDiffPane(false);
      return !!view && usable(view);
    },
    run: (c) => {
      if (!c.ctx.diffEditorFocus && !c.ctx.embeddedEditorFocus) return action.run(c);
      const view = focusedDiffPane(false);
      if (view) void run(view);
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
