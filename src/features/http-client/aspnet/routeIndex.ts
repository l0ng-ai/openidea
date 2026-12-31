/**
 * ASP.NET Core request-path index: the project's route sources scanned once, then kept up to
 * date file by file as C# and Razor files change. Routes join files (a constant, a base
 * controller, the app's conventional patterns, a `MapGroup` prefix passed to an extension
 * method), so the routes are read from all parsed files together.
 */
import { call, commands, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { stripJsonc } from "@/platform/jsonc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { projectFolder, relativePath, useProject } from "@/platform/project";
import { endpointsChanged, registerEndpointProvider, type EndpointEntry } from "@/workbench/contributions";
import { fileChanges, type FileChange } from "../fileChanges";
import { aspnetRoutes, mentionsRoutes, parseAspnet, type AspnetFile, type AspnetRoute } from "./routes";
import { readRouteSources } from "../routeSources";

export const ASPNET_ENDPOINTS = "http.aspnet";

/** More changed files than this at once (a branch switch) rescan the project instead. */
const MAX_FILE_UPDATES = 50;

interface Index {
  key: string;
  root: string;
  files: Promise<Map<string, AspnetFile>>;
  routes: EndpointEntry[] | null;
  /** Changed files not looked at again yet, and the latest read in flight for each file. */
  pending: Map<string, FileChange>;
  reading: Map<string, Promise<void>>;
  /** Bumped when a file is read again: the gutter's memo is for one version of the files. */
  version: number;
}

let cached: Index | null = null;
/** The gutter's last answer: its routes are recomputed only when the text or the other files change. */
let gutterMemo: { index: Index; version: number; path: string; text: string; routes: EndpointEntry[] } | null = null;

export function registerAspnetEndpointProvider(): () => void {
  cached = null;
  const unregister = registerEndpointProvider({ id: ASPNET_ENDPOINTS, endpoints: aspnetRouteIndex });
  const offProject = useProject.subscribe((state, previous) => {
    if (state.project?.root === previous.project?.root && state.project?.trusted === previous.project?.trusted) return;
    cached = null;
    gutterMemo = null;
  });
  const unsubscribe = onIdeEvent("fsChanged", (e) => {
    const index = cached;
    if (!index) return;
    const changes = fileChanges(e, (path) => sourcePath(index.root, path) !== null);
    if (!changes.size) return;
    for (const [path, change] of changes) index.pending.set(path, change);
    if (index.pending.size > MAX_FILE_UPDATES) cached = null;
    else index.routes = null;
    endpointsChanged();
  });
  return () => {
    offProject();
    unsubscribe();
    unregister();
    cached = null;
    gutterMemo = null;
  };
}

export async function aspnetRouteIndex(root: string): Promise<EndpointEntry[]> {
  const index = current(root);
  if (index.routes) return index.routes;
  const files = await settled(index);
  if (cached !== index) return projectOf(root)?.trusted ? aspnetRouteIndex(root) : [];
  return (index.routes ??= aspnetRoutes([...files.values()]).map(entry));
}

/**
 * The routes of the file at `path` with `text` in place of what is on disk: the editor's
 * gutter while the file is being edited.
 */
export async function aspnetEndpointsOf(root: string, path: string, text: string): Promise<EndpointEntry[]> {
  const rel = sourcePath(root, ipcPath(path));
  if (rel === null) return [];
  const index = current(root);
  const files = new Map(await settled(index));
  const memo = gutterMemo;
  if (memo && memo.index === index && memo.version === index.version && memo.path === path && memo.text === text)
    return memo.routes;
  files.set(ipcPath(path), parseAspnet({ path, rel, text }));
  const routes = aspnetRoutes([...files.values()])
    .filter((r) => r.path === path)
    .map(entry);
  gutterMemo = { index, version: index.version, path, text, routes };
  return routes;
}

/** The index's files, with the changed ones read again. */
async function settled(index: Index): Promise<Map<string, AspnetFile>> {
  const files = await index.files;
  while (cached === index && (index.pending.size || index.reading.size)) {
    for (const [path, change] of index.pending) readChangedSource(index, files, path, change);
    index.pending.clear();
    // Changes arriving during this read are picked up before publishing the routes.
    // oxlint-disable-next-line no-await-in-loop -- each round drains the latest reads before checking for more changes.
    await Promise.all(index.reading.values());
  }
  return files;
}

function current(root: string): Index {
  const project = projectOf(root);
  const key = JSON.stringify([root, project?.workspace?.projects ?? null]);
  if (cached?.key !== key) {
    const files = scan(root).catch((error: unknown) => {
      if (cached?.files === files) cached = null;
      throw error;
    });
    cached = { key, root, files, routes: null, pending: new Map(), reading: new Map(), version: 0 };
  }
  return cached;
}

const projectOf = (root: string): ProjectInfo | null => {
  const project = useProject.getState().project;
  return project?.root === root ? project : null;
};

/** Reads the current version of one file; an earlier read must not overwrite it. */
function readChangedSource(index: Index, files: Map<string, AspnetFile>, path: string, change: FileChange) {
  const read = (change === "gone" ? Promise.resolve(null) : call(commands.fsReadText(path)))
    .catch(() => null)
    .then((text) => {
      if (index.reading.get(path) !== read) return;
      index.reading.delete(path);
      index.version++;
      const rel = text !== null && mentionsRoutes(text) ? sourcePath(index.root, path) : null;
      if (text !== null && rel !== null) files.set(path, parseAspnet({ path, rel, text }));
      else files.delete(path);
    });
  index.reading.set(path, read);
}

/** The source's path relative to the project folder that owns it; null for other files and the build output. */
function sourcePath(root: string, path: string): string | null {
  if (!/\.(cs|cshtml|csproj)$/i.test(path)) return null;
  const project = projectOf(root);
  const folder = project ? projectFolder(project, path)?.root : root;
  if (!folder) return null;
  const base = ipcPath(folder).replace(/\/$/, "");
  if (!isSameOrInside(path, base)) return null;
  const rel = relativePath(base, path);
  return /(?:^|\/)(bin|obj|node_modules)\//.test(rel) ? null : rel;
}

async function scan(root: string): Promise<Map<string, AspnetFile>> {
  const files = new Map<string, AspnetFile>();
  for (const source of await readRouteSources("aspnetRouteSources")) {
    const path = ipcPath(source.path);
    const rel = sourcePath(root, path);
    if (rel !== null) files.set(path, parseAspnet({ path, rel, text: source.text }));
  }
  return files;
}

const entry = (r: AspnetRoute): EndpointEntry => ({
  method: r.method,
  url: r.url,
  framework: r.framework,
  controller: r.controller,
  methodName: r.handler,
  path: r.path,
  rel: r.rel,
  line: r.line,
  col: r.col,
});

/**
 * The address a project's routes are requested at: the `applicationUrl` of its
 * `Properties/launchSettings.json` (the first `Project` profile's `http://` one), found in the
 * folders from the source's up to the project folder; `dotnet run`'s default without one.
 */
export async function aspnetHost(path: string, root: string | null): Promise<string> {
  const dirs: string[] = [];
  for (let dir = path.replace(/\/[^/]*$/, ""); dir && (!root || isSameOrInside(dir, root));) {
    dirs.push(dir);
    const parent = dir.replace(/\/[^/]*$/, "");
    if (parent === dir) break;
    dir = parent;
  }
  for (const dir of dirs) {
    // oxlint-disable-next-line no-await-in-loop -- the nearest settings file wins; most sources are one or two folders deep.
    const text = await call(commands.fsReadText(`${dir}/Properties/launchSettings.json`)).catch(() => null);
    if (text === null) continue;
    const url = applicationUrl(text);
    if (url) return url;
  }
  return "http://localhost:5000";
}

/** The `applicationUrl` of the first `Project` profile, its `http://` address first; a wildcard host as `localhost`. */
export function applicationUrl(text: string): string | null {
  let settings: { profiles?: Record<string, { commandName?: string; applicationUrl?: string }> };
  try {
    settings = JSON.parse(stripJsonc(text));
  } catch {
    return null;
  }
  for (const profile of Object.values(settings.profiles ?? {})) {
    if (profile.commandName !== "Project" || !profile.applicationUrl) continue;
    const urls = profile.applicationUrl
      .split(";")
      .map((u) => u.trim())
      .filter(Boolean);
    const url = urls.find((u) => u.startsWith("http://")) ?? urls[0];
    if (url) return url.replace(/\/\/(?:\*|\+|0\.0\.0\.0|\[::\])(?=[:/]|$)/, "//localhost").replace(/\/+$/, "");
  }
  return null;
}
