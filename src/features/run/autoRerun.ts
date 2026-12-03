/**
 * "Rerun Automatically" for test tabs (IDEA's auto-test): a delay after the last save of a
 * project file, every tab with the toggle on runs again. Jest / Vitest use their own watch mode.
 */
import { onEditorEvent } from "@/editor/api";
import { structure } from "@/editor/structure";
import { isSameOrInside } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { baseConfigOf, isLive, rerunConfig, startRun, useRun, waitForExit, type RunSession } from "./store";

/** IDEA's "Set AutoTest Delay": 1–10 seconds, 3 by default. */
export const AUTO_TEST_DELAYS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const DELAY_KEY = "openidea.run.autoTestDelay";

export function autoTestDelay(): number {
  try {
    const stored = Number(globalThis.localStorage?.getItem(DELAY_KEY));
    return AUTO_TEST_DELAYS.includes(stored) ? stored : 3;
  } catch {
    return 3;
  }
}

export function setAutoTestDelay(seconds: number) {
  try {
    globalThis.localStorage?.setItem(DELAY_KEY, String(seconds));
  } catch {
    /* storage unavailable */
  }
}

export function toggleAutoRerun(sessionId: string) {
  useRun.setState((s) => ({
    sessions: s.sessions.map((x) => (x.id === sessionId ? { ...x, autoRerun: !x.autoRerun } : x)),
  }));
}

export function watchSavesForAutoRerun(): () => void {
  /** Files saved since the last automatic rerun: path → document. */
  const saved = new Map<string, number>();
  let savedAt = 0;
  /** Bumped per save: a check or a wait that a later save overtook does nothing. */
  let stamp = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const inProject = (path: string) => {
    const project = useProject.getState().project;
    if (!project || path.includes("/.openidea/")) return false;
    return (project.workspace?.projects ?? [project.root]).some((root) => isSameOrInside(path, root));
  };

  /** The tab still wants a run that includes the last save (one started since has it already). */
  const stale = (id: string): RunSession | undefined =>
    useRun.getState().sessions.find((s) => s.id === id && s.autoRerun && s.startedAt < savedAt);

  async function rerun(id: string, at: number) {
    const live = stale(id);
    if (!live) return;
    // As in IDEA, a running test is not stopped: it runs again once it ends.
    if (isLive(live)) await waitForExit([id], null);
    const session = stale(id);
    if (at !== stamp || !session || isLive(session)) return;
    const base = session.baseConfig && baseConfigOf(session);
    await startRun(rerunConfig(session), id, base, { show: false, keepActiveTab: true });
  }

  async function fire() {
    const at = stamp;
    if (!useRun.getState().sessions.some((s) => s.autoRerun)) return saved.clear();
    // As in IDEA, nothing runs while a changed file doesn't parse; the save that fixes it runs.
    const broken = await Promise.all(
      [...saved.values()].map((doc) =>
        structure.syntaxErrors(doc).then(
          (r) => r.errors.length > 0,
          () => false, // no parser for the language, or the file was closed
        ),
      ),
    );
    if (at !== stamp || broken.includes(true)) return;
    saved.clear();
    for (const s of useRun.getState().sessions) void rerun(s.id, at);
  }

  const off = onEditorEvent((e) => {
    // Only the editor's own saves: files a test run writes can't start the next one.
    if (e.type !== "docSaved" || !inProject(e.path)) return;
    if (!useRun.getState().sessions.some((s) => s.autoRerun)) return;
    saved.set(e.path, e.doc);
    savedAt = Date.now();
    stamp++;
    clearTimeout(timer);
    timer = setTimeout(() => void fire(), autoTestDelay() * 1000);
  });
  // Another project's tabs and files have nothing to do with the pending saves.
  const offProject = useProject.subscribe((s, prev) => {
    if (s.project?.root === prev.project?.root) return;
    clearTimeout(timer);
    saved.clear();
    stamp++;
  });
  return () => {
    off();
    offProject();
    clearTimeout(timer);
    stamp++;
  };
}
