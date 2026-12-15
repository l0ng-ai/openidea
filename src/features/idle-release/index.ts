/**
 * With `general.releaseIdleWindows` on, a project window out of sight and unfocused for
 * `general.releaseIdleWindowMinutes` drops its page to free the WebView's memory, unless something
 * in it could not come back. The backend keeps the project open and loads the page again when the
 * window is shown, focused or closed
 * (`src-tauri/src/idle_release.rs`).
 */
import { getCurrentWindow } from "@tauri-apps/api/window";
import { inputDirty } from "@/editor/core/model/customDocuments";
import { getContext } from "@/platform/context";
import { call, commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { startupLaunchHandled, useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { maybeEditorService, runningAgentTasks, runningProcesses, useContributions } from "@/workbench/contributions";

/** A window that cannot release now tries again this much later. */
const RETRY_MS = 5 * 60_000;

/** Context keys features set while they hold state only the page has (a draft, an open transaction). */
const PAGE_STATE_KEYS = ["agentPageState", "databaseSessionState", "pullRequestDraft"];

/** A Run or Debug session ran in this page: its console and results live only here. */
let ranSomething = false;

/** Minutes a window may stay unfocused before it unloads; 0 when the setting is off. */
export function idleReleaseMinutes(
  settings: { general?: { releaseIdleWindows?: boolean; releaseIdleWindowMinutes?: number } } | null,
): number {
  const general = settings?.general;
  if (general?.releaseIdleWindows !== true) return 0;
  const minutes = general.releaseIdleWindowMinutes;
  // A hand-edited settings file is not clamped like the Settings page; past 2^31 ms a timer fires at once.
  return typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 1 ? Math.min(minutes, 1440) : 30;
}

/** What the page alone holds that a reload would lose: unsaved edits, drafts, an open dialog, output. */
function holdsPageState(): boolean {
  const { project, lightEdit } = useProject.getState();
  if (!project || lightEdit || isRemoteWindow() || ranSomething) return true;
  const context = getContext();
  if (document.querySelector('[aria-modal="true"]') || PAGE_STATE_KEYS.some((key) => context[key])) return true;
  const editor = maybeEditorService();
  if (!editor || editor.dirtyDocumentIds?.().length || editor.untitledDirtyDocumentIds?.().length) return true;
  // Only file tabs and kinds saved with the editor session come back; a custom document may hold edits.
  const kinds = useContributions.getState().editorKinds;
  return (editor.openTabs?.() ?? []).some(
    ({ input }) => (input.kind !== "file" && !kinds.get(input.kind)?.restorable) || inputDirty(input, kinds),
  );
}

/** Whether loading this window again loses nothing: what it shows is saved, nothing unsaved or running. */
export async function canRelease(): Promise<boolean> {
  // Only a window the user cannot see (hidden, minimized, covered) unloads; the backend checks it too.
  if (document.visibilityState !== "hidden" || holdsPageState()) return false;
  const [processes, agents, terminals] = await Promise.all([
    runningProcesses().catch(() => null),
    runningAgentTasks().catch(() => null),
    // A loaded page starts its local shells anew: any session (idle, SSH, a CLI tab) would be lost.
    commands.termList().catch(() => null),
  ]);
  if (!processes || !agents || !terminals || processes.length || agents.length || terminals.length) return false;
  // Edits made while the queries ran.
  return !holdsPageState();
}

export function activate(): (() => void) | void {
  if (!isTauri()) return;
  const win = getCurrentWindow();
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped by focus, settings and disposal: a pending attempt from before gives up. */
  let generation = 0;
  let focused = document.hasFocus();
  const minutes = () => idleReleaseMinutes(useProject.getState().settings);
  const schedule = (ms?: number) => {
    clearTimeout(timer);
    const gen = ++generation;
    if (focused || !minutes() || document.visibilityState !== "hidden") return;
    timer = setTimeout(() => void attempt(gen), ms ?? minutes() * 60_000);
  };
  const attempt = async (gen: number) => {
    const current = () => gen === generation && !focused && !document.hasFocus() && minutes() > 0;
    if (!current()) return;
    if (
      (await canRelease()) &&
      current() &&
      (await call(commands.windowReleaseWebview(maybeEditorService()?.documentIds?.() ?? [])).catch(() => false))
    )
      return;
    if (gen === generation) schedule(RETRY_MS);
  };
  const onVisibility = () => schedule();
  const offs = [
    onIdeEvent("runExited", () => (ranSomething = true)),
    onIdeEvent("debug", () => (ranSomething = true)),
    useProject.subscribe((s, prev) => {
      if (idleReleaseMinutes(s.settings) !== idleReleaseMinutes(prev.settings)) schedule();
    }),
  ];
  // The countdown runs while the window is out of sight.
  document.addEventListener("visibilitychange", onVisibility);
  const offFocus = win.onFocusChanged(({ payload }) => {
    focused = payload;
    schedule();
  });
  schedule();
  // Once the page is usable (its project back or not): the backend forgets the release, and a close
  // that loaded the page runs now through the page's own close flow.
  void startupLaunchHandled()
    .then(() => commands.windowReleaseClosePending())
    .then((close) => (close ? win.close() : undefined))
    .catch(() => {});
  return () => {
    generation++;
    clearTimeout(timer);
    for (const off of offs) off();
    document.removeEventListener("visibilitychange", onVisibility);
    void offFocus.then((off) => off());
  };
}
