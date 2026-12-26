import type { FileStatus } from "@/bindings";
import { call, commands } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { onWorkflowSettingsChange, workflowSettings } from "@/platform/workflowSettings";
import { addFilesTitle, rootOf, stripSlash, vcsNameOf } from "./model";
import { runOp } from "./ops";
import { localChangesMayBeAside, onGitWorkChange, useVcs, type VcsState } from "./store";

const pathKey = (path: string) => stripSlash(ipcPath(path));
const remembered = (file: FileStatus) =>
  file.unstaged === "untracked" || file.unstaged === "ignored" || file.staged === "ignored";

/**
 * Stages new unversioned files reported by Git status when "Apply to files created
 * outside OpenIDEA" is enabled. Existing unversioned and ignored files are remembered
 * for the project session; IDE file operations and IDE-initiated Git work mark their
 * results too, so only files that appear later are added.
 */
export function createExternalAdditions() {
  const seen = new Set<string>();
  let initialized = false;
  let aside = false;
  let absorbAt: { status: readonly FileStatus[]; version: number } | null = null;
  let staging = false;
  let disposed = false;
  let session = 0;

  const absorb = (state: VcsState = useVcs.getState()) => {
    for (const file of state.status) if (remembered(file)) seen.add(pathKey(file.path));
  };

  const holdAbsorb = (state: VcsState = useVcs.getState()) => {
    absorb(state);
    absorbAt = { status: state.status, version: state.version };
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
      absorb(state);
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
      absorb(state);
      return;
    }
    if (
      !state.available ||
      !state.root ||
      !state.statusLoaded ||
      !state.rootsSettled ||
      state.error ||
      useProject.getState().opening
    ) {
      absorb(state);
      return;
    }
    const conf = workflowSettings().vcs.confirmation;
    if (!initialized) {
      initialized = true;
      absorb(state);
      return;
    }
    if (conf.onCreate !== "silently" || !conf.applyToExternalFiles) {
      absorb(state);
      return;
    }
    const files = state.status.filter((file) => {
      if (file.unstaged !== "untracked" || file.staged || file.path.endsWith("/")) return false;
      const path = pathKey(file.path);
      return !seen.has(path) && isGitFile(path, state);
    });
    if (!files.length) {
      absorb(state);
      return;
    }
    if (staging) return;

    const paths = files.map((file) => file.path);
    absorb(state);
    staging = true;
    const started = session;
    const title = addFilesTitle(paths.length, vcsNameOf(paths, state.roots, state.kinds));
    void runOp(title, () => call(commands.vcsStage(paths))).finally(() => {
      staging = false;
      if (!disposed && started === session) processStatus();
    });
  };

  const initial = useVcs.getState();
  if (initial.statusLoaded && initial.rootsSettled) initialized = true;
  absorb(initial);
  aside = localChangesMayBeAside();

  const stopVcs = useVcs.subscribe((state) => processStatus(state));
  const stopGit = onGitWorkChange((active) => {
    if (staging) return;
    if (active) {
      aside = true;
      absorb();
    } else {
      aside = false;
      holdAbsorb();
    }
  });
  const stopSettings = onWorkflowSettingsChange(
    (settings) => [settings.vcs.confirmation.onCreate, settings.vcs.confirmation.applyToExternalFiles] as const,
    () => absorb(),
  );
  const stopProject = useProject.subscribe((state, previous) => {
    if (state.project?.root === previous.project?.root && !(state.opening && !previous.opening)) return;
    session++;
    seen.clear();
    initialized = false;
    aside = false;
    absorbAt = null;
  });

  return {
    /** Marks paths created by an explicit IDE operation as belonging to that flow. */
    ignore(paths: readonly string[]) {
      for (const path of paths) seen.add(pathKey(path));
    },
    dispose() {
      disposed = true;
      session++;
      stopVcs();
      stopGit();
      stopSettings();
      stopProject();
    },
  };
}
