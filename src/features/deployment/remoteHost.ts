/** Remote Host tool window operations: list, open, create, rename, delete and download remote files. */
import { fromBase64 } from "@/platform/base64";
import { tx, txTemplate } from "@/platform/i18n";
import { choosePath, choosePaths } from "@/platform/choosePath";
import { call, commands, isCancelled, nextRequestId, type RemoteEntry } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import type { DeploymentServerValid } from "@/platform/remoteSettings";
import { workflowSettings } from "@/platform/workflowSettings";
import { copyText } from "@/ui";
import { editorService, notifications, projectViewSelection } from "@/workbench/contributions";
import { promptInput } from "@/workbench/inputDialogs";
import { confirm } from "@/workbench/messages";
import { compareRemoteFile, downloadPaths, downloadRemoteInto, openComparison, showReport } from "./actions";
import {
  joinRemote,
  localPathForRemote,
  remoteName,
  remoteParent,
  resolveRemoteHostTarget,
  targetConnection,
  targetSecretKey,
  toRemoteHostTarget,
  type RemoteHostLike,
  type RemoteHostTarget,
} from "./model";
import { cachedState, readCache } from "./remoteCache";
import { withSsh } from "./ssh";
import { EMPTY_TREE, patchTree, setCustomRoot, useDeployment, type RemoteTreeState } from "./store";

const errorText = (e: unknown) => txTemplate(e instanceof Error ? e.message : String(e));

export function sourceKey(target: RemoteHostLike) {
  const t = toRemoteHostTarget(target);
  if (t.kind === "deployment") {
    return JSON.stringify([
      targetConnection(t),
      t.server.rootPath,
      t.server.mappings,
      useProject.getState().project?.root,
    ]);
  }
  const customRoot = useDeployment.getState().customRoots[t.id] ?? "~";
  return JSON.stringify([targetConnection(t), customRoot]);
}

const tree = (id: string) => useDeployment.getState().trees[id] ?? EMPTY_TREE;

const connecting = new Map<string, Promise<void>>();
/** Resolves when a running connection first resolves the root, before its cached reload finishes. */
const rootReady = new Map<string, { promise: Promise<void>; resolve: () => void }>();
const connectionKey = (target: RemoteHostTarget) => `${target.id}\0${sourceKey(target)}`;

function sortEntries(entries: RemoteEntry[]): RemoteEntry[] {
  return [...entries].sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
}

function fail(title: string, e: unknown) {
  notifications().notify({ level: "error", title, body: errorText(e), group: "tools", key: "deployment.remoteHost" });
}

/** Whether the tree shows the target's cached listings: changes wait for the live tree. */
const isCached = (target: RemoteHostLike) => tree(toRemoteHostTarget(target).id).cached !== null;

/**
 * Resolves true once the tree is live, joining the running connection (or starting one); false when
 * the connection fails or the target's configuration changes meanwhile.
 */
async function whenLive(targetLike: RemoteHostLike): Promise<boolean> {
  const target = toRemoteHostTarget(targetLike);
  const source = sourceKey(target);
  // Live means the root has actually resolved: a tree that was never connected
  // (root still null) must join a connection, not go straight to the backend.
  const live = (t: RemoteTreeState) => t.source === source && t.root !== null && t.cached === null && t.error === null;
  if (live(tree(target.id))) return true;
  // Not connected (or still connecting): join or start a connection first.
  await ensureRoot(target);
  if (live(tree(target.id))) return true;
  const error = tree(target.id).error;
  if (error)
    notifications().notify({
      level: "error",
      title: "Not connected",
      body: error,
      group: "tools",
      key: "deployment.remoteHost",
    });
  return false;
}

/** Folders a cached tree reads again at once once connected, so a large tree does not flood the server. */
const RELOAD_CONCURRENCY = 8;

async function loadFolders(target: RemoteHostTarget, paths: string[]) {
  let next = 0;
  const worker = async () => {
    for (let path = paths[next++]; path !== undefined; path = paths[next++]) {
      // oxlint-disable-next-line no-await-in-loop -- workers drain a shared queue; concurrency is bounded by the worker count
      await readFolder(target, path);
    }
  };
  await Promise.all(Array.from({ length: Math.min(RELOAD_CONCURRENCY, paths.length) }, worker));
}

/** Lists `path`; while a cached tree connects, waits only until the root resolves, not for
 * the whole cached reload, so an expanded folder is read as soon as the server answers. */
export async function loadFolder(targetLike: RemoteHostLike, path: string) {
  const target = toRemoteHostTarget(targetLike);
  const ready = rootReady.get(connectionKey(target));
  if (ready && tree(target.id).cached) await ready.promise;
  await readFolder(target, path);
}

async function readFolder(target: RemoteHostTarget, path: string) {
  const source = sourceKey(target);
  try {
    const entries = await withSsh(targetSecretKey(target), () =>
      call(commands.remoteList(targetConnection(target), path)),
    );
    if (tree(target.id).source !== source) return;
    patchTree(target.id, (t) => {
      const folderErrors = { ...t.folderErrors };
      delete folderErrors[path];
      return { listings: { ...t.listings, [path]: sortEntries(entries) }, folderErrors };
    });
  } catch (e) {
    if (tree(target.id).source !== source) return;
    patchTree(target.id, (t) =>
      path === t.root ? { error: errorText(e) } : { folderErrors: { ...t.folderErrors, [path]: errorText(e) } },
    );
  }
}

/**
 * Resolves the target root (and project mappings for Deployment servers), then lists the root. While
 * a Deployment server connects, the tree cached in an earlier session shows at once; once connected,
 * its folders are read again and replaced in place (a different root drops it).
 */
export function ensureRoot(targetLike: RemoteHostLike, force = false): Promise<void> {
  const target = toRemoteHostTarget(targetLike);
  const key = connectionKey(target);
  const running = connecting.get(key);
  // A cached tree's running connection reads everything again anyway: join it.
  if (running && (!force || tree(target.id).cached)) return running;
  let resolveReady!: () => void;
  const ready = { promise: new Promise<void>((resolve) => (resolveReady = resolve)), resolve: resolveReady };
  rootReady.set(key, ready);
  const run = connect(target, force, resolveReady).finally(() => {
    if (connecting.get(key) === run) {
      connecting.delete(key);
      if (rootReady.get(key) === ready) rootReady.delete(key);
    }
  });
  connecting.set(key, run);
  return run;
}

async function connect(target: RemoteHostTarget, force: boolean, onRootReady: () => void) {
  const source = sourceKey(target);
  if (tree(target.id).source !== source) patchTree(target.id, { ...EMPTY_TREE, source });
  const current = tree(target.id);
  if (current.root && !force && current.listings[current.root] && !current.cached) {
    onRootReady();
    return;
  }
  patchTree(target.id, { error: null });
  // Only Deployment servers keep a cached tree; a direct SSH target loads live.
  const seed =
    current.root || target.kind !== "deployment"
      ? Promise.resolve()
      : readCache(target.id, source).then((cache) => {
          const t = tree(target.id);
          if (cache && t.source === source && !t.root) patchTree(target.id, cachedState(cache));
        });
  try {
    const resolving: Promise<{ root: string; mappings: RemoteTreeState["mappings"] }> =
      current.root && !force && !current.cached
        ? Promise.resolve({ root: current.root, mappings: current.mappings })
        : target.kind === "deployment"
          ? withSsh(targetSecretKey(target), () => call(commands.deployServerRoot(target.server.id)))
          : withSsh(targetSecretKey(target), () =>
              call(
                commands.remoteResolveRoot(
                  targetConnection(target),
                  useDeployment.getState().customRoots[target.id] ?? "~",
                ),
              ),
            ).then((root) => ({ root, mappings: [] }));
    const [resolved] = await Promise.all([resolving, seed]);
    if (tree(target.id).source !== source) return;
    const shown = tree(target.id);
    if (shown.cached && shown.root !== resolved.root) {
      // The server's root moved since the cache was saved: start over from the live root.
      patchTree(target.id, { ...EMPTY_TREE, source, ...resolved });
      onRootReady();
      await readFolder(target, resolved.root);
      return;
    }
    patchTree(target.id, resolved);
    onRootReady();
    if (!shown.cached) {
      await readFolder(target, resolved.root);
      return;
    }
    await loadFolders(target, Object.keys(shown.listings));
    const after = tree(target.id);
    if (after.source === source && !after.error) patchTree(target.id, { cached: null });
  } catch (e) {
    await seed;
    onRootReady();
    if (tree(target.id).source !== source) return;
    patchTree(target.id, { error: errorText(e) });
  }
}

/** Changes the root folder shown for a direct SSH target and reloads its listing. */
export async function navigateRoot(targetLike: RemoteHostLike, nextPath: string) {
  const target = toRemoteHostTarget(targetLike);
  const trimmed = nextPath.trim() || "~";
  setCustomRoot(target.id, trimmed);
  await ensureRoot(target, true);
}

/** Reloads the root and the expanded folders. */
export async function refreshAll(targetLike: RemoteHostLike) {
  const target = toRemoteHostTarget(targetLike);
  const t = tree(target.id);
  if (!t.root || t.source !== sourceKey(target) || t.cached) return ensureRoot(target, true);
  // Read again in place: the rows stay while each folder's new listing replaces its old one.
  // A collapsed folder is read when it is expanded, so its old listing goes.
  const shown = Object.entries(t.listings).filter(([path]) => path === t.root || t.expanded.has(path));
  patchTree(target.id, { listings: Object.fromEntries(shown), error: null, folderErrors: {} });
  await loadFolder(target, t.root);
  await Promise.all([...t.expanded].map((p) => loadFolder(target, p)));
}

export async function openRemote(targetLike: RemoteHostLike, entry: RemoteEntry) {
  const target = toRemoteHostTarget(targetLike);
  if (!(await whenLive(target))) return;
  try {
    const local = await withSsh(targetSecretKey(target), () =>
      call(commands.remoteOpen(targetConnection(target), entry.path)),
    );
    await editorService().openFile(local, { focus: true });
  } catch (e) {
    fail(`Cannot open ${entry.name}`, e);
  }
}

/** Reads a Remote Host file into memory up to `maxBytes` without touching the edit cache. */
export async function readRemoteFile(
  serverId: string,
  remotePath: string,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const target = resolveRemoteHostTarget(
    workflowSettings().deployment,
    workflowSettings().ssh.configs,
    serverId,
    useDeployment.getState().irohHosts,
  );
  if (!target) return null;
  try {
    const b64 = await withSsh(
      targetSecretKey(target),
      () => call(commands.remoteReadBytes(targetConnection(target), remotePath, maxBytes)),
      { cancelOnDismiss: true },
    );
    return fromBase64(b64);
  } catch (err) {
    if (isCancelled(err)) throw err;
    return null;
  }
}

export async function newFolder(targetLike: RemoteHostLike, parent: string) {
  const target = toRemoteHostTarget(targetLike);
  if (isCached(target)) return;
  const name = await promptInput({
    title: "New Folder",
    label: "Name:",
    validate: (v) => (!v.trim() ? "Enter a name" : /\//.test(v) ? "A name cannot contain “/”" : null),
  });
  if (!name) return;
  try {
    await withSsh(targetSecretKey(target), () =>
      call(commands.remoteMkdir(targetConnection(target), joinRemote(parent, name))),
    );
    patchTree(target.id, (t) => ({ expanded: new Set([...t.expanded, parent]) }));
    await loadFolder(target, parent);
  } catch (e) {
    fail("Cannot create folder", e);
  }
}

export async function renameEntry(targetLike: RemoteHostLike, entry: RemoteEntry) {
  const target = toRemoteHostTarget(targetLike);
  if (isCached(target)) return;
  const name = await promptInput({
    title: "Rename",
    label: "New name:",
    initial: entry.name,
    validate: (v) => (!v.trim() ? "Enter a name" : /\//.test(v) ? "A name cannot contain “/”" : null),
  });
  if (!name || name === entry.name) return;
  const parent = remoteParent(entry.path);
  try {
    await withSsh(targetSecretKey(target), () =>
      call(commands.remoteRename(targetConnection(target), entry.path, joinRemote(parent, name))),
    );
    await loadFolder(target, parent);
  } catch (e) {
    fail(`Cannot rename ${entry.name}`, e);
  }
}

export async function deleteEntries(targetLike: RemoteHostLike, entries: RemoteEntry[]) {
  if (!entries.length || isCached(targetLike)) return;
  const target = toRemoteHostTarget(targetLike);
  const ok = await confirm({
    title: "Delete",
    message: txTemplate(
      entries.length === 1
        ? entries[0]!.isDir
          ? `Delete folder “${entries[0]!.path}” from the server?`
          : `Delete file “${entries[0]!.path}” from the server?`
        : `Delete ${entries.length} items from the server?`,
    ),
    ok: "Delete",
    icon: "warning",
  });
  if (!ok) return;
  const parents = new Set<string>();
  for (const entry of entries) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- each delete reports its own failure and SSH remedies can prompt interactively; parents is shared state collected in entry order.
      await withSsh(targetSecretKey(target), () => call(commands.remoteDelete(targetConnection(target), entry.path)));
      parents.add(remoteParent(entry.path));
    } catch (e) {
      fail(`Cannot delete ${entry.name}`, e);
    }
  }
  await Promise.all([...parents].map((p) => loadFolder(target, p)));
}

/** Downloads mapped entries to their local paths; unmapped ones are reported. */
export async function downloadToProject(server: DeploymentServerValid, entries: RemoteEntry[]) {
  const projectRoot = useProject.getState().project?.root;
  if (!projectRoot) return;
  await ensureRoot(server, true);
  const { root, mappings } = tree(server.id);
  if (!root || tree(server.id).error) return;
  const locals: string[] = [];
  const unmapped: string[] = [];
  for (const e of entries) {
    const local = localPathForRemote(e.path, mappings);
    if (local) locals.push(local);
    else unmapped.push(remoteName(e.path));
  }
  if (unmapped.length)
    notifications().notify({
      level: "warning",
      title: "Not mapped to a project path",
      body: unmapped.join(", "),
      group: "tools",
      key: "deployment.unmapped",
    });
  if (locals.length) await downloadPaths(server, locals);
}

/** The local path the mappings of `server` give the remote `path`; null (reported) when unmapped. */
async function mappedLocalPath(server: DeploymentServerValid, path: string): Promise<string | null> {
  await ensureRoot(server);
  const { root, mappings } = tree(server.id);
  if (!root || tree(server.id).error) return null;
  const local = localPathForRemote(path, mappings);
  if (!local)
    notifications().notify({
      level: "warning",
      title: "Not mapped to a project path",
      body: remoteName(path),
      group: "tools",
      key: "deployment.unmapped",
    });
  return local;
}

/** Sync with Local…: compares the remote `path` with the local folder or file its mapping gives. */
export async function syncWithLocal(server: DeploymentServerValid, path: string) {
  const local = await mappedLocalPath(server, path);
  if (local) await openComparison(server, [local]);
}

/** Compare with Local Version: the remote file `path` and its mapped local file in the diff viewer. */
export async function compareWithLocal(server: DeploymentServerValid, path: string) {
  const local = await mappedLocalPath(server, path);
  if (!local) return;
  const size = Object.values(tree(server.id).listings)
    .flat()
    .find((e) => e.path === path)?.size;
  await compareRemoteFile(server, local, { path, size: size ?? 0 });
}

/** Download to…: the entries into a chosen local folder (the Project view's selected folder, or
 *  the project root, preselected), without the server path above them. */
export async function downloadTo(targetLike: RemoteHostLike, entries: RemoteEntry[]) {
  if (!entries.length || !(await whenLive(targetLike))) return;
  const target = await choosePath({
    directory: true,
    title: tx("Download to"),
    defaultPath: (await defaultDownloadFolder()) ?? undefined,
  });
  if (typeof target !== "string") return;
  await downloadRemoteInto(
    targetLike,
    entries.map((e) => e.path),
    target,
  );
}

async function defaultDownloadFolder(): Promise<string | null> {
  const selected = projectViewSelection()[0];
  if (selected) {
    const kind = await call(commands.fsEntryKind(selected)).catch(() => null);
    if (kind === "dir") return selected;
    if (kind === "file") return selected.replace(/[\\/][^\\/]*$/, "");
  }
  return useProject.getState().project?.root ?? null;
}

export const copyRemotePath = (entry: RemoteEntry) => void copyText(entry.path);

/** Ad-hoc uploads deliberately do not consult project mappings or deployment exclusions. */
export async function uploadLocalInto(targetLike: RemoteHostLike, paths: string[], targetDir: string) {
  if (!paths.length || isCached(targetLike)) return;
  const target = toRemoteHostTarget(targetLike);
  const connection = targetConnection(target);
  const source = sourceKey(target);
  let started = false;
  try {
    const entries = await withSsh(targetSecretKey(target), () => call(commands.remoteList(connection, targetDir)));
    const names = new Set(
      paths.map((path) =>
        path
          .replace(/[\\/]+$/, "")
          .split(/[\\/]/)
          .pop(),
      ),
    );
    const count = entries.filter((entry) => names.has(entry.name)).length;
    const replace = count > 0;
    if (
      replace &&
      !(await confirm({
        title: "Replace Existing Files?",
        message:
          count === 1
            ? tx("An item with the same name already exists in {path}. Replace files and merge folders?").replace(
                "{path}",
                targetDir,
              )
            : tx("{count} items already exist in {path}. Replace files and merge folders?")
                .replace("{count}", String(count))
                .replace("{path}", targetDir),
        ok: "Replace",
        icon: "warning",
      }))
    )
      return;
    const request = nextRequestId();
    started = true;
    const report = await withSsh(targetSecretKey(target), () =>
      call(commands.remoteUploadInto(connection, paths, targetDir, replace, request)),
    );
    showReport(report, "upload", targetLike);
  } catch (error) {
    if (!isCancelled(error)) fail("Cannot upload files", error);
  } finally {
    if (started && tree(target.id).source === source) {
      const expanded = [...tree(target.id).expanded].filter((path) =>
        path.startsWith(`${targetDir.replace(/\/$/, "")}/`),
      );
      await Promise.all([targetDir, ...expanded].map((path) => loadFolder(target, path)));
    }
  }
}

export async function chooseUploadFiles(targetLike: RemoteHostLike, targetDir: string) {
  const paths = await choosePaths({ directory: false, title: tx("Upload Files") });
  await uploadLocalInto(targetLike, paths, targetDir);
}

export async function chooseUploadFolder(targetLike: RemoteHostLike, targetDir: string) {
  const path = await choosePath({ directory: true, title: tx("Upload Folder") });
  if (path) await uploadLocalInto(targetLike, [path], targetDir);
}
