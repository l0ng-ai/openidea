/** Remote Host tool window: the files of a deployment server, lazily listed over SFTP. */
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import type { RemoteEntry } from "@/platform/ipc";
import { useTx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import {
  Button,
  EmptyState,
  IconButton,
  Select,
  Spinner,
  REMOTE_FILES_DRAG,
  T,
  Tree,
  fileIconName,
  showContextMenu,
  type MenuItem,
} from "@/ui";
import { remoteName, remoteParent, resolveServer, serverLabel } from "./model";
import { OWNS_FILE_DROP } from "@/workbench/contributions";
import { useRemoteUploadDrop } from "./useRemoteUploadDrop";
import {
  copyRemotePath,
  deleteEntries,
  downloadTo,
  downloadToProject,
  ensureRoot,
  loadFolder,
  newFolder,
  openRemote,
  refreshAll,
  renameEntry,
} from "./remoteHost";
import { EMPTY_TREE, patchTree, useDeployment } from "./store";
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

/** The Sync… menu of the toolbar: actions on the shown server; syncing needs a tracking folder. */
function syncMenu(server: string, tracking: boolean): MenuItem[] {
  const run = (action: string) => () => void executeAction(action, server);
  return [
    {
      id: "syncWithLocal",
      label: "Sync with Local…",
      icon: "diff",
      disabled: !tracking,
      run: run("deployment.syncWithLocal"),
    },
    {
      id: "localFromRemote",
      label: "Local from Remote",
      icon: "download",
      disabled: !tracking,
      run: run("deployment.syncLocalFromRemote"),
    },
    {
      id: "remoteFromLocal",
      label: "Remote from Local",
      icon: "export",
      disabled: !tracking,
      run: run("deployment.syncRemoteFromLocal"),
    },
    { kind: "separator" },
    { id: "trackingFolder", label: "Set Tracking Folder…", icon: "folder", run: run("deployment.setTrackingFolder") },
  ];
}

function useCurrentServer() {
  const settings = useWorkflowSettings((s) => s.deployment);
  const chosen = useDeployment((s) => s.remoteServer);
  const server =
    settings.servers.find((s) => s.id === chosen) ?? resolveServer(settings, null) ?? settings.servers[0] ?? null;
  return { servers: settings.servers, server };
}

export function RemoteHostView() {
  const tx = useTx();
  const { servers, server } = useCurrentServer();
  const trackingFolders = useWorkflowSettings((s) => s.deployment.trackingFolders);
  const projectName = useProject((s) => s.project?.root.replace(/\/+$/, "").split("/").pop() ?? "");
  const tree = useDeployment((s) => (server ? s.trees[server.id] : undefined)) ?? EMPTY_TREE;
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const view = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (server) void ensureRoot(server);
  }, [server]);

  const byPath = useMemo(() => {
    const map = new Map<string, RemoteEntry>();
    for (const list of Object.values(tree.listings)) for (const e of list) map.set(e.path, e);
    return map;
  }, [tree.listings]);
  const uploadFolder = useRemoteUploadDrop(view, server ?? null, tree.error ? null : tree.root, byPath);

  if (!servers.length || !server)
    return (
      <div className={styles.view}>
        <EmptyState title="No deployment servers">
          <Button variant="ghost" onClick={() => void executeAction("deployment.configure")}>
            <T>Configure…</T>
          </Button>
        </EmptyState>
      </div>
    );

  const roots = tree.root ? tree.listings[tree.root] : undefined;
  const tracking = trackingFolders[server.id];
  const trackingLabel = tracking === undefined ? null : tracking ? `${projectName}/${tracking}` : projectName;

  const menuFor = (node: RemoteEntry | null, selection: Set<string>): MenuItem[] => {
    const picked = [...selection].map((p) => byPath.get(p)).filter((e): e is RemoteEntry => !!e);
    const entries = node && !selection.has(node.path) ? [node] : picked;
    const single = entries.length === 1 ? entries[0]! : null;
    // Nothing selected: Download to… saves a copy of the whole root.
    const downloads: RemoteEntry[] =
      entries.length || !tree.root ? entries : [{ ...ROOT_ENTRY, path: tree.root, name: remoteName(tree.root) }];
    const folder = single?.isDir ? single.path : single ? null : tree.root;
    const target = node ? (node.isDir ? node.path : remoteParent(node.path)) : tree.root;
    return [
      {
        id: "upload",
        label: "Upload Files…",
        icon: "export",
        disabled: !target,
        run: () => target && void executeAction("deployment.uploadFiles", { server: server.id, target }),
      },
      {
        id: "uploadFolder",
        label: "Upload Folder…",
        icon: "folder",
        disabled: !target,
        run: () => target && void executeAction("deployment.uploadFolder", { server: server.id, target }),
      },
      {
        id: "open",
        label: "Open",
        icon: "edit",
        disabled: !single || single.isDir,
        run: () => single && void openRemote(server, single),
      },
      {
        id: "download",
        label: "Download to Project",
        disabled: !entries.length,
        run: () => void downloadToProject(server, entries),
      },
      {
        id: "downloadTo",
        label: "Download to…",
        disabled: !downloads.length,
        run: () => void downloadTo(server, downloads),
      },
      ...(server.kind === "sftp" && server.sshConfig
        ? [
            { kind: "separator" as const },
            {
              id: "sshSession",
              label: "Start SSH Session in Directory",
              icon: "terminal" as const,
              disabled: !target,
              run: () => target && void executeAction("ssh.startSession", { id: server.sshConfig, cwd: target }),
            },
          ]
        : []),
      { kind: "separator" },
      {
        id: "newFolder",
        label: "New Folder…",
        icon: "folder",
        disabled: !folder,
        run: () => folder && void newFolder(server, folder),
      },
      { id: "rename", label: "Rename…", disabled: !single, run: () => single && void renameEntry(server, single) },
      {
        id: "delete",
        label: "Delete…",
        icon: "trash",
        danger: true,
        disabled: !entries.length,
        run: () => void deleteEntries(server, entries),
      },
      { kind: "separator" },
      {
        id: "refresh",
        label: "Refresh",
        icon: "refresh",
        run: () => void (single?.isDir ? loadFolder(server, single.path) : refreshAll(server)),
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
      <div className={styles.toolbar} role="toolbar" aria-label={tx("Remote host actions")}>
        <Select
          className={styles.serverSelect}
          aria-label="Deployment server"
          value={server.id}
          options={servers.map((s) => ({ value: s.id, verbatim: true, label: serverLabel(s) }))}
          onChange={(id) => useDeployment.setState({ remoteServer: id })}
        />
        <IconButton icon="refresh" size="small" title="Refresh" onClick={() => void refreshAll(server)} />
        <IconButton
          icon="diff"
          size="small"
          title="Sync…"
          aria-haspopup="menu"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            showContextMenu({ x: r.left, y: r.bottom + 2 }, syncMenu(server.id, tracking !== undefined), {
              owner: e.currentTarget,
            });
          }}
        />
        <IconButton
          icon="collapse-all"
          size="small"
          title="Collapse All"
          onClick={() => patchTree(server.id, { expanded: new Set() })}
        />
        <IconButton
          icon="settings"
          size="small"
          title="Deployment Configuration…"
          onClick={() => void executeAction("deployment.configure")}
        />
      </div>
      {tree.root && (
        <div className={clsx(styles.rootPath, uploadFolder === tree.root && styles.dropTarget)} title={tree.root}>
          {tree.root}
        </div>
      )}
      <div className={styles.trackingFolder} title={trackingLabel ?? undefined}>
        {trackingLabel === null ? (
          <T>No tracking folder: syncing is off</T>
        ) : (
          tx("Tracking folder: {folder}").replace("{folder}", trackingLabel)
        )}
      </div>
      {tree.error ? (
        <div className={styles.viewError}>
          <span className={styles.error}>{tree.error}</span>
          <Button size="small" onClick={() => void ensureRoot(server, true)}>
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
            loadChildren={(e) => loadFolder(server, e.path)}
            getIcon={(e) => (e.isDir ? "folder" : fileIconName(e.name))}
            getDetail={(e) => tree.folderErrors[e.path]}
            expanded={tree.expanded}
            onExpandedChange={(expanded) => patchTree(server.id, { expanded })}
            selected={selected}
            onSelectionChange={(s) => setSelected(s)}
            multiSelect
            speedSearch
            rowClassName={(entry) => (entry.path === uploadFolder ? styles.dropTarget : undefined)}
            onActivate={(e) => !e.isDir && void openRemote(server, e)}
            onContextMenu={(node, selection, e) => showContextMenu(e, menuFor(node, selection))}
            getDragData={(nodes) => ({
              type: REMOTE_FILES_DRAG,
              payload: JSON.stringify({ server: server.id, paths: nodes.map((n) => n.path) }),
            })}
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
