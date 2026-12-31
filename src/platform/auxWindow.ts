/**
 * Auxiliary windows: Settings, comparison, deployment and dialog windows (New Project, Get from VCS,
 * Remote Development, Run/Debug Configurations) that belong
 * to a project window (their parent) and share its project. Labels name the
 * kind and the parent (`settings-main`, `comparison-project-2-3`), mirroring
 * `windows::auxiliary` in src-tauri/src/windows.rs.
 */
import { getAllWindows, getCurrentWindow } from "@tauri-apps/api/window";
import { emitTo, TauriEvent } from "@tauri-apps/api/event";
import { isTauri } from "./ipc";

export type AuxKind =
  | "settings"
  | "comparison"
  | "diff"
  | "editor"
  | "toolwindow"
  | "deployment"
  | "new-project"
  | "clone"
  | "connect"
  | "run-configs";

/** Kinds with several windows per parent (`<kind>-<parent>-<n>`); the others have one (`<kind>-<parent>`). */
const MULTIPLE: ReadonlySet<AuxKind> = new Set(["comparison", "diff", "editor", "toolwindow"]);
const KINDS: readonly AuxKind[] = [
  "settings",
  "comparison",
  "diff",
  "editor",
  "toolwindow",
  "deployment",
  "new-project",
  "clone",
  "connect",
  "run-configs",
];
/** Kinds that show none of the parent's documents (`AuxKind::shares_documents` in windows.rs). */
const WITHOUT_DOCUMENTS: ReadonlySet<AuxKind> = new Set([
  "settings",
  "new-project",
  "clone",
  "connect",
  "toolwindow",
  "run-configs",
]);

/** Non-document dialog kinds that still settle unsaved changes before their parent closes. */
const PROMPTS_BEFORE_PARENT_CLOSE: ReadonlySet<AuxKind> = new Set(["run-configs"]);
export const AUX_CLOSED = "openidea://auxiliary/closed";

/** Lightweight editor window reports that it opened (or failed to open) the moved file or tab. */
export const EDITOR_READY = "openidea://editor/ready";

export interface EditorReadyResult {
  label: string;
  /** The launch's file, or the key of its tab. */
  path: string;
  ok: boolean;
  error?: string;
  /** The document the window opened the file in. */
  doc?: number;
  /** The launch's `request`. */
  request?: string;
}

export interface AuxCloseResult {
  label: string;
  closed: boolean;
  documents: number[];
}

/** This window's label ("" outside the desktop app). */
export function windowLabel(): string {
  if (!isTauri()) return "";
  try {
    return getCurrentWindow().label;
  } catch {
    return "";
  }
}

/** The kind and parent of an auxiliary window, or null for a project window. */
export function auxiliaryWindow(label = windowLabel()): { kind: AuxKind; parent: string } | null {
  for (const kind of KINDS) {
    if (!label.startsWith(`${kind}-`)) continue;
    const rest = label.slice(kind.length + 1);
    const parent = MULTIPLE.has(kind) ? /^(.+)-\d+$/.exec(rest)?.[1] : rest;
    if (parent) return { kind, parent };
  }
  return null;
}

/**
 * Closes this project window's auxiliary windows that must settle unsaved changes before
 * the parent closes (document windows plus Run/Debug Configurations), one at a time.
 * False when one stays open (the user cancelled).
 */
export async function closeDocumentWindows(): Promise<boolean> {
  if (!isTauri()) return true;
  const parent = getCurrentWindow();
  const children = (await getAllWindows()).filter((window) => {
    const aux = auxiliaryWindow(window.label);
    return (
      aux !== null &&
      (!WITHOUT_DOCUMENTS.has(aux.kind) || PROMPTS_BEFORE_PARENT_CLOSE.has(aux.kind)) &&
      aux.parent === parent.label
    );
  });
  for (const child of children) {
    let finish!: (closed: boolean) => void;
    const result = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    // oxlint-disable-next-line no-await-in-loop -- subscribe to this child's close result before touching its window
    const offResult = await parent.listen<AuxCloseResult>(AUX_CLOSED, ({ payload }) => {
      if (payload.label === child.label && !payload.closed) finish(false);
    });
    // oxlint-disable-next-line no-await-in-loop -- register the destroyed listener before showing the window
    const offDestroyed = await child.once(TauriEvent.WINDOW_DESTROYED, () => finish(true));
    try {
      // oxlint-disable-next-line no-await-in-loop -- window lifecycle: unminimize, then show, then focus, then close
      await child.unminimize();
      // oxlint-disable-next-line no-await-in-loop -- window lifecycle: unminimize, then show, then focus, then close
      await child.show();
      // oxlint-disable-next-line no-await-in-loop -- window lifecycle: unminimize, then show, then focus, then close
      await child.setFocus();
      // oxlint-disable-next-line no-await-in-loop -- window lifecycle: unminimize, then show, then focus, then close
      await child.close();
      // oxlint-disable-next-line no-await-in-loop -- one window at a time; a cancelled close stops the whole loop
      if (!(await result)) return false;
    } finally {
      offResult();
      offDestroyed();
    }
  }
  return true;
}

/**
 * Guards an auxiliary window's close request: prevents re-entrant closes, runs `onClose` to
 * settle unsaved documents, prevents closing when cancelled or failed, and reports `AUX_CLOSED`
 * back to `parent`. Returns a synchronous disposer.
 */
export function installAuxCloseGuard(options: {
  parent: string;
  onClose: () => Promise<{ closed: boolean; documents: number[] }>;
  onError: (error: unknown) => void;
  warnLabel?: string;
}): () => void {
  const native = getCurrentWindow();
  let disposed = false;
  let closing = false;
  let stopClose: (() => void) | undefined;
  void native
    .onCloseRequested(async (event) => {
      if (closing) {
        event.preventDefault();
        return;
      }
      closing = true;
      let closed = false;
      let documents: number[] = [];
      try {
        const outcome = await options.onClose();
        closed = outcome.closed;
        documents = outcome.closed ? outcome.documents : [];
      } catch (error) {
        options.onError(error);
      } finally {
        if (!closed) event.preventDefault();
        const result: AuxCloseResult = { label: native.label, closed, documents };
        await emitTo(options.parent, AUX_CLOSED, result).catch((error) =>
          console.warn(`cannot report ${options.warnLabel ?? "auxiliary window"} close`, error),
        );
        closing = false;
      }
    })
    .then((off) => {
      if (disposed) off();
      else stopClose = off;
    });
  return () => {
    disposed = true;
    stopClose?.();
  };
}
