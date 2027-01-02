import { useEffect, useState } from "react";
import { create } from "zustand";
import { executeAction, registerActions } from "@/platform/actions";
import { call, callDesktop, commands, onIdeEvent, type TrustDecisions, type TrustStatus } from "@/platform/ipc";
import { dirname, useProject } from "@/platform/project";
import { initializeRemoteTrustMigration, isRemoteRoot, isRemoteWindow } from "@/platform/remote";
import { provideProjectTrustPrompt, type ProjectTrustScope } from "@/platform/projectTrust";
import { askOverSplash } from "@/platform/splash";
import { registerOverlay, registerSettingsPage, registerWorkbenchBanner } from "@/workbench/contributions";
import { Button, Checkbox, Dialog, T } from "@/ui";
import { activateFileTrust } from "./fileTrust";
import { PathLine } from "./PathLine";
import styles from "./trust.module.css";

const usePrompt = create<{
  path: string | null;
  scope: ProjectTrustScope;
  requireTrust: boolean;
  folder: boolean;
  isCurrent?: () => boolean;
  finish: ((open: boolean, error?: unknown) => void) | null;
}>(() => ({
  path: null,
  scope: "current",
  requireTrust: false,
  folder: false,
  finish: null,
}));

function TrustDialog() {
  const { path, folder, requireTrust } = usePrompt();
  return (
    <Dialog
      open={!!path}
      icon="warning"
      width={600}
      className={styles.trustDialog}
      blockWorkbenchShortcuts
      title="Trust and Open Project?"
      onClose={() => void executeAction("project.dontOpen")}
      buttons={[
        ...(requireTrust
          ? []
          : [
              {
                label: "Preview in Restricted Mode",
                autoFocus: true,
                onClick: () => void executeAction("project.previewRestricted"),
              },
            ]),
        { label: "Don't Open", role: "cancel", autoFocus: requireTrust },
        {
          label: folder ? "Trust Folder" : "Trust Project",
          role: "default",
          onClick: () => void executeAction("project.trust"),
        },
      ]}
      footerStart={
        <Checkbox
          checked={folder}
          onChange={(folder) => usePrompt.setState({ folder })}
          className={styles.folderOption}
          label={
            <span className={styles.folderLabel}>
              <span className={styles.folderPrefix}>
                <T>Trust projects in</T>
              </span>{" "}
              <PathLine path={path ? dirname(path) : ""} />
            </span>
          }
        />
      }
    >
      <div className={styles.promptContent}>
        <PathLine path={path ?? ""} />
        <p>
          <T>Loading, running or building a project may execute potentially malicious code from its build scripts.</T>
        </p>
        {!requireTrust && (
          <p className={styles.restrictedPreview}>
            <T>
              If you don't trust the source, preview the project in Restricted Mode, where project commands and tools
              can't run.
            </T>
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** The project that keeps the window restricted; null: the window's own folder, or there is none. */
async function untrustedAttachment() {
  const project = useProject.getState().project;
  if (!project?.workspace) return null;
  const attached = project.workspace.projects[0] === project.root;
  if (!attached) {
    // A workspace folder is trusted first; then only the projects restricted by the user are left.
    const own = await call(commands.projectTrustStatus(project.root)).catch(() => null);
    if (!own?.trusted) return null;
  }
  for (const path of project.workspace.projects) {
    // oxlint-disable-next-line no-await-in-loop -- returns the first untrusted project in workspace order; later paths are intentionally not queried after a hit.
    const status = await call(commands.projectTrustStatus(path)).catch(() => null);
    if (status && !status.trusted && (attached || status.decided)) return status;
  }
  return null;
}

function RestrictedBanner() {
  const project = useProject((s) => s.project);
  const restricted = project?.trusted === false;
  const [blocker, setBlocker] = useState<{
    project: typeof project;
    path: string | null;
  } | null>(null);
  const path = blocker?.project === project ? blocker.path : null;
  useEffect(() => {
    let active = true;
    if (restricted)
      void untrustedAttachment().then((status) => {
        if (active) setBlocker({ project, path: status?.root ?? null });
      });
    return () => {
      active = false;
    };
  }, [project, restricted]);
  return restricted ? (
    <div className={styles.banner} role="status">
      <span>
        <T>Restricted Mode: project commands and tools are disabled.</T>
      </span>
      {path && <PathLine path={path} />}
      <Button onClick={() => void executeAction("project.trust")}>
        <T>Trust Project</T>
      </Button>
    </div>
  ) : null;
}

function TrustSettings() {
  const [decisions, setDecisions] = useState<TrustDecisions | null>(null);
  const [error, setError] = useState("");
  const refresh = () =>
    call(commands.projectTrustList())
      .then(setDecisions)
      .catch((e: unknown) => setError(String(e)));
  useEffect(() => {
    void refresh();
  }, []);
  const revoke = async (action: string, path: string) => {
    try {
      await executeAction(action, path);
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  };
  const trust = async (path: string) => {
    try {
      await call(commands.projectTrustSet(path, true, false));
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  };
  const addLocation = async () => {
    try {
      const { open } = await import("@/platform/dialog");
      const picked = await open({
        directory: true,
        multiple: false,
        title: "Add Trusted Location",
      });
      const path = Array.isArray(picked) ? picked[0] : picked;
      if (!path) return;
      await call(commands.projectTrustAddLocation(path));
      await refresh();
    } catch (e) {
      setError(String(e));
    }
  };
  return (
    <div className={styles.content}>
      <p>
        <T>Trust decisions are saved in your user data and take effect immediately.</T>
      </p>
      {error && <p role="alert">{error}</p>}
      <h3>
        <T>Trusted projects</T>
      </h3>
      {decisions?.projects.map((path) => (
        <div className={styles.row} key={path}>
          <span className={styles.path}>{path}</span>
          <Button onClick={() => void revoke("project.revokeTrust", path)}>
            <T>Revoke Trust</T>
          </Button>
        </div>
      ))}
      {decisions?.restricted.length ? (
        <>
          <h3>
            <T>Restricted projects</T>
          </h3>
          <p className={styles.hint}>
            <T>These projects open in Restricted Mode, even inside a trusted location.</T>
          </p>
          {decisions.restricted.map((path) => (
            <div className={styles.row} key={path}>
              <span className={styles.path}>{path}</span>
              <Button onClick={() => void trust(path)}>
                <T>Trust</T>
              </Button>
            </div>
          ))}
        </>
      ) : null}
      <div className={styles.sectionHead}>
        <h3>
          <T>Trusted locations</T>
        </h3>
        <Button onClick={() => void addLocation()}>
          <T>Add folder…</T>
        </Button>
      </div>
      <p className={styles.hint}>
        <T>Every project inside a trusted location is trusted without asking, unless it is a restricted project.</T>
      </p>
      {decisions?.locations.map((path) => (
        <div className={styles.row} key={path}>
          <span className={styles.path}>{path}</span>
          <Button onClick={() => void revoke("project.removeTrustedLocation", path)}>
            <T>Remove</T>
          </Button>
        </div>
      ))}
      {decisions?.files?.length ? (
        <>
          <h3>
            <T>Trusted files</T>
          </h3>
          <p className={styles.hint}>
            <T>
              Files you trusted when opening them without a project. Files in a trusted project or location need no
              entry here.
            </T>
          </p>
          {decisions.files.map((path) => (
            <div className={styles.row} key={path}>
              <span className={styles.path}>{path}</span>
              <Button onClick={() => void revoke("lightEdit.revokeFileTrust", path)}>
                <T>Revoke Trust</T>
              </Button>
            </div>
          ))}
        </>
      ) : null}
    </div>
  );
}

async function decide(trusted: boolean) {
  const pending = usePrompt.getState();
  const path = pending.path ?? useProject.getState().project?.root;
  if (!path || (pending.requireTrust && !trusted)) return;
  const stillPending = () => usePrompt.getState().finish === pending.finish;
  const cancelIfStale = () => {
    if (pending.isCurrent?.() !== false) return false;
    if (stillPending()) pending.finish?.(false);
    return true;
  };
  if (cancelIfStale()) return;
  const folder = trusted && pending.folder;
  try {
    if (pending.scope === "local") {
      await callDesktop("project_trust_set", { path, trusted, folder });
    } else {
      await call(commands.projectTrustSet(path, trusted, folder));
      if (cancelIfStale()) return;
      if (isRemoteRoot(path)) await call(commands.remoteTrustSet(trusted, folder));
      const project = await commands.projectCurrent();
      if (cancelIfStale()) return;
      if (project) useProject.setState({ project, settings: project.settings });
    }
  } catch (error) {
    if (!pending.finish || !stillPending()) throw error;
    pending.finish(false, error);
    return;
  }
  if (stillPending()) pending.finish?.(true);
}

function promptForTrust(
  status: TrustStatus,
  scope: ProjectTrustScope,
  requireTrust = false,
  isCurrent?: () => boolean,
): Promise<boolean> {
  usePrompt.getState().finish?.(false);
  const answer = new Promise<boolean>((resolve, reject) =>
    usePrompt.setState({
      path: status.root,
      scope,
      requireTrust,
      folder: false,
      isCurrent,
      finish: (open, error) => {
        usePrompt.setState({
          path: null,
          scope: "current",
          requireTrust: false,
          finish: null,
          folder: false,
          isCurrent: undefined,
        });
        if (error) reject(error);
        else resolve(open);
      },
    }),
  );
  askOverSplash(answer);
  return answer;
}

async function trustProject() {
  if (!usePrompt.getState().path) {
    const status = await untrustedAttachment();
    if (status) {
      await promptForTrust(status, "current");
      return;
    }
  }
  await decide(true);
}

export function activate(): () => void {
  initializeRemoteTrustMigration();
  const disposers = [
    provideProjectTrustPrompt(async (path, scope, requireTrust, isCurrent) => {
      const status = await (scope === "local"
        ? callDesktop<TrustStatus>("project_trust_status", { path })
        : call(commands.projectTrustStatus(path)));
      if (isCurrent?.() === false) return false;
      if (scope === "current" && isRemoteRoot(path)) {
        // The server's answer covers what runs there; commands run here need this machine's own.
        const desktop = await call(commands.remoteTrustStatus());
        if (isCurrent?.() === false) return false;
        if (requireTrust) return (status.trusted && desktop.trusted) || promptForTrust(status, scope, true, isCurrent);
        if (status.decided && desktop.decided && status.trusted === desktop.trusted) return true;
        return promptForTrust(status, scope, false, isCurrent);
      }
      if (requireTrust) return status.trusted || promptForTrust(status, scope, true, isCurrent);
      if (status.decided) return true;
      return promptForTrust(status, scope, false, isCurrent);
    }),
    registerOverlay({ id: "project.trustDialog", component: TrustDialog }),
    registerWorkbenchBanner({
      id: "project.restrictedMode",
      component: RestrictedBanner,
    }),
    registerSettingsPage({
      id: "projectTrust",
      title: "Project Trust",
      group: "Appearance & Behavior",
      order: 1.7,
      component: TrustSettings,
    }),
    registerActions([
      {
        id: "project.trust",
        title: "Trust Project",
        category: "Project",
        // A remote open asks while it is already opening.
        whileProjectOpens: true,
        run: trustProject,
      },
      {
        id: "project.previewRestricted",
        title: "Preview in Restricted Mode",
        category: "Project",
        whileProjectOpens: true,
        hidden: true,
        run: () => decide(false),
      },
      {
        id: "project.dontOpen",
        title: "Don't Open",
        category: "Project",
        whileProjectOpens: true,
        hidden: true,
        run: () => usePrompt.getState().finish?.(false),
      },
      {
        id: "project.revokeTrust",
        title: "Revoke Trust",
        category: "Project",
        run: async ({ arg }) => {
          const path = typeof arg === "string" ? arg : useProject.getState().project?.root;
          if (!path) return;
          await call(commands.projectTrustSet(path, false, false));
          if (isRemoteRoot(path)) await call(commands.remoteTrustSet(false, false));
        },
      },
      {
        id: "project.removeTrustedLocation",
        title: "Remove Trusted Location",
        category: "Project",
        hidden: true,
        run: async ({ arg }) => {
          if (typeof arg !== "string") return;
          await call(commands.projectTrustRemoveLocation(arg));
          // A remote window's folder is trusted on this machine too.
          if (isRemoteWindow()) await call(commands.remoteTrustRemoveLocation(arg));
        },
      },
    ]),
    activateFileTrust(),
    onIdeEvent("projectTrustChanged", (e) => {
      const project = useProject.getState().project;
      if (project?.root === e.root) useProject.setState({ project: { ...project, trusted: e.trusted } });
      // The banner names the project that keeps the workspace restricted.
      else if (project?.workspace?.projects.includes(e.root)) useProject.setState({ project: { ...project } });
    }),
  ];
  return () => {
    usePrompt.getState().finish?.(false);
    disposers.reverse().forEach((dispose) => dispose());
  };
}
