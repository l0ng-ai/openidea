import type { FileStatus } from "@/bindings";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { onWorkflowSettingsChange, workflowSettings } from "@/platform/workflowSettings";
import { addFilesTitle, rootOf, stripSlash, vcsNameOf } from "./model";
import { runOp, stageInOrder } from "./ops";
import { localChangesMayBeAside, onGitWorkChange, refreshNow, useVcs, type VcsState } from "./store";

const pathKey = (path: string) => stripSlash(ipcPath(path));
const active = () => {
  const conf = workflowSettings().vcs.confirmation;
  return conf.onCreate === "silently" && conf.applyToExternalFiles;
};
const settled = (state: VcsState) =>
  state.available &&
  !!state.root &&
  state.statusLoaded &&
  state.rootsSettled &&
  !state.loading &&
  !state.error &&
  !useProject.getState().opening;

/**
 * Stages new unversioned files reported by Git status when "Apply to files created
 * outside OpenIDEA" is enabled. A settled baseline protects files that already existed;
 * watcher-created paths are admitted only after the baseline, while successful and failed
 * automatic additions stay handled for the project session.
 */
export function createExternalAdditions() {
  const baseline = new Set<string>();
  const autoStaged = new Set<string>();
  const blocked = new Set<string>();
  /** Files and folders the watcher reported; a folder moved in stands for everything in it. */
  const created = new Set<string>();
  /** An ignore rule changed: untracked files the next status shows may be old ones. */
  let revealed = false;
  let initialized = false;
  let refreshingBaseline = false;
  let baselineRun = 0;
  let aside = false;
  let absorbAt: { status: readonly FileStatus[]; version: number } | null = null;
  let staging = false;
  let stagingRun = 0;
  let disposed = false;
  let session = 0;

  const addBaseline = (state: VcsState = useVcs.getState()) => {
    for (const file of state.status) baseline.add(pathKey(file.path));
  };

  const replaceBaseline = (state: VcsState) => {
    baseline.clear();
    addBaseline(state);
    for (const path of baseline) created.delete(path);
  };

  const pruneBaseline = (state: VcsState) => {
    const present = new Set(state.status.map((file) => pathKey(file.path)));
    for (const path of baseline) if (!present.has(path)) baseline.delete(path);
  };

  const holdAbsorb = (state: VcsState = useVcs.getState()) => {
    addBaseline(state);
    absorbAt = { status: state.status, version: state.version };
  };

  const wasCreated = (path: string) => {
    for (let at = path; at; at = at.slice(0, Math.max(0, at.lastIndexOf("/")))) if (created.has(at)) return true;
    return false;
  };

  const isGitFile = (path: string, state: VcsState) => {
    const root = rootOf(path, state.roots);
    return !!root && (state.kinds[root] ?? "git") === "git";
  };

  const processStatus = (state: VcsState = useVcs.getState()) => {
    if (disposed) return;
    const workAside = !staging && localChangesMayBeAside();
    if (workAside) {
      aside = true;
      addBaseline(state);
      return;
    }
    if (aside) {
      aside = false;
      holdAbsorb(state);
    }
    if (state.loading) return;
    if (absorbAt) {
      if (state.status === absorbAt.status && state.version === absorbAt.version) return;
      absorbAt = null;
      addBaseline(state);
      return;
    }
    if (!active()) {
      initialized = false;
      refreshingBaseline = false;
      created.clear();
      return;
    }
    if (!settled(state)) {
      addBaseline(state);
      return;
    }
    if (!initialized) {
      if (refreshingBaseline) return;
      replaceBaseline(state);
      initialized = true;
      return;
    }
    pruneBaseline(state);
    const files = state.status.filter((file) => {
      if (file.unstaged !== "untracked" || file.staged || file.path.endsWith("/")) return false;
      const path = pathKey(file.path);
      return (
        wasCreated(path) && !baseline.has(path) && !autoStaged.has(path) && !blocked.has(path) && isGitFile(path, state)
      );
    });
    if (!files.length) {
      // A status read can see a file before the watcher reports it: only an ignore rule makes the rest old.
      if (revealed) addBaseline(state);
      revealed = false;
      return;
    }
    if (staging) return;

    const paths = files.map((file) => file.path);
    const keys = files.map((file) => pathKey(file.path));
    staging = true;
    const started = session;
    const run = ++stagingRun;
    const title = addFilesTitle(paths.length, vcsNameOf(paths, state.roots, state.kinds));
    void runOp(title, async () => {
      await stageInOrder(() => call(commands.vcsStage(paths)));
      return true;
    }).then((ok) => {
      if (disposed) return;
      if (started === session) {
        for (const key of keys) {
          created.delete(key);
          if (ok) autoStaged.add(key);
          else blocked.add(key);
        }
      }
      if (stagingRun === run) staging = false;
      processStatus();
    });
  };

  const startBaseline = () => {
    baseline.clear();
    created.clear();
    revealed = false;
    initialized = false;
    refreshingBaseline = true;
    const run = ++baselineRun;
    const started = session;
    void refreshNow()
      .then(() => {
        if (disposed || run !== baselineRun || started !== session || !active()) return;
        refreshingBaseline = false;
        const state = useVcs.getState();
        if (!settled(state)) return;
        replaceBaseline(state);
        initialized = true;
        processStatus(state);
      })
      .catch(() => {
        if (disposed || run !== baselineRun || started !== session) return;
        refreshingBaseline = false;
      });
  };

  const initial = useVcs.getState();
  if (active()) {
    if (settled(initial)) {
      replaceBaseline(initial);
      initialized = true;
    }
  }
  aside = localChangesMayBeAside();

  const stopVcs = useVcs.subscribe((state) => processStatus(state));
  const stopEvents = onIdeEvent("fsChanged", (event) => {
    if (disposed || !active()) return;
    if (event.ignoreRules?.length) {
      // Ignore-rule changes can reveal unrelated old files; they are not creations.
      created.clear();
      revealed = true;
      return;
    }
    for (const path of event.created) {
      const key = pathKey(path);
      if (!baseline.has(key) && !autoStaged.has(key) && !blocked.has(key)) created.add(key);
    }
  });
  const stopGit = onGitWorkChange((active) => {
    if (staging) return;
    if (active) {
      aside = true;
      addBaseline();
    } else {
      aside = false;
      holdAbsorb();
    }
  });
  const stopSettings = onWorkflowSettingsChange(
    (settings) => [settings.vcs.confirmation.onCreate, settings.vcs.confirmation.applyToExternalFiles] as const,
    ([onCreate, apply]) => {
      if (disposed) return;
      if (onCreate !== "silently" || !apply) {
        baseline.clear();
        created.clear();
        initialized = false;
        refreshingBaseline = false;
        baselineRun++;
        return;
      }
      startBaseline();
    },
  );
  const stopProject = useProject.subscribe((state, previous) => {
    if (state.project?.root === previous.project?.root && !(state.opening && !previous.opening)) return;
    session++;
    baselineRun++;
    stagingRun++;
    baseline.clear();
    autoStaged.clear();
    blocked.clear();
    created.clear();
    revealed = false;
    initialized = false;
    refreshingBaseline = false;
    aside = false;
    absorbAt = null;
    staging = false;
  });

  return {
    /** Marks paths created by an explicit IDE operation as belonging to that flow. */
    ignore(paths: readonly string[]) {
      for (const path of paths) {
        const key = pathKey(path);
        created.delete(key);
        blocked.add(key);
      }
    },
    dispose() {
      disposed = true;
      session++;
      baselineRun++;
      stagingRun++;
      stopVcs();
      stopEvents();
      stopGit();
      stopSettings();
      stopProject();
    },
  };
}
