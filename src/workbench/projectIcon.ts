/**
 * IDEA's custom project icon: an image in the project's config folder shown instead of the
 * coloured initials (title bar project widget, Welcome screen and recent project lists).
 * Read from `.openidea/` (Change Project Icon… writes there) and then from IntelliJ's `.idea/`,
 * `icon_dark.*` first in a dark theme; SVG before PNG. A remote project's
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
import type { DetectedProjectIcon } from "@/bindings";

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
  /** Detects an automatic icon on the remote host, when its server supports it. */
  detect: () => Promise<DetectedProjectIcon | null>;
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
        detect: async () => commands.projectDetectIcon(session.root),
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

/** Only an image data URL or a GitHub owner avatar may become an `<img src>`. */
function safeIconUrl(url: string): string | null {
  const data = /^data:image\/(svg\+xml|png|jpeg|gif|webp|ico);base64,/.test(url) && url.length <= MAX_ICON_LENGTH;
  const github = /^https:\/\/(?:www\.)?github\.com\/[A-Za-z0-9-]{1,39}\.png\?size=64$/.test(url);
  return data || github ? url : null;
}

/** An image read on a remote host, which isn't trusted to answer with one: anything else could make the page load it. */
async function readRemoteIcon(path: string, read: ProjectIconSource["read"]): Promise<string | null> {
  return safeIconUrl(await read(path));
}

/** An automatically detected icon from the local desktop or a remote host. */
async function detectIcon(folder: {
  path: string;
  remote: Omit<ProjectIconSource, "path"> | null;
}): Promise<DetectedProjectIcon | null> {
  const icon = folder.remote
    ? hostSupports("project_detect_icon")
      ? await folder.remote.detect().catch(() => null)
      : null
    : await callDesktop<DetectedProjectIcon | null>("project_detect_icon", { root: folder.path }).catch(() => null);
  return icon && safeIconUrl(icon.src) ? icon : null;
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

export interface ProjectIconInfo {
  /** `custom` (Change Project Icon…), `detected` (auto-detected), or `none`. */
  kind: "custom" | "detected" | "none";
  /** Where the icon came from: a custom file, an image in the project, or a GitHub avatar. */
  origin: "custom" | "file" | "github" | null;
  /** The custom file's path, the project-relative image path, or `owner/repo` for GitHub. */
  source: string | null;
  /** The exact `src` of the `<img>`, a data URL or GitHub avatar URL. */
  url: string | null;
  /** Whether the icon is hidden in favour of the project's coloured initials. */
  suppressed: boolean;
}

/** The files that may hold `root`'s icon, most preferred first. */
export function projectIconCandidates(root: string, darkTheme: boolean): string[] {
  const names = PROJECT_ICON_EXTENSIONS.flatMap((ext) => [...(darkTheme ? [`icon_dark.${ext}`] : []), `icon.${ext}`]);
  return FOLDERS.flatMap((folder) => names.map((name) => childPath(root, folder, name)));
}

/** Per `root|theme`: the resolved icon detail; `undefined` while it loads, `null` without one. */
const icons = new Map<string, ProjectIconDetail | null | undefined>();

interface ProjectIconDetail {
  url: string;
  path: string;
  kind: "custom" | "detected";
  origin: "custom" | "file" | "github";
  source: string | null;
}

/** Persisted icons per `root|theme` (local projects only), so a launch does not re-read them. */
const CACHE_KEY = "openidea.projectIcon.cache.v1";
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 40;
const MAX_CACHE_CHARS = 1_500_000;

interface CachedIcon extends ProjectIconDetail {
  savedAt: number;
}

function readCache(): Record<string, CachedIcon> {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, CachedIcon>) : {};
  } catch {
    return {};
  }
}

function writeCache(cache: Record<string, CachedIcon>) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Storage is full: icons stay in memory for this session.
  }
}

function cachedIcon(key: string): ProjectIconDetail | null {
  const entry = readCache()[key];
  if (!entry || Date.now() - entry.savedAt > CACHE_TTL_MS || !safeIconUrl(entry.url)) return null;
  return { url: entry.url, path: entry.path, kind: entry.kind, origin: entry.origin, source: entry.source };
}

function rememberLocalIcon(key: string, detail: ProjectIconDetail | null) {
  const cache = readCache();
  if (!detail || detail.url.length > MAX_SEEN_LENGTH) {
    if (key in cache) {
      delete cache[key];
      writeCache(cache);
    }
    return;
  }
  cache[key] = { ...detail, savedAt: Date.now() };
  // Bound the cache: keep the newest entries within the count and size budgets.
  const entries = Object.entries(cache).sort((a, b) => b[1].savedAt - a[1].savedAt);
  const kept: Record<string, CachedIcon> = {};
  let chars = 0;
  let count = 0;
  for (const [k, entry] of entries) {
    if (count >= MAX_CACHE_ENTRIES) break;
    if (count > 0 && chars + entry.url.length > MAX_CACHE_CHARS) break;
    kept[k] = entry;
    chars += entry.url.length;
    count++;
  }
  writeCache(kept);
}

/** Uses a persisted icon for `key` without probing the project again, until it expires. */
function hydrateLocalIcon(key: string) {
  if (icons.has(key)) return;
  const cached = cachedIcon(key);
  if (cached) icons.set(key, cached);
}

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

/** The newest load per key: an older load finishing late must not overwrite its result. */
const loads = new Map<string, symbol>();

async function load(root: string, darkTheme: boolean, key: string) {
  const token = Symbol();
  loads.set(key, token);
  const current = () => loads.get(key) === token;
  const folder = projectFolder(root);
  let unreadable = false;
  for (const path of folder ? projectIconCandidates(folder.path, darkTheme) : []) {
    // oxlint-disable-next-line no-await-in-loop -- candidates are ordered by preference; the first readable icon wins
    const url = await (
      folder!.remote ? readRemoteIcon(path, folder!.remote.read) : callDesktop<string>("fs_read_image", { path })
    ).catch((e: unknown) => {
      unreadable ||= !isErrorKind(e, "notFound");
      return null;
    });
    if (!current()) return;
    if (url) {
      if (folder!.remote) rememberIcon(root, url);
      const detail: ProjectIconDetail = { url, path, kind: "custom", origin: "custom", source: path };
      icons.set(key, detail);
      if (!folder!.remote) rememberLocalIcon(key, detail);
      emit();
      return;
    }
  }
  // Try an automatically detected icon before falling back to coloured initials.
  if (folder) {
    const detected = await detectIcon(folder);
    if (!current()) return;
    if (detected) {
      if (folder.remote) rememberIcon(root, detected.src);
      const detail: ProjectIconDetail = {
        url: detected.src,
        path: "",
        kind: "detected",
        origin: detected.source === "github" ? "github" : "file",
        source: detected.label,
      };
      icons.set(key, detail);
      if (!folder.remote) rememberLocalIcon(key, detail);
      emit();
      return;
    }
  }
  if (!current()) return;
  // A lost connection says nothing about the icon: keep the one seen last.
  if (folder?.remote && unreadable) failed.set(key, folder.remote.connection);
  else if (folder?.remote) rememberIcon(root, null);
  else if (folder) rememberLocalIcon(key, null);
  icons.set(key, null);
  emit();
}

/** Projects whose user chose coloured initials instead of an icon (stored locally). */
const SUPPRESSED_KEY = "openidea.projectIcon.suppressed.v1";

function suppressed(): Set<string> {
  try {
    const raw = localStorage.getItem(SUPPRESSED_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

/** Choose between the project's detected/custom icon and its coloured initials. */
export function setProjectIconSuppressed(root: string, suppressedNow: boolean): void {
  const roots = suppressed();
  if (suppressedNow) roots.add(root);
  else roots.delete(root);
  try {
    localStorage.setItem(SUPPRESSED_KEY, JSON.stringify([...roots]));
  } catch {
    // Storage unavailable: the icon stays visible.
  }
  emit();
}

/** What icon the project has and whether it is shown, for "View Project Icon…". */
export function projectIconInfo(root: string | null | undefined, darkTheme: boolean): ProjectIconInfo {
  if (!root) return { kind: "none", origin: null, source: null, url: null, suppressed: false };
  const off = suppressed().has(root);
  const detail = icons.get(`${root}|${darkTheme ? "dark" : "light"}`);
  if (detail) {
    return {
      kind: detail.kind,
      origin: detail.origin,
      source: detail.source,
      url: detail.url,
      suppressed: off,
    };
  }
  const seen = root && parseRemoteLocation(root) ? localStorage.getItem(remoteIconKey(root)) : null;
  if (!seen) return { kind: "none", origin: null, source: null, url: null, suppressed: off };
  return {
    kind: "detected",
    origin: seen.startsWith("data:") ? "file" : "github",
    source: null,
    url: seen,
    suppressed: off,
  };
}

/** [`projectIconInfo`] subscribed to icon and theme changes; loads the icon if needed. */
export function useProjectIconInfo(root: string | null | undefined): ProjectIconInfo {
  useProjectIcon(root);
  return projectIconInfo(root, dark());
}

/** `root`'s icon if it has one (a data URL), else null; loads on first use. */
export function useProjectIcon(root: string | null | undefined): string | null {
  const storeVersion = useSyncExternalStore(subscribe, () => version);
  const session = useRemote((s) => s.session);
  const folder = root ? projectFolder(root) : null;
  const reachable = folder !== null;
  const key = `${root}|${dark() ? "dark" : "light"}`;
  if (reachable && root && !parseRemoteLocation(root)) hydrateLocalIcon(key);
  const known = reachable ? icons.get(key) : null;
  // Not looked up yet, or dropped by a change: (re)load it.
  const retry = !!folder?.remote && failed.has(key) && failed.get(key) !== folder.remote.connection;
  const unknown = reachable && (!icons.has(key) || retry);
  useEffect(() => {
    if (!unknown || (icons.has(key) && !failed.has(key))) return;
    failed.delete(key);
    icons.set(key, undefined);
    void load(root!, key.endsWith("|dark"), key);
  }, [unknown, root, key, storeVersion]);
  const remote = !!folder?.remote;
  useEffect(() => {
    if (remote && session) void checkWritable(session);
  }, [remote, session]);
  if (root && suppressed().has(root)) return null;
  return known?.url ?? (root && parseRemoteLocation(root) ? localStorage.getItem(remoteIconKey(root)) : null);
}

/** Whether `root` shows an icon set by Change Project Icon… (which Reset Project Icon removes). */
export function hasCustomProjectIcon(root: string): boolean {
  const folder = projectFolder(root);
  if (!folder) return false;
  const own = childPath(folder.path, ".openidea", "");
  return [...icons].some(([key, icon]) => key.startsWith(`${root}|`) && !!icon?.path.startsWith(own));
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
  for (const key of [...loads.keys()]) if (key.startsWith(`${root}|`)) loads.delete(key);
  const cache = readCache();
  let cacheChanged = false;
  for (const key of Object.keys(cache)) {
    if (key.startsWith(`${root}|`)) {
      delete cache[key];
      cacheChanged = true;
    }
  }
  if (cacheChanged) writeCache(cache);
  // An explicit icon choice clears "Use Coloured Initials" so the new icon shows.
  if (suppressed().has(root)) setProjectIconSuppressed(root, false);
  else emit();
}
