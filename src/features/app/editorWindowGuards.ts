/** What a window's open documents decide about it: closing LightEdit, keeping a tab awake. */
import { useContextKeys } from "@/platform/context";
import { commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { maybeEditorService, useEditorDocuments } from "@/workbench/contributions";
import { editorSwitching, onEditorEvent } from "@/editor/api";
import { hasUnsavedChanges } from "./closeGuard";

async function closeThisWindow(): Promise<void> {
  if (!isTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow().close();
}

/**
 * LightEdit: closing its last editor tab closes the window, through the close guard.
 * On macOS the last window returns to Welcome unless "Close the window instead of showing the
 * Welcome screen" is on.
 */
export function installLightEditAutoClose(closeWindow: () => Promise<void> = closeThisWindow): () => void {
  const editor = maybeEditorService();
  const off = editor?.onActiveInputChange?.((input) => {
    // A mode switch clears and re-fills the tabs in place: while it runs, the
    // momentarily empty editor must not read as "the user closed everything".
    if (input || !useProject.getState().lightEdit || editor?.openTabs?.().length || editorSwitching()) return;
    void closeWindow().catch((e) => console.warn("could not close the window", e));
  });
  return () => off?.();
}

const hasOpenDialog = () => document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;

/**
 * Tells the backend whether this window holds state a hibernated tab could not bring back: an
 * unfinished database session, a pull request draft, unsaved documents (custom ones included), an
 * unsaved Automation prompt, unsent Agent images, or an open dialog. Idle hibernation then leaves
 * its tab awake.
 * `window.hibernateTab` is refused by the backend instead.
 */
export function installHibernationGuard(): () => void {
  if (!isTauri()) return () => {};
  let reported: boolean | undefined;
  const sync = () => {
    const { databaseSessionState, pullRequestDraft } = useContextKeys.getState();
    const blocked = Boolean(databaseSessionState || pullRequestDraft || hasOpenDialog() || hasUnsavedChanges());
    if (blocked === reported) return;
    reported = blocked;
    void commands.windowGroupSetHibernationBlocked(blocked).catch(() => {});
  };
  const watched = [
    "databaseSessionState",
    "pullRequestDraft",
    "unsavedMergeResult",
    "unsavedAutomationPrompt",
    "unsentAgentImages",
    "unsentAgentComments",
    "unsavedReviewDrafts",
    "unsavedGitHubReviewComment",
    "popupOpen",
  ] as const;
  const offKeys = useContextKeys.subscribe((state, previous) => {
    if (watched.some((key) => state[key] !== previous[key])) sync();
  });
  const offDocuments = useEditorDocuments.subscribe(sync);
  const offEditorEvents = onEditorEvent((event) => {
    if (
      event.type === "docChanged" ||
      event.type === "docSaved" ||
      event.type === "docOpened" ||
      event.type === "docClosed"
    )
      sync();
  });
  const offIdeEvents = onIdeEvent("docDirty", sync);
  document.addEventListener("visibilitychange", sync);
  sync();
  return () => {
    offKeys();
    offDocuments();
    offEditorEvents();
    offIdeEvents();
    document.removeEventListener("visibilitychange", sync);
  };
}
