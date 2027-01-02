/** Remote Host tool window: files of a deployment server, SSH configuration, or paired P2P host. */
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { formatDateTime } from "@/platform/dateFormat";
import { canDragOutRemote, dragOutRemote } from "@/platform/dragOut";
import type { RemoteEntry } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { isRemoteWindow, useRemote } from "@/platform/remote";
import { isWebMode } from "@/platform/webBridge";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  Input,
  Select,
  Spinner,
  REMOTE_FILES_DRAG,
  T,
  Tree,
  fileIconName,
  showContextMenu,
  type MenuItem,
} from "@/ui";
import {
  localPathForRemote,
  remoteHostOptions,
  remoteHostTargets,
  remoteName,
  remoteParent,
  resolveRemoteHostTarget,
  targetConnection,
  targetSshConfig,
} from "./model";
import { OWNS_FILE_DROP } from "@/workbench/contributions";
import { useRemoteUploadDrop } from "./useRemoteUploadDrop";
import {
  copyRemotePath,
  deleteEntries,
  downloadTo,
  downloadToProject,
  ensureRoot,
  loadFolder,
  navigateRoot,
  newFolder,
  openRemote,
  refreshAll,
  renameEntry,
} from "./remoteHost";
import { EMPTY_TREE, patchTree, refreshIrohHosts, useDeployment } from "./store";
import styles from "./Deployment.module.css";

const ROOT_ENTRY: RemoteEntry = {
  name: "",
  path: "",
  isDir: true,
  isSymlink: false,
  size: 0,
  mtime: null,
  permissions: "",
};

function useCurrentTarget() {
  const deployment = useWorkflowSettings((s) => s.deployment);
  const sshConfigs = useWorkflowSettings((s) => s.ssh.configs);
  const remoteWindow = useRemote((s) => s.session !== null);
  const storedIrohHosts = useDeployment((s) => s.irohHosts);
  const chosen = useDeployment((s) => s.remoteServer);
  const canUseP2p = !remoteWindow && !isWebMode();
  const p2pHosts = useMemo(() => (canUseP2p ? storedIrohHosts : []), [canUseP2p, storedIrohHosts]);
  const targets = useMemo(
    () => remoteHostTargets(deployment, sshConfigs, p2pHosts),
    [deployment, sshConfigs, p2pHosts],
  );
  const target = useMemo(
    () => targets.find((t) => t.id === chosen) ?? resolveRemoteHostTarget(deployment, sshConfigs, null, p2pHosts),
    [targets, chosen, deployment, sshConfigs, p2pHosts],
  );
  const rows = useMemo(() => remoteHostOptions(deployment, targets), [deployment, targets]);
  return { targets, rows, target, sshConfigs, canUseP2p };
}

export function RemoteHostView() {
  const tx = useTx();
  const hasProject = useProject((s) => Boolean(s.project?.root));
  const { targets, rows, target, sshConfigs, canUseP2p } = useCurrentTarget();
  // A server listed under several groups has one row per group; the picked one keeps the checkmark.
  const [pickedRow, setPickedRow] = useState<string | null>(null);
  const tree = useDeployment((s) => (target ? s.trees[target.id] : undefined)) ?? EMPTY_TREE;
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [pathDraft, setPathDraft] = useState<{ key: string; value: string } | null>(null);
  const view = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void refreshIrohHosts(canUseP2p);
  }, [canUseP2p]);

  useEffect(() => {
    if (target) void ensureRoot(target);
  }, [target]);

  const pathKey = `${target?.id ?? ""}:${tree.root ?? ""}`;
  const pathValue = pathDraft?.key === pathKey ? pathDraft.value : (tree.root ?? "");

  const byPath = useMemo(() => {
    const map = new Map<string, RemoteEntry>();
    for (const list of Object.values(tree.listings)) for (const e of list) map.set(e.path, e);
    return map;
  }, [tree.listings]);
  // A cached tree takes no uploads until the server answers.
  const uploadFolder = useRemoteUploadDrop(view, target ?? null, tree.error || tree.cached ? null : tree.root, byPath);

  if (!targets.length)
    return (
      <div className={styles.view}>
        <EmptyState
          title={
            canUseP2p
              ? "No deployment servers, SSH configurations, or P2P hosts"
              : "No deployment servers or SSH configurations"
          }
        >
          <div className={styles.emptyActions}>
            <Button variant="ghost" onClick={() => void executeAction("ssh.configurations")}>
              <T>SSH Configurations…</T>
            </Button>
            {canUseP2p && (
              <Button variant="ghost" onClick={() => void executeAction("remote.connect")}>
                <T>Remote Development…</T>
              </Button>
            )}
            <Button variant="ghost" onClick={() => void executeAction("deployment.configure")}>
              <T>Configure…</T>
            </Button>
          </div>
        </EmptyState>
      </div>
    );

  const roots = tree.root ? tree.listings[tree.root] : undefined;
  const duplicateP2pLabels = new Set(
    targets
      .filter((t) => t.kind === "p2p")
      .map((t) => t.label)
      .filter((label, index, all) => all.indexOf(label) !== index),
  );
  const allowDragOut = canDragOutRemote("connection") && !isRemoteWindow();
  const canSyncWithLocal = target?.kind === "deployment" && hasProject;
  const live = !tree.cached;
  const savedAtMs = tree.cached?.savedAtMs ?? null;
  const time = savedAtMs !== null && savedAtMs > 0 ? formatDateTime(new Date(savedAtMs)) : null;
  // A cache that does not say when it was saved shows no time (not 1970).
  const cachedText =
    time === null
      ? tree.error
        ? tx("Cached · Not connected")
        : tx("Cached · Connecting…")
      : tree.error
        ? tx`Cached from ${time} · Not connected`
        : tx`Cached from ${time} · Connecting…`;
  const syncWithLocal = (path: string) =>
    canSyncWithLocal && void executeAction("deployment.syncWithLocal", { server: target.id, path });
  // The toolbar's Sync with Local… works on the one selected entry, else on the root.
  const toolbarSyncPath = canSyncWithLocal
    ? selected.size === 1
      ? [...selected][0]!
      : selected.size
        ? null
        : tree.root
    : null;
  const toolbarSyncMapped = live && !!toolbarSyncPath && !!localPathForRemote(toolbarSyncPath, tree.mappings);

  const toolbar = (
    <div className={styles.toolbar} role="toolbar" aria-label={tx("Remote host actions")}>
      <Select
        className={styles.serverSelect}
        aria-label="Deployment server"
        value={
          target
            ? (rows.find((r) => r.value === pickedRow && r.targetId === target.id)?.value ??
              rows.find((r) => r.targetId === target.id)?.value ??
              null)
            : null
        }
        placeholder="Choose a server…"
        searchable
        options={rows.map((r) => {
          const t = r.targetId ? targets.find((x) => x.id === r.targetId) : undefined;
          return {
            value: r.value,
            label: r.label,
            verbatim: r.verbatim ?? !r.section,
            ...(r.section ? { section: true } : {}),
            ...(r.tree ? { tree: r.tree } : {}),
            ...(t?.kind === "p2p" && duplicateP2pLabels.has(t.label)
              ? { detail: `${t.host.id.slice(0, 12)}…`, verbatimDetail: true }
              : {}),
          };
        })}
        onChange={(value) => {
          setPickedRow(value);
          useDeployment.setState({ remoteServer: rows.find((r) => r.value === value)?.targetId ?? value });
        }}
      />
      <IconButton
        icon="refresh"
        size="small"
        title="Refresh"
        disabled={!target}
        onClick={() => target && void refreshAll(target)}
      />
      <IconButton
        icon="diff"
        size="small"
        title="Sync with Local…"
        disabled={!toolbarSyncMapped}
        onClick={() => toolbarSyncPath && syncWithLocal(toolbarSyncPath)}
      />
      <IconButton
        icon="collapse-all"
        size="small"
        title="Collapse All"
        disabled={!target}
        onClick={() => target && patchTree(target.id, { expanded: new Set() })}
      />
      <IconButton
        icon="settings"
        size="small"
        title={
          target?.kind === "ssh"
            ? "SSH Configurations…"
            : target?.kind === "p2p"
              ? "Remote Development…"
              : "Deployment Configuration…"
        }
        onClick={() =>
          void executeAction(
            target?.kind === "ssh"
              ? "ssh.configurations"
              : target?.kind === "p2p"
                ? "remote.connect"
                : "deployment.configure",
          )
        }
      />
    </div>
  );

  if (!target)
    return (
      <div ref={view} className={styles.view}>
        {toolbar}
        <EmptyState title="Choose a server to browse its files" />
      </div>
    );

  const sshConfigId = targetSshConfig(target, sshConfigs);
  const isDirectTarget = target.kind === "ssh" || target.kind === "p2p";

  const menuFor = (node: RemoteEntry | null, selection: Set<string>): MenuItem[] => {
    const picked = [...selection].map((p) => byPath.get(p)).filter((e): e is RemoteEntry => !!e);
    const entries = node && !selection.has(node.path) ? [node] : picked;
    const single = entries.length === 1 ? entries[0]! : null;
    // Nothing selected: Download to… saves a copy of the whole root, Sync with Local… compares it.
    const downloads: RemoteEntry[] =
      entries.length || !tree.root ? entries : [{ ...ROOT_ENTRY, path: tree.root, name: remoteName(tree.root) }];
    const syncPath = single?.path ?? (entries.length ? null : tree.root);
    const folder = single?.isDir ? single.path : single ? null : tree.root;
    const dest = node ? (node.isDir ? node.path : remoteParent(node.path)) : tree.root;
    return [
      {
        id: "upload",
        label: "Upload Files…",
        icon: "export",
        disabled: !live || !dest,
        run: () => dest && void executeAction("deployment.uploadFiles", { server: target.id, target: dest }),
      },
      {
        id: "uploadFolder",
        label: "Upload Folder…",
        icon: "folder",
        disabled: !live || !dest,
        run: () => dest && void executeAction("deployment.uploadFolder", { server: target.id, target: dest }),
      },
      {
        id: "open",
        label: "Open",
        icon: "edit",
        disabled: !single || single.isDir,
        run: () => single && void openRemote(target, single),
      },
      ...(target.kind === "deployment" && hasProject
        ? [
            {
              id: "download",
              label: "Download to Project",
              disabled: !entries.length,
              run: () => void downloadToProject(target.server, entries),
            },
          ]
        : []),
      {
        id: "downloadTo",
        label: "Download to…",
        disabled: !downloads.length,
        run: () => void downloadTo(target, downloads),
      },
      ...(canSyncWithLocal
        ? [
            {
              id: "syncWithLocal",
              label: "Sync with Local…",
              icon: "diff" as const,
              disabled: !live || !syncPath || !localPathForRemote(syncPath, tree.mappings),
              run: () => syncPath && syncWithLocal(syncPath),
            },
            {
              id: "compareWithLocal",
              label: "Compare with Local Version",
              icon: "diff" as const,
              disabled: !single || single.isDir || !localPathForRemote(single.path, tree.mappings),
              run: () =>
                single && void executeAction("deployment.compareWithLocal", { server: target.id, path: single.path }),
            },
          ]
        : []),
      ...(sshConfigId
        ? [
            { kind: "separator" as const },
            {
              id: "sshSession",
              label: "Start SSH Session in Directory",
              icon: "terminal" as const,
              disabled: !dest,
              run: () => dest && void executeAction("ssh.startSession", { id: sshConfigId, cwd: dest }),
            },
          ]
        : []),
      { kind: "separator" },
      {
        id: "newFolder",
        label: "New Folder…",
        icon: "folder",
        disabled: !live || !folder,
        run: () => folder && void newFolder(target, folder),
      },
      {
        id: "rename",
        label: "Rename…",
        disabled: !live || !single,
        run: () => single && void renameEntry(target, single),
      },
      {
        id: "delete",
        label: "Delete…",
        icon: "trash",
        danger: true,
        disabled: !live || !entries.length,
        run: () => void deleteEntries(target, entries),
      },
      { kind: "separator" },
      {
        id: "refresh",
        label: "Refresh",
        icon: "refresh",
        run: () => void (single?.isDir ? loadFolder(target, single.path) : refreshAll(target)),
      },
      {
        id: "copyPath",
        label: "Copy Path",
        icon: "copy",
        disabled: !single,
        run: () => single && copyRemotePath(single),
      },
    ];
  };

  return (
    <div ref={view} className={styles.view} {...OWNS_FILE_DROP}>
      {toolbar}
      {isDirectTarget ? (
        <form
          className={clsx(styles.pathBar, uploadFolder === tree.root && styles.dropTarget)}
          onSubmit={(e) => {
            e.preventDefault();
            setPathDraft(null);
            void navigateRoot(target, pathValue);
          }}
        >
          <IconButton
            icon="arrow-up"
            size="small"
            title="Parent Folder"
            disabled={!tree.root || tree.root === "/"}
            onClick={() => {
              setPathDraft(null);
              if (tree.root) void navigateRoot(target, remoteParent(tree.root));
            }}
          />
          <Button
            size="small"
            variant="ghost"
            className={styles.homeButton}
            title={tx("Home Folder")}
            aria-label={tx("Home Folder")}
            onClick={() => {
              setPathDraft(null);
              void navigateRoot(target, "~");
            }}
          >
            ~
          </Button>
          <Input
            mono
            className={styles.pathInput}
            aria-label={tx("Remote path")}
            value={pathValue}
            placeholder="~"
            onChange={(e) => setPathDraft({ key: pathKey, value: e.target.value })}
          />
        </form>
      ) : (
        tree.root && (
          <div className={clsx(styles.rootPath, uploadFolder === tree.root && styles.dropTarget)} title={tree.root}>
            {tree.root}
          </div>
        )
      )}
      {tree.cached && roots && (
        <div className={styles.cachedStatus} role="status" data-remote-cached>
          <span className={styles.cachedText} title={cachedText}>
            {cachedText}
          </span>
          {tree.error && (
            <Button size="small" title={tree.error} onClick={() => void ensureRoot(target, true)}>
              <T>Retry</T>
            </Button>
          )}
        </div>
      )}
      {tree.error && !(tree.cached && roots) ? (
        <div className={styles.viewError}>
          <span className={styles.error}>{tree.error}</span>
          <Button size="small" onClick={() => void ensureRoot(target, true)}>
            <T>Retry</T>
          </Button>
        </div>
      ) : !roots ? (
        <div className={styles.center}>
          <Spinner /> <T>Connecting…</T>
        </div>
      ) : (
        <div className={styles.treeHost}>
          <Tree<RemoteEntry>
            aria-label={tx("Remote files")}
            roots={roots}
            getKey={(e) => e.path}
            getLabel={(e) => e.name}
            getChildren={(e) => tree.listings[e.path]}
            isExpandable={(e) => e.isDir}
            loadChildren={(e) => loadFolder(target, e.path)}
            getIcon={(e) => (e.isDir ? "folder" : fileIconName(e.name))}
            renderIcon={(e) =>
              e.isSymlink ? (
                <span className={styles.linkIcon}>
                  <Icon name={e.isDir ? "folder" : fileIconName(e.name)} size={16} />
                  <Icon name="symlink-mark" size={16} className={styles.linkMark} label={tx("Symbolic link")} />
                </span>
              ) : undefined
            }
            getDetail={(e) => tree.folderErrors[e.path]}
            expanded={tree.expanded}
            onExpandedChange={(expanded) => patchTree(target.id, { expanded })}
            selected={selected}
            onSelectionChange={(s) => setSelected(s)}
            multiSelect
            speedSearch
            rowClassName={(entry) => (entry.path === uploadFolder ? styles.dropTarget : undefined)}
            onActivate={(e) => !e.isDir && void openRemote(target, e)}
            onContextMenu={(node, selection, e) => showContextMenu(e, menuFor(node, selection))}
            getDragData={(nodes) => ({
              type: REMOTE_FILES_DRAG,
              payload: JSON.stringify({ server: target.id, paths: nodes.map((n) => n.path) }),
            })}
            onDragOut={
              allowDragOut
                ? (nodes) => {
                    if (!nodes.length) return false;
                    void dragOutRemote(
                      { kind: "connection", connection: targetConnection(target) },
                      nodes.map((n) => ({ path: n.path, name: n.name, isDir: n.isDir })),
                    );
                    return true;
                  }
                : undefined
            }
            empty={<T>Empty folder</T>}
          />
        </div>
      )}
      {uploadFolder && (
        <div className={styles.uploadHint} role="status">
          {tx("Upload to {server}").replace("{server}", uploadFolder)}
        </div>
      )}
    </div>
  );
}
