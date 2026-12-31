/**
 * Project icons in the title bar, Welcome screen and recent project lists. Check `.openidea/`
 * (Change Project Icon… writes there), then IntelliJ's `.idea/`, then images in the project.
 * Custom icons prefer `icon_dark.*` in a dark theme and SVG before PNG. A remote project's
 * files are read and written over the connection of the window it is open in, and read over the phone
 * app's connections; everywhere else it shows the icon it had when last read.
 */
import { useEffect, useSyncExternalStore } from "react";
import { toBase64 } from "@/platform/base64";
import { readDesktopFile, writeDesktopBase64 } from "@/platform/desktopFiles";
import { hostSupports } from "@/platform/hostCommands";
import { call, callDesktop, commands, isErrorKind } from "@/platform/ipc";
import { parseRemoteLocation, remoteIconKey, remoteLocation, useRemote } from "@/platform/remote";
import { subscribeTheme } from "@/platform/themeWatch";

const FOLDERS = [".openidea", ".idea"];
export const PROJECT_ICON_EXTENSIONS = ["svg", "png"] as const;

/** `root/parts…`, with the separator `root` uses (a Windows path keeps its backslashes). */
function childPath(root: string, ...parts: string[]): string {
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return [root.replace(/[\\/]+$/, ""), ...parts].join(sep);
}

const dark = () => typeof document !== "undefined" && document.documentElement.dataset.theme === "dark";

/** How the icon of a project on another computer is read. */
export interface ProjectIconSource {
  /** The project's folder on that computer. */
  path: string;
  read: (path: string) => Promise<string>;
  detect?: (root: string) => Promise<string | null>;
  /** Identifies the connection: a read it failed is tried again on the next one. */
  connection: object;
}

let iconSource: (root: string) => ProjectIconSource | null = () => null;

/** The phone app reads icons over its own connections instead of a remote-development session. */
export function setProjectIconSource(source: typeof iconSource) {
  iconSource = source;
}

/** Where `root`'s files are: a folder of this computer or of a connected one; null for any other remote project. */
function projectFolder(root: string): { path: string; remote: Omit<ProjectIconSource, "path"> | null } | null {
  if (!parseRemoteLocation(root)) return { path: root, remote: null };
  const session = useRemote.getState().session;
  if (session && hostSupports("fs_read_image") && remoteLocation(session.target, session.root) === root)
    return {
      path: session.root,
      remote: {
        connection: session,
        read: (path) => call(commands.fsReadImage(path)),
        detect: hostSupports("project_detect_icon") ? (path) => call(commands.projectDetectIcon(path)) : undefined,
      },
    };
  const source = iconSource(root);
  return source && { path: source.path, remote: source };
}

/** The remote connections whose server can write an icon. */
const writable = new WeakSet<object>();

/**
 * Asks the server whether it can write an icon: a session lists this computer's commands, which an
 * older server may lack. An empty path names no file, so a server that has the command only fails.
 */
async function checkWritable(session: object): Promise<void> {
  if (!hostSupports("fs_replace_file_bytes") || !hostSupports("fs_delete")) return;
  await call(commands.fsReplaceFileBytes("", "")).catch((e: unknown) => {
    // Lacking the command is one of these, and so is a lost connection.
    if (!isErrorKind(e, "unavailable") && !isErrorKind(e, "protocol")) writable.add(session);
  });
}

/** Whether `root`'s icon can be changed from this window. */
export function canChangeProjectIcon(root: string): boolean {
  const folder = projectFolder(root);
  return !!folder && (!folder.remote || writable.has(useRemote.getState().session!));
}

/** The size limit of `fs_read_image` (64 MiB) as base64. */
const MAX_ICON_LENGTH = Math.ceil((64 * 1024 * 1024) / 3) * 4 + 100;

/** An image read on a remote host, which isn't trusted to answer with one: anything else could make the page load it. */
async function readRemoteIcon(path: string, read: ProjectIconSource["read"]): Promise<string | null> {
  const url = await read(path);
  return /^data:image\/(svg\+xml|png);base64,/.test(url) && url.length <= MAX_ICON_LENGTH ? url : null;
}

/** Icons are small; a larger image is not worth its share of localStorage. */
const MAX_SEEN_LENGTH = 200_000;

function rememberIcon(root: string, url: string | null) {
  try {
    if (url && url.length <= MAX_SEEN_LENGTH) localStorage.setItem(remoteIconKey(root), url);
    else localStorage.removeItem(remoteIconKey(root));
  } catch {
    // Storage is full: the project keeps its initials while it is not open.
  }
}

/** The files that may hold `root`'s icon, most preferred first. */
export function projectIconCandidates(root: string, darkTheme: boolean): string[] {
  const names = PROJECT_ICON_EXTENSIONS.flatMap((ext) => [...(darkTheme ? [`icon_dark.${ext}`] : []), `icon.${ext}`]);
  return FOLDERS.flatMap((folder) => names.map((name) => childPath(root, folder, name)));
}

/** Per `root|theme`: only a custom icon has a path for Reset Project Icon. */
const icons = new Map<string, { url?: string; path?: string }>();
/** The connection an icon could not be read over, per key of {@link icons}. */
const failed = new Map<string, object>();
const listeners = new Set<() => void>();
let version = 0;

function emit() {
  version++;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const offTheme = subscribeTheme(listener);
  return () => {
    listeners.delete(listener);
    offTheme();
  };
}

async function load(root: string, darkTheme: boolean, key: string) {
  const folder = projectFolder(root);
  if (!folder) return;
  const pending = {};
  icons.set(key, pending);
  const { remote } = folder;
  let unreadable = false;
  const missing = (e: unknown) => {
    unreadable ||= !isErrorKind(e, "notFound");
    return null;
  };
  for (const path of projectIconCandidates(folder.path, darkTheme)) {
    // oxlint-disable-next-line no-await-in-loop -- candidates are ordered by preference; the first readable icon wins
    const url = await (
      remote ? readRemoteIcon(path, remote.read) : callDesktop<string>("fs_read_image", { path })
    ).catch(missing);
    if (icons.get(key) !== pending) return;
    if (url) {
      if (remote) rememberIcon(root, url);
      icons.set(key, { url, path });
      emit();
      return;
    }
  }
  const detected = remote
    ? await remote.detect?.(folder.path).catch(missing)
    : await callDesktop<string | null>("project_detect_icon", { root: folder.path }).catch(missing);
  // Change Project Icon… may have replaced the result while detection was running.
  if (icons.get(key) !== pending) return;
  const url =
    typeof detected === "string" &&
    /^data:image\/(svg\+xml|png|x-icon|webp|gif|jpeg);base64,/.test(detected) &&
    detected.length <= MAX_ICON_LENGTH
      ? detected
      : undefined;
  // A lost connection says nothing about the icon: keep the one seen last.
  if (remote && unreadable && !url) failed.set(key, remote.connection);
  else if (remote) rememberIcon(root, url ?? null);
  icons.set(key, { url });
  emit();
}

/** `root`'s icon if it has one (a data URL), else null; loads on first use. */
export function useProjectIcon(root: string | null | undefined): string | null {
  const revision = useSyncExternalStore(subscribe, () => version);
  const session = useRemote((s) => s.session);
  const folder = root ? projectFolder(root) : null;
  const reachable = folder !== null;
  const key = `${root}|${dark() ? "dark" : "light"}`;
  const known = reachable ? icons.get(key) : null;
  // Not looked up yet, or dropped by a change: (re)load it.
  const retry = !!folder?.remote && failed.has(key) && failed.get(key) !== folder.remote.connection;
  const unknown = reachable && (!icons.has(key) || retry);
  useEffect(() => {
    if (!unknown || (icons.has(key) && !failed.has(key))) return;
    failed.delete(key);
    void load(root!, key.endsWith("|dark"), key);
  }, [unknown, root, key, revision]);
  const remote = !!folder?.remote;
  useEffect(() => {
    if (remote && session) void checkWritable(session);
  }, [remote, session]);
  return known?.url ?? (root && parseRemoteLocation(root) ? localStorage.getItem(remoteIconKey(root)) : null);
}

/** Whether `root` shows an icon set by Change Project Icon… (which Reset Project Icon removes). */
export function hasCustomProjectIcon(root: string): boolean {
  const folder = projectFolder(root);
  if (!folder) return false;
  const own = childPath(folder.path, ".openidea", "");
  return [...icons].some(([key, icon]) => key.startsWith(`${root}|`) && !!icon.path?.startsWith(own));
}

/**
 * Change Project Icon…: copies `file` (SVG or PNG) to `.openidea/icon.<ext>` in `root`, replacing
 * the icon set there before; `null` removes it (Reset Project Icon).
 */
export async function setProjectIcon(root: string, file: string | null): Promise<void> {
  const ext = file?.toLowerCase().split(".").pop();
  if (file && !PROJECT_ICON_EXTENSIONS.includes(ext as (typeof PROJECT_ICON_EXTENSIONS)[number]))
    throw new Error("A project icon is an SVG or PNG image");
  const folder = projectFolder(root);
  if (!folder || !canChangeProjectIcon(root)) throw new Error("The project's icon can't be changed from this window");
  // Written before the old icons go: that can fail, and `file` can be one of them.
  const target = file && childPath(folder.path, ".openidea", `icon.${ext}`);
  if (target) {
    const picked = await readDesktopFile(file, Infinity);
    const data = toBase64(new Uint8Array(await picked!.arrayBuffer()));
    if (folder.remote) await call(commands.fsReplaceFileBytes(target, data));
    else await writeDesktopBase64(target, data);
  }
  await Promise.all(
    PROJECT_ICON_EXTENSIONS.flatMap((e) => [`icon.${e}`, `icon_dark.${e}`])
      .map((name) => childPath(folder.path, ".openidea", name))
      .filter((path) => path !== target)
      .map((path) =>
        (folder.remote
          ? call(commands.fsDelete(path, true))
          : callDesktop("fs_delete", { path, permanently: true })
        ).catch(() => undefined),
      ),
  );
  for (const key of [...icons.keys()]) if (key.startsWith(`${root}|`)) icons.delete(key);
  emit();
}
