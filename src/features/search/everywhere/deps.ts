import { customFileTypes, withCustomFileTypes } from "@/platform/customFileTypes";
import { libraryRootPaths } from "@/editor/api";
import { actionsForAbbreviation } from "@/platform/actionAbbreviations";
import { allActions, isActionEnabled } from "@/platform/actions";
import type { ContextKeys } from "@/platform/context";
import { call, commands, nextRequestId, type LanguageInfo } from "@/platform/ipc";
import { inFileSet } from "@/platform/projectRoots";
import {
  type DatabaseSearchIndex,
  maybeDatabaseService,
  searchCategories,
  searchEndpoints,
  searchableSettings,
  useProjectViewRoots,
} from "@/workbench/contributions";
import { projectRoot } from "../common/open";
import { cancelRequest, streamSearch } from "@/platform/textSearch";
import type { SeDeps } from "./controller";
import type { OutsideFile } from "./model";
import { recentActions } from "./store";

/** Backend-backed sources; action enablement is judged against `ctx` (captured on open). */
export function ipcDeps(ctx: ContextKeys): SeDeps {
  let index: Promise<DatabaseSearchIndex | undefined> | undefined;
  const database = () =>
    (index ??=
      maybeDatabaseService()
        ?.searchIndex()
        .catch(() => undefined) ?? Promise.resolve(undefined));
  let outside: Promise<OutsideFile[]> | null = null;
  return {
    findFiles: (q, limit) => call(commands.findFiles(q, limit)),
    findDirs: (q, limit) => call(commands.findDirs(q, limit)),
    fileAt: (path) => call(commands.findFileAt(path)),
    findLibraryFiles: async (q, limit) => {
      const roots = libraryRootPaths();
      return roots.length ? call(commands.findLibraryFiles(roots, q, limit)) : [];
    },
    // Listed once per popup: scratch files are few and change only through the IDE.
    outsideFiles: () => (outside ??= listScratchFiles(database)),
    databaseObjects: async () => (await database())?.objects() ?? [],
    findSymbols: (q, filter, limit) => call(commands.findSymbols(q, filter, limit)),
    workspaceSymbols: (request, q) => call(commands.lspWorkspaceSymbols(request, q)),
    searchText: async (request, query, onFile) => {
      await streamSearch(request, query, onFile);
    },
    cancel: cancelRequest,
    nextRequestId,
    actions: () => allActions(),
    abbreviations: actionsForAbbreviation,
    isEnabled: (a) => {
      try {
        return isActionEnabled(a, ctx);
      } catch {
        return false;
      }
    },
    recentFiles: async () => (await call(commands.recentFiles())).map(String),
    recentActions,
    settings: searchableSettings,
    root: projectRoot,
    now: () => performance.now(),
    inFileSet: (set, path) => inFileSet(set, path),
    routes: () => searchEndpoints(projectRoot()),
    categories: searchCategories,
  };
}

let languages: Promise<LanguageInfo[]> | null = null;

/** The backend's language list, loaded once, and the custom file types (file types of the Files / Symbols filters). */
export async function loadLanguages(): Promise<LanguageInfo[]> {
  languages ??= commands.languages().catch(() => {
    languages = null;
    return [];
  });
  return withCustomFileTypes(await languages, customFileTypes());
}

const MAX_OUTSIDE_FILES = 2000;
const MAX_OUTSIDE_DEPTH = 4;

/** Files under the project view's Scratches roots, as `<root label>/<relative path>`. */
async function listScratchFiles(database: () => Promise<DatabaseSearchIndex | undefined>): Promise<OutsideFile[]> {
  const out: OutsideFile[] = [];
  const walk = async (dir: string, rel: string, depth: number, index?: DatabaseSearchIndex) => {
    const entries = await call(commands.fsReadDir(dir)).catch(() => []);
    for (const e of entries) {
      if (out.length >= MAX_OUTSIDE_FILES) return;
      const path = e.path;
      if (e.kind === "dir") {
        if (depth >= MAX_OUTSIDE_DEPTH) continue;
        // oxlint-disable-next-line no-await-in-loop -- recursive walk shares `out` and the MAX_OUTSIDE_FILES cap; parallel recursion would overshoot it
        await walk(path, `${rel}/${index?.consoleFolderLabel(e.name) ?? e.name}`, depth + 1);
      } else out.push({ path, relPath: `${rel}/${e.name}` });
    }
  };
  for (const root of useProjectViewRoots.getState().roots.values())
    if (root.scope === "scratches" && root.path)
      await walk(root.path, root.label, 0, root.id === "db-consoles" ? await database() : undefined);
  return out;
}
