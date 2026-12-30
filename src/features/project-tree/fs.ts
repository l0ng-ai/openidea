/**
 * File system access for the project view. Uses the backend in the desktop
 * app; plain-browser development (and tests) use an in-memory file system.
 */
import { Channel } from "@tauri-apps/api/core";
import type { CopyProgress, FileEntry, FileMove, IdeError } from "@/bindings";
import { assetMetadata, creatorProject } from "@/platform/assetMetadata";
import { notifyFileOperation } from "@/platform/fileOps";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { toBase64 } from "@/platform/base64";
import { call, commands, emitLocalIdeEvent, isTauri, IpcError, nextRequestId } from "@/platform/ipc";
import { hostSupports } from "@/platform/hostCommands";
import { isRemoteWindow } from "@/platform/remote";
import { invokeLocal } from "@/platform/tauriCore";
import { tx } from "@/platform/i18n";
import { upsertTask } from "@/workbench/tasks";
import { isInside, joinPath, nameOf, parentOf } from "./paths";

export interface ProjectFs {
  readDir(path: string): Promise<FileEntry[]>;
  createFile(path: string): Promise<void>;
  /** Creates `path` with `data`; fails when it exists. */
  createFileBytes(path: string, data: Uint8Array): Promise<void>;
  createDir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /**
   * Moves to the Trash (`permanently`: deletes) and returns a restore function reporting skipped
   * paths. Without a Trash the item stays and the error is `trashUnavailable`.
   */
  delete(path: string, permanently?: boolean): Promise<() => Promise<string[]>>;
  copy(from: string, to: string): Promise<void>;
  /**
   * Copies files and folders together: Java files copied within the project get the package of their
   * new folder. Resolves why each one could not be copied, in order. `task` shows the progress and
   * can cancel, which leaves nothing of the one being copied.
   */
  copyAll(copies: FileMove[], task?: FileTask): Promise<(IdeError | null)[]>;
  /** Whether both paths, on the project's machine, reach the same file; rejects when either is missing. */
  sameFile(a: string, b: string): Promise<boolean>;
  importLocal(from: string, to: string, task?: FileTask): Promise<string[]>;
  /**
   * Reload from Disk: reports what changed at or below `paths` without the file watcher seeing it,
   * so the index and the language servers catch up.
   */
  refresh(paths: string[]): Promise<void>;
}

async function copyEach(fs: ProjectFs, copies: FileMove[], task?: FileTask): Promise<(IdeError | null)[]> {
  const failed: (IdeError | null)[] = [];
  for (const { from, to } of copies) {
    try {
      task?.start(from);
      // oxlint-disable-next-line no-await-in-loop -- files are copied in order
      await fs.copy(from, to);
      failed.push(null);
    } catch (e) {
      failed.push(
        e instanceof IpcError
          ? { kind: e.kind, message: e.message, data: e.data }
          : { kind: "internal", message: String(e) },
      );
    }
  }
  return failed;
}

export const tauriFs: ProjectFs = {
  readDir: (path) => call(commands.fsReadDir(path)),
  createFile: async (path) => {
    await call(commands.fsCreateFile(path));
    notifyFileOperation({ kind: "created", paths: [path] });
  },
  createFileBytes: async (path, data) => {
    await call(commands.fsCreateFileBytes(path, toBase64(data)));
    notifyFileOperation({ kind: "created", paths: [path] });
  },
  createDir: async (path) => void (await call(commands.fsCreateDir(path))),
  rename: async (from, to) => void (await call(commands.fsRename(from, to))),
  delete: async (path, permanently) => {
    const undo = await call(commands.fsDeleteWithUndo(path, permanently ?? null));
    const project = useProject.getState().project;
    const metadata = creatorProject(project) && assetMetadata(project);
    const asset = ipcPath(path).replace(/\/$/, "");
    if (metadata && isInside(asset, metadata.assets)) {
      // A skipped snapshot still identifies the paths removed by this operation.
      const sidecar = asset + metadata.suffix;
      const removed = undo.files.some((file) => file.path === sidecar) || undo.skipped.includes(sidecar);
      notifyFileOperation({ kind: "deleted", paths: [path], deletedSidecars: removed ? [sidecar] : [] });
    } else notifyFileOperation({ kind: "deleted", paths: [path] });
    return async () => {
      const skipped = await call(commands.fsUndoDelete(undo));
      // Not everything is watched, and a "created" operation would offer the file to version control again.
      if (!skipped.includes(path)) emitLocalIdeEvent({ type: "fsChanged", created: [path], modified: [], removed: [] });
      return skipped;
    };
  },
  copy: async (from, to) => {
    await call(commands.fsCopy(from, to));
    notifyFileOperation({ kind: "created", paths: [to] });
  },
  copyAll: async (copies, task) => {
    // A remote host built before `refactor_copy_files` copies the files as they are.
    if (!hostSupports("refactor_copy_files")) return copyEach(tauriFs, copies, task);
    const request = task?.start(copies[0]!.from, copies.length) ?? nextRequestId();
    const progress = new Channel<CopyProgress>();
    progress.onmessage = (p) => task?.progress(p.path, p.total ? p.done / p.total : null);
    let failed: (IdeError | null)[];
    try {
      failed = await call(commands.refactorCopyFiles(copies, request, progress));
    } catch (error) {
      // The desktop advertises its own command list. Only a missing method guarantees nothing ran.
      if (
        error instanceof IpcError &&
        (error.kind === "protocol" || error.kind === "unavailable") &&
        error.message.includes("command refactor_copy_files is not available remotely")
      )
        return copyEach(tauriFs, copies);
      throw error;
    }
    for (const [i, { to }] of copies.entries()) if (!failed[i]) notifyFileOperation({ kind: "created", paths: [to] });
    return failed;
  },
  sameFile: (a, b) => call(commands.fsSameFile(a, b)),
  // A remote host built before `fs_refresh` re-reads the listings only.
  refresh: async (paths) => {
    if (hostSupports("fs_refresh")) await call(commands.fsRefresh(paths));
  },
  importLocal: async (from, to, task) => {
    if (!isRemoteWindow()) {
      const [error] = await tauriFs.copyAll([{ from, to }], task);
      if (error) throw new IpcError(error);
      return [];
    }
    const batch = task ?? beginLocalImport();
    try {
      const request = batch.start(from);
      const skipped = await call(commands.remoteImportLocal(from, to, request));
      notifyFileOperation({ kind: "created", paths: [to] });
      return skipped;
    } finally {
      if (!task) batch.finish();
    }
  },
};

/** The background task of a copy, upload or delete of one or more paths. */
export interface FileTask {
  readonly cancelled: boolean;
  /**
   * Moves on to `path`, or to `count` paths from it on in one request, and returns the id the
   * request runs under; throws once cancelled.
   */
  start(path: string, count?: number): number;
  /** The item being worked on, and how much of the current request is done (null: unknown). */
  progress(message: string, fraction: number | null): void;
  finish(): void;
}

/** Shorter work never reaches the status bar. */
const SHOW_DELAY_MS = 500;

/**
 * One task spans all `total` paths; cancellation also stops paths not started yet. `cancel` stops
 * the running request; without it the current path is finished, so a single one can't be cancelled.
 */
function beginFileTask(
  id: string,
  title: string,
  total: number | null,
  cancel: ((request: number) => void) | null,
  delay = 0,
): FileTask {
  let cancelled = false;
  let request = nextRequestId();
  let started = 0;
  let current = 0;
  const task = {
    id: `${id}-${request}`,
    title,
    message: null as string | null,
    fraction: null as number | null,
    ...(cancel || total !== 1
      ? {
          cancel: () => {
            cancelled = true;
            cancel?.(request);
          },
        }
      : { uncancellable: tx("This task can't be cancelled") }),
  };
  let shown = delay === 0;
  const show = () => {
    // A question asked before the first path is no work yet.
    if (shown && (started || !delay)) upsertTask({ ...task, done: false });
  };
  const timer = shown
    ? undefined
    : setTimeout(() => {
        shown = true;
        show();
      }, delay);
  show();
  return {
    get cancelled() {
      return cancelled;
    },
    start(path, count = 1) {
      if (cancelled) throw new IpcError({ kind: "cancelled", message: "Cancelled" });
      request = nextRequestId();
      task.message = nameOf(path);
      if (total !== null && total > 1) task.fraction = started / total;
      started += count;
      current = count;
      show();
      return request;
    },
    progress(message, fraction) {
      if (cancelled) return;
      task.message = message;
      task.fraction = fraction === null || total === null ? null : (started - current + current * fraction) / total;
      show();
    },
    finish() {
      clearTimeout(timer);
      if (shown) upsertTask({ ...task, done: true });
    },
  };
}

/** Uploads from this machine to the remote host. */
export function beginLocalImport(): FileTask {
  return beginFileTask("file-import", tx("Uploading files"), null, (request) => {
    void invokeLocal("cancel_request", { id: request }).catch(() => {});
  });
}

/** Copies of `total` paths on the project's machine. */
export function beginCopy(total: number): FileTask {
  return beginFileTask(
    "file-copy",
    tx("Copying files"),
    total,
    (request) => void commands.cancelRequest(request).catch(() => {}),
    SHOW_DELAY_MS,
  );
}

/** A delete of `total` paths. Cancelling lets the item being deleted finish. */
export function beginDelete(total: number): FileTask {
  return beginFileTask("file-delete", tx("Deleting files"), total, null, SHOW_DELAY_MS);
}

type MemNode = { kind: "file"; size: number } | { kind: "dir" } | { kind: "symlink"; target: string };

/** What a link resolves to (the loop in `resolve` never stops on a link). */
type ResolvedNode = Exclude<MemNode, { kind: "symlink" }>;

const err = (kind: "notFound" | "alreadyExists" | "invalidInput", message: string) => new IpcError({ kind, message });

/** Created once: building a collator costs more than sorting a small folder with it. */
const naturalOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The tree's own notion (see `isDirEntry`): a folder, or a link to one. */
const isFolder = (e: FileEntry) => e.kind === "dir" || (e.kind === "symlink" && e.size === 0);

/** Minimal in-memory file system with the backend's semantics (no overwrite, folders first). */
export class MemoryFs implements ProjectFs {
  readonly nodes = new Map<string, MemNode>();
  ignored = new Set<string>();
  /** Called after every mutation with the changed paths (simulates the watcher). */
  onChange?: (e: { created: string[]; modified: string[]; removed: string[] }) => void;

  constructor(files: Record<string, string | null> = {}, root = "/", links: Record<string, string> = {}) {
    this.nodes.set(root, { kind: "dir" });
    for (const [path, content] of Object.entries(files)) {
      if (content === null) this.mkdirp(path);
      else {
        this.mkdirp(parentOf(path));
        this.nodes.set(path, { kind: "file", size: content.length });
      }
    }
    for (const [path, target] of Object.entries(links)) {
      this.mkdirp(parentOf(path));
      this.nodes.set(path, { kind: "symlink", target });
    }
  }

  private mkdirp(path: string) {
    for (let p = path; p && !this.nodes.has(p); p = parentOf(p)) {
      this.nodes.set(p, { kind: "dir" });
      if (p === "/") break;
    }
  }

  private childrenOf(dir: string) {
    return [...this.nodes.keys()].filter((p) => p !== dir && parentOf(p) === dir);
  }

  /** Follows symlinks (bounded, so a link cycle errors instead of hanging). */
  private resolve(path: string): { path: string; node: ResolvedNode | undefined } {
    let p = path;
    let n = this.nodes.get(p);
    for (let hops = 0; n?.kind === "symlink"; hops++) {
      if (hops > 16) throw err("invalidInput", `${path} is a symlink loop`);
      p = n.target;
      n = this.nodes.get(p);
    }
    // The loop only exits on a non-link entry (or a missing one).
    return { path: p, node: n as ResolvedNode | undefined };
  }

  async readDir(at: string): Promise<FileEntry[]> {
    // Like the backend, listing a symlink to a folder lists through the link.
    const { path, node } = this.resolve(at);
    if (!node) throw err("notFound", `${path} not found`);
    if (node.kind !== "dir") throw err("invalidInput", `${at} is not a directory`);
    // A child is excluded when its folder is, or when it is itself an excluded path.
    const inExcluded = [...this.ignored].some((i) => path === i || isInside(path, i));
    return (
      this.childrenOf(path)
        .map((p) => {
          const c = this.nodes.get(p)!;
          const name = nameOf(p);
          const excluded = inExcluded || this.ignored.has(p);
          if (c.kind === "symlink") {
            const t = this.resolve(p);
            return {
              name,
              path: p,
              kind: "symlink",
              // A link to a folder has size 0; a dangling one the link's own length (the backend's `symlink_metadata`).
              size: t.node ? (t.node.kind === "dir" ? 0 : t.node.size) : c.target.length,
              ...(t.node && { targetKind: t.node.kind === "dir" ? "dir" : "file" }),
              mtimeMs: 0,
              ignored: excluded,
              excluded,
              hidden: name.startsWith("."),
            } satisfies FileEntry;
          }
          return {
            name,
            path: p,
            kind: c.kind,
            size: c.kind === "file" ? c.size : 0,
            mtimeMs: 0,
            ignored: excluded,
            excluded,
            hidden: name.startsWith("."),
          } satisfies FileEntry;
        })
        // Folders first, counting a link to a folder as a folder (the backend's ordering).
        .sort((a, b) => Number(isFolder(b)) - Number(isFolder(a)) || naturalOrder.compare(a.name, b.name))
    );
  }

  private emit(e: Partial<{ created: string[]; modified: string[]; removed: string[] }>) {
    this.onChange?.({ created: e.created ?? [], modified: e.modified ?? [], removed: e.removed ?? [] });
  }

  async createFile(path: string) {
    if (this.nodes.has(path)) throw err("alreadyExists", `${path} already exists`);
    this.mkdirp(parentOf(path));
    this.nodes.set(path, { kind: "file", size: 0 });
    this.emit({ created: [path] });
  }

  async createFileBytes(path: string, data: Uint8Array) {
    if (this.nodes.has(path)) throw err("alreadyExists", `${path} already exists`);
    this.mkdirp(parentOf(path));
    this.nodes.set(path, { kind: "file", size: data.length });
    this.emit({ created: [path] });
  }

  async createDir(path: string) {
    if (this.nodes.has(path)) throw err("alreadyExists", `${path} already exists`);
    this.mkdirp(path);
    this.emit({ created: [path] });
  }

  async rename(from: string, to: string) {
    if (!this.nodes.has(from)) throw err("notFound", `${from} not found`);
    if (this.nodes.has(to) && from.toLowerCase() !== to.toLowerCase())
      throw err("alreadyExists", `${to} already exists`);
    if (isInside(to, from)) throw err("invalidInput", "cannot move a folder into itself");
    for (const p of [...this.nodes.keys()]) {
      if (p !== from && !isInside(p, from)) continue;
      const n = this.nodes.get(p)!;
      this.nodes.delete(p);
      this.nodes.set(to + p.slice(from.length), n);
    }
    this.emit({ created: [to], removed: [from] });
  }

  async delete(path: string) {
    if (!this.nodes.has(path)) throw err("notFound", `${path} not found`);
    const deleted = [...this.nodes].filter(([p]) => p === path || isInside(p, path));
    for (const [p] of deleted) this.nodes.delete(p);
    this.emit({ removed: [path] });
    return async () => {
      if (this.nodes.has(path)) return [path];
      this.mkdirp(parentOf(path));
      for (const [p, node] of deleted) this.nodes.set(p, node);
      this.emit({ created: deleted.map(([p]) => p) });
      return [];
    };
  }

  async copy(from: string, to: string) {
    if (!this.nodes.has(from)) throw err("notFound", `${from} not found`);
    if (this.nodes.has(to)) throw err("alreadyExists", `${to} already exists`);
    for (const p of [...this.nodes.keys()]) {
      if (p !== from && !isInside(p, from)) continue;
      this.nodes.set(to + p.slice(from.length), { ...this.nodes.get(p)! });
    }
    this.emit({ created: [to] });
  }

  copyAll(copies: FileMove[]) {
    return copyEach(this, copies);
  }

  /** Changes are reported as they happen: nothing is ever missed. */
  async refresh(_paths: string[]) {}

  async sameFile(a: string, b: string) {
    const [x, y] = [this.resolve(a), this.resolve(b)];
    if (!x.node) throw err("notFound", `${a} not found`);
    if (!y.node) throw err("notFound", `${b} not found`);
    return x.path === y.path;
  }

  async importLocal(from: string, to: string): Promise<string[]> {
    await this.copy(from, to);
    return [];
  }
}

/** Sample project for plain-browser development (matches the design mock). */
export function sampleFs(root: string): MemoryFs {
  const f = (rel: string, content: string | null = "") => [joinPath(root, rel), content] as const;
  const fs = new MemoryFs(
    Object.fromEntries([
      f("src/main/kotlin/com/acme/orders/model/Order.kt"),
      f("src/main/kotlin/com/acme/orders/model/OrderStatus.kt"),
      f("src/main/kotlin/com/acme/orders/service/OrderService.kt"),
      f("src/main/kotlin/com/acme/orders/OrderController.kt"),
      f("src/main/kotlin/com/acme/orders/OrderDto.kt"),
      f("src/main/kotlin/com/acme/orders/PageRequest.kt"),
      f("src/main/kotlin/com/acme/orders/OrderApplication.kt"),
      f("src/main/resources/application.yml"),
      f("src/main/resources/logo.png"),
      f("src/test/kotlin/com/acme/orders/OrderControllerTest.kt"),
      f("build", null),
      f("build/classes/Main.class"),
      f(".git/HEAD"),
      f(".gitignore"),
      f("build.gradle.kts"),
      f("settings.gradle.kts"),
      f("README.md"),
      f(
        "App.tsx",
        `export function App() {
  return (
    <div>
      <b>x</b>
    </div>
  );
}
`,
      ),
      ...Array.from({ length: 10_000 }, (_, i) => f(`generated/item${i + 1}.json`)),
    ]),
    root,
  );
  fs.ignored.add(joinPath(root, "build"));
  fs.ignored.add(joinPath(root, "generated"));
  return fs;
}

let current: ProjectFs = tauriFs;
let sampleRoot: string | null = null;

/** The file system for `root` (the backend, or a sample in plain-browser mode). */
export function projectFs(root: string): ProjectFs {
  if (isTauri()) return tauriFs;
  if (sampleRoot !== root) {
    sampleRoot = root;
    const fs = sampleFs(root);
    fs.onChange = (e) => queueMicrotask(() => emitLocalIdeEvent({ type: "fsChanged", ...e }));
    current = fs;
  }
  return current;
}

/** Tests: force a file system implementation. */
export function setProjectFsForTests(fs: ProjectFs | null, root: string | null = null) {
  current = fs ?? tauriFs;
  sampleRoot = fs ? root : null;
}
