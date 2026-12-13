/**
 * Opt-in file drag-and-drop delivery to sandboxed plugin web views and web tabs.
 * Accepts files from three sources without exposing host paths to the frame:
 *
 * 1. OpenIDEA Project view (`FILES_DRAG`, local or remote SSH/Iroh) and Commit
 *    Changes tree (`CHANGES_DRAG`);
 * 2. OpenIDEA Remote Host tool window (`REMOTE_FILES_DRAG`);
 * 3. Native OS drops (`registerFileDropHandler` + Tauri `onDragDropEvent`),
 *    including macOS cross-window `dragOutRemote` file-promise drops.
 */
import type { FileProbe } from "@/bindings";
import { isDraggingOut } from "@/platform/dragOut";
import { call, callDesktop, commands, isCancelled, isTauri } from "@/platform/ipc";
import { nativeDropPoint } from "@/platform/nativeDrop";
import { isRemoteWindow } from "@/platform/remote";
import { CHANGES_DRAG, FILES_DRAG, REMOTE_FILES_DRAG, registerDropTarget, type DragData } from "@/ui";
import { maybeRemoteHostService } from "@/workbench/contributions";
import { registerFileDropHandler } from "@/workbench/fileDrop";
import { pluginsBackend } from "../backend";

/** Maximum number of files delivered to a plugin web view in a single drop. */
export const MAX_DROPPED_FILES = 10;
/** Maximum size per dropped file (16 MiB) so drops stay bounded over IPC. */
export const MAX_DROPPED_FILE_BYTES = 16 * 1024 * 1024;
/** Hard cap on candidate paths inspected per drop (e.g., if many folders are dropped). */
const MAX_INSPECTED_PATHS = 50;
/** `fs_read_range` per-call cap (`ide_vfs::MAX_RANGE_LEN`, 1 MiB). */
const RANGE_CHUNK_SIZE = 1024 * 1024;
const RANGE_CONCURRENCY = 4;

export interface DroppedWebFile {
  name: string;
  data: Uint8Array;
}

/** True for Windows drive or UNC paths where `\` is a path separator (not a POSIX filename char). */
function isWindowsPath(path: string): boolean {
  return /^([A-Za-z]:[\\/]|\\\\)/.test(path);
}

function droppedFileName(path: string, remote = false): string {
  if (remote || !isWindowsPath(path)) {
    const trimmed = path.replace(/\/+$/, "");
    const idx = trimmed.lastIndexOf("/");
    return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  }
  const trimmed = path.replace(/[\\/]+$/, "");
  const name = trimmed.split(/[\\/]/).pop();
  return name || trimmed;
}

function extractDragFilePaths(data: DragData, remote = false): string[] {
  if (!data.paths) return [];
  return data.paths.filter((entry) => {
    if (entry.length === 0 || entry.endsWith("/")) return false;
    return remote || !isWindowsPath(entry) || !entry.endsWith("\\");
  });
}

function parseRemoteDragPayload(payload: string): { server: string; paths: string[] } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { server, paths } = parsed as { server?: unknown; paths?: unknown };
  if (typeof server !== "string" || !server || !Array.isArray(paths)) return null;
  const valid = paths.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0 && !entry.endsWith("/"),
  );
  return valid.length ? { server, paths: valid } : null;
}

/** True when CSS-pixel point `(x, y)` lies directly on a visible, unobscured iframe. */
function isPointOnFrame(frame: HTMLIFrameElement, x: number, y: number): boolean {
  if (!frame.isConnected) return false;
  const rect = frame.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return false;
  return document.elementFromPoint(x, y) === frame;
}

/**
 * True during in-IDE pointer-drag hover when `(x, y)` lies inside `frame`'s bounds and hits
 * either `frame` or its direct wrapper `wrap` (while `.dragging iframe { pointer-events: none }`
 * passes hits through to `wrap`), excluding sibling chrome such as corner action buttons.
 */
function isPointOverFrameHover(wrap: HTMLElement, frame: HTMLIFrameElement, x: number, y: number): boolean {
  if (!wrap.isConnected || !frame.isConnected) return false;
  const rect = frame.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return false;
  const hit = document.elementFromPoint(x, y);
  return hit === frame || hit === wrap;
}

function probeLocalFile(path: string): Promise<FileProbe> {
  return isRemoteWindow() ? callDesktop<FileProbe>("fs_probe", { path }) : call(commands.fsProbe(path));
}

async function readLocalDroppedFile(path: string, name = droppedFileName(path)): Promise<DroppedWebFile | null> {
  try {
    if (isTauri()) {
      const probe = await probeLocalFile(path);
      if (probe.size > MAX_DROPPED_FILE_BYTES) return null;
    }
    const data = await pluginsBackend().readFileBytes(path);
    if (data.byteLength > MAX_DROPPED_FILE_BYTES) return null;
    return { name, data };
  } catch {
    return null;
  }
}

async function readRemoteDroppedFile(path: string, name = droppedFileName(path, true)): Promise<DroppedWebFile | null> {
  try {
    const probe = await call(commands.fsProbe(path));
    if (probe.size > MAX_DROPPED_FILE_BYTES) return null;
    const total = probe.size;
    if (total === 0) return { name, data: new Uint8Array(0) };
    const offsets: number[] = [];
    for (let off = 0; off < total; off += RANGE_CHUNK_SIZE) offsets.push(off);
    const bytes = new Uint8Array(total);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(RANGE_CONCURRENCY, offsets.length) }, async () => {
      while (cursor < offsets.length) {
        const off = offsets[cursor++]!;
        const len = Math.min(RANGE_CHUNK_SIZE, total - off);
        // oxlint-disable-next-line no-await-in-loop -- bounded worker pool reading 1 MiB range chunks
        const { total: current, data } = await pluginsBackend().readFileRange(path, off, len);
        if (current !== total || data.byteLength !== len) {
          throw new Error(`${path} changed while reading`);
        }
        bytes.set(data, off);
      }
    });
    await Promise.all(workers);
    return { name, data: bytes };
  } catch {
    return null;
  }
}

function readProjectDroppedFile(path: string, name?: string): Promise<DroppedWebFile | null> {
  return isRemoteWindow() ? readRemoteDroppedFile(path, name) : readLocalDroppedFile(path, name);
}

async function collectDroppedFiles(
  paths: readonly string[],
  readOne: (path: string) => Promise<DroppedWebFile | null>,
): Promise<DroppedWebFile[]> {
  const out: DroppedWebFile[] = [];
  for (const path of paths.slice(0, MAX_INSPECTED_PATHS)) {
    if (out.length >= MAX_DROPPED_FILES) break;
    // oxlint-disable-next-line no-await-in-loop -- stops once MAX_DROPPED_FILES readable files are collected
    const file = await readOne(path);
    if (file) out.push(file);
  }
  return out;
}

async function readRemoteHostDroppedFiles(server: string, paths: readonly string[]): Promise<DroppedWebFile[]> {
  const service = maybeRemoteHostService();
  if (!service) return [];
  try {
    return await collectDroppedFiles(paths, async (remotePath) => {
      try {
        const data = await service.readRemoteFile(server, remotePath, MAX_DROPPED_FILE_BYTES);
        if (!data || data.byteLength > MAX_DROPPED_FILE_BYTES) return null;
        return { name: droppedFileName(remotePath, true), data };
      } catch (err) {
        if (isCancelled(err)) throw err;
        return null;
      }
    });
  } catch {
    return [];
  }
}

function prepareTransferPayload(files: readonly DroppedWebFile[]): {
  payload: DroppedWebFile[];
  transfer: Transferable[];
} {
  const seen = new Set<ArrayBufferLike>();
  const transfer: Transferable[] = [];
  const payload = files.map((file) => {
    const full = file.data.byteOffset === 0 && file.data.byteLength === file.data.buffer.byteLength;
    const data = full && !seen.has(file.data.buffer) ? file.data : file.data.slice();
    if (data.buffer instanceof ArrayBuffer) {
      seen.add(data.buffer);
      transfer.push(data.buffer);
    }
    return { name: file.name, data };
  });
  return { payload, transfer };
}

/**
 * Installs in-IDE pointer-drag and native OS file-drop handlers for an opted-in,
 * currently visible plugin `WebView`. Returns a disposer that tears down all
 * registrations and clears any active drag-over state.
 */
export function installWebViewFileDrop(
  wrap: HTMLElement,
  frame: HTMLIFrameElement,
  post: (message: object, transfer?: Transferable[]) => void,
): () => void {
  let disposed = false;
  let dragActive = false;

  const setDragActive = (active: boolean) => {
    if (dragActive === active) return;
    dragActive = active;
    post({ fileDragState: { active } });
  };

  const deliverFiles = (pending: Promise<DroppedWebFile[]>) => {
    void pending.then((files) => {
      if (disposed || !files.length) return;
      const { payload, transfer } = prepareTransferPayload(files);
      post({ fileDrop: payload }, transfer);
    });
  };

  // 1 & 2. In-IDE pointer drags: Project view (local/remote), Commit Changes, and Remote Host.
  const unregisterPointer = registerDropTarget(wrap, {
    accepts: (type) => type === FILES_DRAG || type === REMOTE_FILES_DRAG || type === CHANGES_DRAG,
    over: (data, x, y) => {
      const droppable =
        isPointOverFrameHover(wrap, frame, x, y) &&
        (data.type === REMOTE_FILES_DRAG
          ? parseRemoteDragPayload(data.payload) !== null
          : extractDragFilePaths(data, isRemoteWindow()).length > 0);
      setDragActive(droppable);
    },
    leave: () => setDragActive(false),
    drop: (data, x, y) => {
      setDragActive(false);
      // `beginDrag`'s cleanup restores iframe pointer events before `session.drop`, so require
      // the iframe itself to be the hit (never sibling corner buttons inside `wrap`).
      if (!isPointOnFrame(frame, x, y)) return;
      if (data.type === REMOTE_FILES_DRAG) {
        const parsed = parseRemoteDragPayload(data.payload);
        if (parsed) deliverFiles(readRemoteHostDroppedFiles(parsed.server, parsed.paths));
        return;
      }
      const paths = extractDragFilePaths(data, isRemoteWindow());
      if (paths.length) deliverFiles(collectDroppedFiles(paths, (p) => readProjectDroppedFile(p)));
    },
  });

  // 3. Native OS Finder / Explorer drops (and macOS cross-window file-promise drops).
  const unregisterOsDrop = registerFileDropHandler((paths, x, y) => {
    if (!isPointOnFrame(frame, x, y)) return false;
    setDragActive(false);
    deliverFiles(collectDroppedFiles(paths, (p) => readLocalDroppedFile(p)));
    return true;
  });

  let unlistenNative: (() => void) | undefined;
  if (isTauri()) {
    void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
      getCurrentWebview()
        .onDragDropEvent((event) => {
          if (disposed || isDraggingOut()) return;
          const p = event.payload;
          if (p.type === "enter" || p.type === "over") {
            const { x, y } = nativeDropPoint(p.position);
            setDragActive(isPointOnFrame(frame, x, y));
          } else {
            setDragActive(false);
          }
        })
        .then((u) => {
          if (disposed) u();
          else unlistenNative = u;
        }),
    );
  }

  return () => {
    disposed = true;
    setDragActive(false);
    unregisterPointer();
    unregisterOsDrop();
    unlistenNative?.();
  };
}
