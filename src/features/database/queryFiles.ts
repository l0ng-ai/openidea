/**
 * *Query Files* of the Database tree: the SQL files of a data source, which are its consoles and the
 * project's files that run on it.
 */
import { create } from "zustand";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";
import { basename, useProject } from "@/platform/project";
import { projectRelative } from "@/platform/projectRoots";
import { useProjectViewRoots } from "@/workbench/contributions";
import { inNaturalOrder, splitTarget } from "./model";
import { projectRequest } from "./requests";
import { MANAGED_CONSOLE_PATH } from "./sqlLanguage";
import { consoleSource, useDatabase } from "./store";

/** The paths per data source id; only of those the tree has opened. */
export const useQueryFiles = create<{ files: Readonly<Record<string, readonly string[]>> }>(() => ({ files: {} }));

/** The latest read per data source id. */
const reads = new Map<string, object>();

const isSqlFile = (path: string) => /\.sql$/i.test(path);

/** *Go to DDL* writes `<schema>.<name>.sql` next to the consoles: a copy of a definition, not a query file. */
const isGenerated = (path: string) => /^[\w.-]*\.[\w.-]+\.sql$/i.test(basename(path));

/** The console files of data source `id`, then of each of its databases. */
async function consolesOf(id: string): Promise<string[][]> {
  // Read here, as `consoleFiles` creates the folder of a data source that has no console.
  const folders = (await call(commands.fsReadDir(await call(commands.dbConsolesDir())))).filter(
    ({ kind, name }) => kind === "dir" && (name === id || name.startsWith(`${id}.`)),
  );
  const files = await Promise.all(inNaturalOrder(folders).map((folder) => call(commands.fsReadDir(folder.path))));
  return files.map((entries) =>
    entries.flatMap(({ kind, path }) => (kind === "file" && isSqlFile(path) ? [path] : [])),
  );
}

/** Bindings are kept for every project, so other projects' files are left out. */
const isHere = (path: string) =>
  MANAGED_CONSOLE_PATH.test(path) ||
  projectRelative(path) !== null ||
  [...useProjectViewRoots.getState().roots.values()].some((root) => !!root.path && isSameOrInside(path, root.path));

async function queryFilesOf(id: string): Promise<string[]> {
  const listed = (paths: readonly string[]) =>
    inNaturalOrder(
      paths
        .filter((path) => splitTarget(consoleSource(path) ?? "").id === id)
        .filter((path) => !(MANAGED_CONSOLE_PATH.test(path) && isGenerated(path)))
        // Without the extension, as `console.sql` comes before `console_1.sql`.
        .map((path) => ({ name: basename(path).replace(/\.sql$/i, ""), path })),
    ).map(({ path }) => path);
  const consoles = await consolesOf(id).catch(() => []);
  const known = new Set(consoles.flat());
  const bound = Object.keys(useDatabase.getState().consoles).filter((path) => !known.has(path) && isHere(path));
  // A binding stays after its file is gone.
  const existing = await Promise.all(
    listed(bound).map((path) =>
      call(commands.fsProbe(path)).then(
        () => [path],
        () => [],
      ),
    ),
  );
  return [...consoles.flatMap(listed), ...existing.flat()];
}

/** Reads the query files of data source `id`. */
export async function loadQueryFiles(id: string): Promise<void> {
  const read = {};
  reads.set(id, read);
  const current = projectRequest();
  const files = await queryFilesOf(id);
  if (current() && reads.get(id) === read) useQueryFiles.setState((s) => ({ files: { ...s.files, [id]: files } }));
}

/** Reads the query files of data source `id` unless they were asked for before. */
export function openQueryFiles(id: string): void {
  if (!reads.has(id)) void loadQueryFiles(id);
}

/** Reads the listed files again when files or their data sources change; returns the stopper. */
export function watchQueryFiles(): () => void {
  const reload = () => {
    for (const id of reads.keys()) void loadQueryFiles(id);
  };
  const clear = () => {
    reads.clear();
    useQueryFiles.setState({ files: {} });
  };
  const disposers = [
    onIdeEvent("fsChanged", ({ created, removed }) => {
      if ([...created, ...removed].some(isSqlFile)) reload();
    }),
    useDatabase.subscribe((s, prev) => {
      if (s.consoles !== prev.consoles || s.sources !== prev.sources) reload();
    }),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) clear();
    }),
    clear,
  ];
  return () => disposers.forEach((dispose) => dispose());
}
