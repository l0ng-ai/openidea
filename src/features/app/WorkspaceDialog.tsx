import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import {
  call,
  commands,
  isCancelled,
  nextRequestId,
  type ProjectDiscovery,
  type RequestId,
  type WorkspaceCreated,
} from "@/platform/ipc";
import { choosePath, choosePaths } from "@/platform/choosePath";
import { useRemote } from "@/platform/remote";
import { ask } from "@/workbench/messages";
import { openRemoteProject } from "@/workbench/projectWindow";
import { confirmProjectTrust } from "@/platform/projectTrust";
import { basename, dirname, useProject } from "@/platform/project";
import { tx } from "@/platform/i18n";
import { Button, Checkbox, Dialog, Icon, IconButton, Input, T } from "@/ui";
import { openProjectWithPolicy } from "./windows";
import styles from "./WorkspaceDialog.module.css";

/** Projects of an existing workspace named in the question about it. */
const MAX_NAMED_PROJECTS = 5;

const useWorkspaceDialog = create<{ mode: "create" | "manage" | null }>(() => ({ mode: null }));
export const showWorkspaceDialog = (mode: "create" | "manage") => useWorkspaceDialog.setState({ mode });

export function WorkspaceDialogHost() {
  const mode = useWorkspaceDialog((s) => s.mode);
  return mode ? <WorkspaceDialog mode={mode} onClose={() => useWorkspaceDialog.setState({ mode: null })} /> : null;
}

/** Names the workspace that is already at the chosen location and asks what to do with it. */
async function askExisting({ root, workspace, open }: Exclude<WorkspaceCreated, string>) {
  const shown = workspace.projects.slice(0, MAX_NAMED_PROJECTS).map(basename).join(", ");
  const count = workspace.projects.length - MAX_NAMED_PROJECTS;
  const names = count > 0 ? tx`${shown} and ${count} more` : shown;
  const found = names
    ? tx`${root} already contains the workspace "${workspace.name}" with these projects: ${names}.`
    : tx`${root} already contains the workspace "${workspace.name}". It has no projects.`;
  const replacing = open
    ? tx("It is open in a window. To change its projects, use Manage Workspace there.")
    : tx("Replacing it changes its name and project list. Project folders stay in place.");
  const { button } = await ask({
    title: "Workspace Already Exists",
    body: `${found}\n\n${replacing}`,
    icon: "warning",
    buttons: [
      ...(open ? [] : [{ id: "replace", label: "Replace" }]),
      { id: "open", label: "Open Existing", primary: true },
    ],
  });
  return button;
}

function WorkspaceDialog({ mode, onClose }: { mode: "create" | "manage"; onClose: () => void }) {
  const project = useProject.getState().project;
  const workspace = mode === "manage" ? project?.workspace : null;
  const [name, setName] = useState(workspace?.name ?? "Workspace");
  const [path, setPath] = useState(workspace ? project!.root : project ? `${dirname(project.root)}/workspace` : "");
  const locationRef = useRef<HTMLInputElement>(null);
  const returnToLocation = useRef(false);
  const [projects, setProjects] = useState<string[]>(
    workspace?.projects ?? (project && !project.workspace ? [project.root] : []),
  );
  const [adding, setAdding] = useState("");
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [discovery, setDiscovery] = useState<ProjectDiscovery | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<RequestId | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (request.current !== null) {
        void commands.cancelRequest(request.current).catch(() => {});
        request.current = null;
      }
    };
  }, []);
  // The proposed location is often taken by the workspace created there before.
  const [proposed] = useState(path);
  useEffect(() => {
    if (mode !== "create" || !proposed) return;
    let live = true;
    const parent = dirname(proposed);
    call(commands.scaffoldFreeName(parent, basename(proposed)))
      .then((free) => live && setPath((current) => (current === proposed ? `${parent}/${free}` : current)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [mode, proposed]);
  // The form stays disabled until the prompt closes and the save finishes.
  useEffect(() => {
    if (!busy && returnToLocation.current) {
      returnToLocation.current = false;
      locationRef.current?.focus();
    }
  }, [busy]);
  const disabled = busy || scanning;
  const add = (value: string) => {
    const path = value.trim();
    if (path && !projects.includes(path)) setProjects([...projects, path]);
    setAdding("");
  };
  const browse = async (target: "workspace" | "project") => {
    // On the host this window's commands run on: a remote window browses the remote machine.
    const title = tx(target === "project" ? "Add Projects" : "Workspace Location");
    const paths =
      target === "project"
        ? await choosePaths({ directory: true, title })
        : [await choosePath({ directory: true, title })].filter((p): p is string => !!p);
    if (!mounted.current || !paths.length) return;
    if (target === "workspace") {
      setPath(paths[0]!);
      return;
    }
    const id = nextRequestId();
    request.current = id;
    setScanning(true);
    setError("");
    setTruncated(false);
    try {
      const found = await call(commands.workspaceDiscoverProjects(id, paths));
      if (request.current !== id) return;
      setProjects((current) => [...new Set([...current, ...found.direct])]);
      setTruncated(found.truncated);
      if (found.projects.length) {
        setDiscovery(found);
        setSelected(
          new Set(found.projects.map((p) => p.path).filter((p) => !projects.includes(p) && !found.direct.includes(p))),
        );
      }
    } catch (e) {
      if (request.current === id && !isCancelled(e)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (request.current === id) {
        request.current = null;
        setScanning(false);
      }
    }
  };
  /** Asks about trust for the `included` projects the workspace does not have yet; false: one is restricted. */
  const confirmAdded = async (included: string[], linked: string[]): Promise<boolean> => {
    for (const path of included.filter((p) => !linked.includes(p))) {
      // oxlint-disable-next-line no-await-in-loop -- trust prompts are modal and must not stack for multiple paths
      await confirmProjectTrust(path);
      // oxlint-disable-next-line no-await-in-loop -- the status check follows this path's trust confirmation
      if (!(await call(commands.projectTrustStatus(path))).trusted) {
        setError(
          tx`Cannot attach ${path} because it is restricted. Open it separately and choose Trust Project, then attach it again.`,
        );
        return false;
      }
    }
    return true;
  };
  /**
   * The workspace to open: the new one, or the one already there, which a window may have `open`;
   * null: back to the form.
   */
  const createWorkspace = async (
    included: string[],
    replace = false,
  ): Promise<{ root: string; open: boolean } | null> => {
    const result = await call(commands.workspaceCreate(path.trim(), name.trim(), included, replace));
    if (typeof result === "string") return { root: result, open: false };
    const choice = await askExisting(result);
    if (choice === "open") return result;
    return choice === "replace" ? createWorkspace(included, true) : null;
  };
  const save = async () => {
    if (disabled || discovery) return;
    setBusy(true);
    setError("");
    try {
      const included = adding.trim() ? [...new Set([...projects, adding.trim()])] : projects;
      if (mode === "create") {
        // Unless the dialog closes: the prompts about trust and an existing workspace took the focus.
        returnToLocation.current = true;
        const chosen = (await confirmAdded(included, [])) ? await createWorkspace(included) : null;
        if (!chosen) return;
        const { root, open } = chosen;
        // Created on this window's host: a remote window opens it there too.
        const remote = useRemote.getState().session;
        if (remote) await openRemoteProject(remote.target, root);
        // Its window comes to the front without the question where to open it.
        else if (
          !open ||
          (await call(commands.windowOpenProject(root, false, [], false, null, null))).kind !== "focused"
        )
          await openProjectWithPolicy(root);
      } else {
        if (!(await confirmAdded(included, workspace?.projects ?? []))) return;
        const updated = await call(commands.workspaceUpdate(name.trim(), included));
        useProject.setState({ project: updated, settings: updated.settings });
      }
      onClose();
    } catch (e) {
      if (!isCancelled(e)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (discovery)
    return (
      <Dialog
        open
        onClose={onClose}
        title="Choose Projects"
        width={640}
        buttons={[
          { label: "Back", role: "cancel", onClick: () => setDiscovery(null) },
          {
            label: "Add Selected",
            role: "default",
            disabled: !selected.size,
            onClick: () => {
              setProjects((current) => [...new Set([...current, ...selected])]);
              setDiscovery(null);
            },
          },
        ]}
      >
        <div className={styles.body}>
          <div className={styles.heading}>
            <T>Projects found</T>
            <div className={styles.row}>
              <Button
                size="small"
                onClick={() =>
                  setSelected(new Set(discovery.projects.map((p) => p.path).filter((p) => !projects.includes(p))))
                }
              >
                Select All
              </Button>
              <Button size="small" onClick={() => setSelected(new Set())}>
                Select None
              </Button>
            </div>
          </div>
          <p className={styles.hint}>
            <T>Choose the projects to link to this workspace.</T>
          </p>
          <div className={styles.projects} role="group" aria-label={tx("Projects found")}>
            {discovery.projects.map((candidate) => {
              const linked = projects.includes(candidate.path);
              return (
                <div className={styles.project} key={candidate.path}>
                  <Checkbox
                    checked={selected.has(candidate.path)}
                    disabled={linked}
                    aria-label={candidate.relative_path}
                    label={
                      <span className={styles.candidate} title={candidate.path}>
                        <span>{candidate.relative_path}</span>
                        <span className={styles.hint}>{linked ? <T>Already linked</T> : basename(candidate.root)}</span>
                      </span>
                    }
                    onChange={(checked) =>
                      setSelected((current) => {
                        const next = new Set(current);
                        if (checked) next.add(candidate.path);
                        else next.delete(candidate.path);
                        return next;
                      })
                    }
                  />
                </div>
              );
            })}
          </div>
          {truncated && (
            <p className={styles.hint} role="status">
              <T>
                Search stopped at the entry limit. More projects may exist; choose a smaller folder to search again.
              </T>
            </p>
          )}
        </div>
      </Dialog>
    );
  return (
    <Dialog
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title={mode === "create" ? "New Workspace" : "Manage Workspace"}
      width={640}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        {
          label: mode === "create" ? "Create" : "Apply",
          role: "default",
          disabled: disabled || !name.trim() || !path.trim(),
          onClick: () => void save(),
        },
      ]}
    >
      <div className={styles.body}>
        <label className={styles.field}>
          <T>Name</T>
          <Input
            aria-label="Workspace name"
            value={name}
            disabled={disabled}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className={styles.field}>
          <T>Location</T>
          <div className={styles.row}>
            <Input
              ref={locationRef}
              aria-label="Workspace location"
              value={path}
              disabled={disabled || mode === "manage"}
              onChange={(e) => setPath(e.target.value)}
            />
            {mode === "create" && (
              <IconButton
                icon="folder-open"
                title="Choose workspace location"
                disabled={disabled}
                onClick={() => void browse("workspace").catch((e) => setError(String(e)))}
              />
            )}
          </div>
        </label>
        <div className={styles.heading}>
          <T>Linked projects</T>
          <Button
            size="small"
            icon="plus"
            disabled={disabled}
            onClick={() => void browse("project").catch((e) => setError(String(e)))}
          >
            Add Projects…
          </Button>
        </div>
        <div className={styles.projects} role="list" aria-label="Linked projects">
          {projects.map((root) => (
            <div className={styles.project} role="listitem" key={root}>
              <Icon name="folder" size={16} />
              <div className={styles.path}>
                <strong>{basename(root)}</strong>
                <span title={root}>{root}</span>
              </div>
              <IconButton
                icon="close"
                title={tx`Remove ${basename(root)}`}
                disabled={disabled}
                onClick={() => setProjects(projects.filter((p) => p !== root))}
              />
            </div>
          ))}
          {!projects.length && (
            <p className={styles.hint}>
              <T>Add the projects you want to work on together.</T>
            </p>
          )}
        </div>
        <div className={styles.row}>
          <Input
            aria-label="Project folder path"
            placeholder="Project folder path"
            value={adding}
            disabled={disabled}
            onChange={(e) => setAdding(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                add(adding);
              }
            }}
          />
          <Button disabled={disabled || !adding.trim()} onClick={() => add(adding)}>
            Add
          </Button>
        </div>
        <p className={styles.hint}>
          <T>Project folders stay in place. Removing a project here keeps its files.</T>
        </p>
        {scanning && (
          <p className={styles.hint} role="status">
            <T>Searching for projects…</T>
          </p>
        )}
        {truncated && (
          <p className={styles.hint} role="status">
            <T>Search stopped at the entry limit. More projects may exist; choose a smaller folder to search again.</T>
          </p>
        )}
        {error && (
          <div className={styles.error} role="alert">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  );
}
