/**
 * "Rerun Automatically" for test tabs (IDEA's auto-test): a delay after the last save of a
 * project file, every tab with the toggle on runs again. Jest / Vitest use their own watch mode.
 */
import { onEditorEvent } from "@/editor/api";
import { call, commands } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { useDebugRunSessions } from "@/workbench/contributions";
import { sameRunInstance } from "@/workbench/flutterDevices";
import {
  baseConfigOf,
  isLive,
  isTabLaunching,
  liveDebugSessions,
  rerunConfig,
  startRun,
  useRun,
  type RunSession,
} from "./store";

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

const busy = (s: RunSession) => isLive(s) || isTabLaunching(s.id);

/** The tab, or another instance of a configuration that doesn't allow parallel runs, is in the way. */
function blocked(session: RunSession): boolean {
  if (busy(session)) return true;
  const config = rerunConfig(session);
  if (config.allowParallel) return false;
  return (
    useRun.getState().sessions.some((s) => sameRunInstance(s.config, config) && busy(s)) ||
    liveDebugSessions(config.id, config).length > 0
  );
}

/** Resolves once `done` holds, checked after every change of the runs and debug sessions. */
function until(done: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (!done()) return;
      offRuns();
      offDebug();
      resolve();
    };
    const offRuns = useRun.subscribe(check);
    const offDebug = useDebugRunSessions.subscribe(check);
  });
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

  /** Tabs with a rerun under way: one worker each, so builds and launches never overlap. */
  const working = new Set<string>();
  /** The last save that passed the syntax check. */
  let checked = 0;

  async function rerun(id: string) {
    if (working.has(id)) return;
    working.add(id);
    let tried = 0;
    // A later checked save gets its own turn; one still counting down will call again.
    while (checked === stamp && tried !== checked) {
      const session = stale(id);
      if (!session) break;
      // As in IDEA, a running test is not stopped: it runs again once it ends.
      if (blocked(session)) {
        // oxlint-disable-next-line no-await-in-loop -- the run must end before the tab is looked at again
        await until(() => {
          const now = stale(id);
          return !now || !blocked(now);
        });
        continue;
      }
      tried = checked;
      const root = useProject.getState().project?.root;
      const base = session.baseConfig && baseConfigOf(session);
      // No await between `blocked` and this call: another tab's worker sees this one launching.
      // oxlint-disable-next-line no-await-in-loop -- one launch at a time per tab
      await startRun(rerunConfig(session), id, base, {
        show: false,
        unattended: () => useProject.getState().project?.root === root && !!stale(id),
      });
    }
    working.delete(id);
  }

  async function fire() {
    const at = stamp;
    if (!useRun.getState().sessions.some((s) => s.autoRerun)) return saved.clear();
    // As in IDEA, nothing runs while a changed file doesn't parse; the save that fixes it runs.
    const broken = await Promise.all(
      [...saved.values()].map((doc) =>
        call(commands.syntaxErrors(doc, null)).then(
          (r) => r.errors.length > 0,
          () => false, // no parser for the language, or the file was closed
        ),
      ),
    );
    if (at !== stamp || broken.includes(true)) return;
    saved.clear();
    checked = at;
    for (const s of useRun.getState().sessions) void rerun(s.id);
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
