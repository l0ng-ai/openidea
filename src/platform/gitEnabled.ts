/**
 * Settings › Version Control › Git › Enable Git integration. Off, the backend finds no
 * repositories and refuses the commands that start git on their own (clone, init, GitHub);
 * the frontend leaves out every Git action, tool window and menu.
 */
import { setContext } from "./context";
import { onWorkflowSettingsChange, useWorkflowSettings, workflowSettings } from "./workflowSettings";

export function gitEnabled(): boolean {
  return workflowSettings().vcs.git.enabled;
}

export function useGitEnabled(): boolean {
  return useWorkflowSettings((w) => w.vcs.git.enabled);
}

export function svnEnabled(): boolean {
  return workflowSettings().vcs.svn.enabled;
}

export function vcsEnabled(): boolean {
  const vcs = workflowSettings().vcs;
  return vcs.git.enabled || vcs.svn.enabled;
}

export function useVcsEnabled(): boolean {
  return useWorkflowSettings((w) => w.vcs.git.enabled || w.vcs.svn.enabled);
}

/**
 * Keeps `gitDisabled`, `svnDisabled`, and `vcsDisabled` context keys (for `when` clauses)
 * in step with Settings › Version Control.
 */
export function installGitEnabledContext(): () => void {
  const sync = () => {
    const git = gitEnabled();
    const svn = svnEnabled();
    setContext("gitDisabled", !git);
    setContext("svnDisabled", !svn);
    setContext("vcsDisabled", !git && !svn);
  };
  sync();
  const offGit = onWorkflowSettingsChange((w) => w.vcs.git.enabled, sync);
  const offSvn = onWorkflowSettingsChange((w) => w.vcs.svn.enabled, sync);
  return () => {
    offGit();
    offSvn();
    setContext("gitDisabled", false);
    setContext("svnDisabled", false);
    setContext("vcsDisabled", false);
  };
}

function whileSettingEnabled(
  read: () => boolean,
  subscribe: (cb: () => void) => () => void,
  register: () => () => void,
): () => void {
  let dispose: (() => void) | null = null;
  const sync = () => {
    const on = read();
    if (on && !dispose) dispose = register();
    else if (!on && dispose) {
      dispose();
      dispose = null;
    }
  };
  sync();
  const off = subscribe(sync);
  return () => {
    off();
    dispose?.();
    dispose = null;
  };
}

/** Runs `register` while Git integration is on and disposes what it registered while it is off. */
export function whileGitEnabled(register: () => () => void): () => void {
  return whileSettingEnabled(gitEnabled, (cb) => onWorkflowSettingsChange((w) => w.vcs.git.enabled, cb), register);
}

/** Runs `register` while either Git or Subversion integration is on. */
export function whileVcsEnabled(register: () => () => void): () => void {
  return whileSettingEnabled(
    vcsEnabled,
    (cb) => {
      const a = onWorkflowSettingsChange((w) => w.vcs.git.enabled, cb);
      const b = onWorkflowSettingsChange((w) => w.vcs.svn.enabled, cb);
      return () => {
        a();
        b();
      };
    },
    register,
  );
}
