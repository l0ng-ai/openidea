/**
 * Code › Code Cleanup… and Reformat Code on directories or several files (project
 * view): the language servers' fix-all, organize imports and reformat, one file
 * after another through the shared documents. Cancellable from the Background
 * Tasks popup.
 */
import { cleanupFile, type CleanupOptions as FileCleanupOptions } from "@/editor/lsp/actions";
import { call, commands, isTauri, type FileEntry } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { removeTask, upsertTask } from "@/workbench/tasks";
import { changedFiles, currentFile, type ScopeChoice } from "./scope";
import { maskMatcher, maskRegExp } from "./mask";
import { tx } from "@/platform/i18n";

export interface CleanupOptions {
  fixAll: boolean;
  optimizeImports: boolean;
  reformat: boolean;
}

/** Above this many files the user confirms first. */
const CONFIRM_ABOVE = 100;

const extOf = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
};

/** Extensions of languages that have a language server (the only files a cleanup can change). */
async function serverExtensions(): Promise<Set<string>> {
  const out = new Set<string>();
  for (const l of await commands.languages())
    if (l.languageServers?.length) for (const e of l.extensions) out.add(e.replace(/^\./, "").toLowerCase());
  return out;
}

/** Files under `dir` (or only in it, unless `recursive`), skipping ignored, excluded and hidden entries and symlinks. */
export async function walkFiles(
  dir: string,
  readDir: (path: string) => Promise<FileEntry[]>,
  accept: (path: string) => boolean,
  { limit = 5000, recursive = true, signal }: { limit?: number; recursive?: boolean; signal?: AbortSignal } = {},
): Promise<string[]> {
  const out: string[] = [];
  const queue = [dir];
  while (queue.length && out.length < limit) {
    if (signal?.aborted) break;
    let entries: FileEntry[];
    try {
      // oxlint-disable-next-line no-await-in-loop -- BFS stops at the file limit; each read supplies the next queue entries
      entries = await readDir(queue.shift()!);
    } catch {
      continue;
    }
    if (signal?.aborted) break;
    for (const e of entries) {
      if (e.ignored || e.excluded || e.hidden || e.kind === "symlink") continue;
      if (e.kind === "dir") {
        if (recursive) queue.push(e.path);
      } else if (accept(e.path)) out.push(e.path);
    }
  }
  return out.sort();
}

/** The files of `choice` a cleanup applies to, or a message why there are none. */
export async function cleanupFiles(choice: ScopeChoice, signal?: AbortSignal): Promise<string[] | string> {
  const root = useProject.getState().project?.root;
  if (!root) return "No project is open";
  const exts = await serverExtensions();
  if (signal?.aborted) return [];
  const accept = (p: string) => exts.has(extOf(p));
  const readDir = (p: string) => call(commands.fsReadDir(p));
  let files: string[];
  switch (choice.kind) {
    case "file": {
      const f = currentFile();
      files = f ? [f] : [];
      break;
    }
    case "changed":
      files = (await changedFiles()).filter(accept);
      break;
    case "directory":
      files = choice.directory.trim() ? await walkFiles(choice.directory.trim(), readDir, accept, { signal }) : [];
      break;
    default:
      files = await walkFiles(root, readDir, accept, { signal });
  }
  return files.length ? files : "No files with a language server in this scope";
}

let activeRun: AbortController | null = null;

/** Runs one batch cleanup/reformat at a time, aborting it if the project closes or changes. */
async function withBatchRun(run: (controller: AbortController, projectChanged: () => boolean) => Promise<void>) {
  if (!isTauri() || activeRun) return;
  const controller = new AbortController();
  activeRun = controller;
  const startRoot = useProject.getState().project?.root ?? null;
  let switched = false;
  const unsubscribe = useProject.subscribe((s) => {
    if ((s.project?.root ?? null) !== startRoot) {
      switched = true;
      controller.abort();
    }
  });
  try {
    await run(controller, () => switched);
  } finally {
    unsubscribe();
    if (activeRun === controller) activeRun = null;
  }
}

interface RunSummary {
  /** Files processed before the end or a cancel. */
  done: number;
  /** Files the reformat changed. */
  formatted: number;
  /** Files no formatter handles. */
  noFormatter: string[];
  cancelled: boolean;
}

/**
 * Cleans `files` up one after another as one background task; `null` when the
 * user declined a large run or the project changed before finishing.
 */
async function runOverFiles(
  files: readonly string[],
  task: { id: string; title: string; confirm: string; ok: string },
  options: FileCleanupOptions,
  controller: AbortController,
  projectChanged: () => boolean,
): Promise<RunSummary | null> {
  const { signal } = controller;
  if (signal.aborted) return null;
  if (files.length > CONFIRM_ABOVE && !(await confirm({ title: task.title, message: task.confirm, ok: task.ok })))
    return null;
  if (signal.aborted) return null;
  const summary: RunSummary = { done: 0, formatted: 0, noFormatter: [], cancelled: false };
  try {
    for (const path of files) {
      if (signal.aborted) break;
      upsertTask({
        id: task.id,
        title: task.title,
        message: nameOf(path),
        fraction: summary.done / files.length,
        done: false,
        cancel: () => controller.abort(),
      });
      let result;
      try {
        // oxlint-disable-next-line no-await-in-loop -- clean and save each file before updating progress
        result = await cleanupFile(path, options, signal);
      } catch (e) {
        if (!signal.aborted) console.warn(`[analysis] ${task.title} failed on ${path}`, e);
        continue;
      }
      if (signal.aborted) break;
      if (result?.applied) summary.formatted++;
      if (result?.noFormatter) summary.noFormatter.push(path);
      summary.done++;
    }
  } finally {
    upsertTask({ id: task.id, title: task.title, message: null, fraction: 1, done: true });
    if (signal.aborted) removeTask(task.id);
  }
  if (projectChanged()) return null;
  summary.cancelled = signal.aborted;
  return summary;
}

export async function runCodeCleanup(choice: ScopeChoice, options: CleanupOptions): Promise<void> {
  await withBatchRun(async (controller, projectChanged) => {
    const files = await cleanupFiles(choice, controller.signal);
    if (controller.signal.aborted) return;
    if (typeof files === "string") {
      notifications().notify({
        group: "analysis",
        level: "warning",
        title: "Code Cleanup",
        body: files,
        key: "code.cleanup",
      });
      return;
    }
    const summary = await runOverFiles(
      files,
      { id: "code.cleanup", title: "Code Cleanup", confirm: tx`Clean up ${files.length} files?`, ok: "Clean Up" },
      options,
      controller,
      projectChanged,
    );
    if (!summary) return;
    const { done, cancelled } = summary;
    notifications().notify({
      group: "analysis",
      level: "info",
      title: cancelled
        ? `Code Cleanup cancelled after ${done} of ${files.length} files`
        : `Code Cleanup processed ${done} files`,
      key: "code.cleanup",
    });
  });
}

// ---------------------------------------------------------------------------
// Reformat Code on directories or several files

export interface ReformatOptions {
  /** Include the files in subdirectories of the chosen directories. */
  recursive: boolean;
  optimizeImports: boolean;
  /** File name masks (`*.sh, *.py`; `!` excludes); empty for every file. */
  mask: string;
  /** Only the lines changed since the last commit, in files with uncommitted changes. */
  changedTextOnly: boolean;
}

export interface ReformatTarget {
  path: string;
  dir: boolean;
}

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * Whether a file found in a directory is text the IDE knows: an extension or file
 * name of a language, or no extension at all (scripts recognised by their shebang).
 * Anything else (images, archives…) is skipped as binary or data.
 */
async function knownTextFile(): Promise<(path: string) => boolean> {
  const extensions = new Set<string>();
  const names: RegExp[] = [];
  for (const l of await commands.languages()) {
    for (const e of l.extensions) extensions.add(e.replace(/^\./, "").toLowerCase());
    for (const f of l.filenames ?? []) names.push(maskRegExp(f));
  }
  return (path) => {
    const ext = extOf(path);
    return !ext || extensions.has(ext) || names.some((re) => re.test(nameOf(path)));
  };
}

export interface ReformatSources {
  readDir: (path: string) => Promise<FileEntry[]>;
  /** Whether a file found in a directory is text to reformat (selected files always are). */
  isText: (path: string) => boolean;
  /** Files with uncommitted changes. */
  changedFiles: () => Promise<string[]>;
}

/** The files Reformat Code on `targets` (files and directories) touches, sorted. */
export async function reformatTargets(
  targets: readonly ReformatTarget[],
  options: Pick<ReformatOptions, "recursive" | "mask" | "changedTextOnly">,
  sources: ReformatSources,
  signal?: AbortSignal,
): Promise<string[]> {
  const mask = maskMatcher(options.mask);
  const accept = (p: string) => sources.isText(p) && mask(nameOf(p));
  const found = new Set<string>();
  for (const t of targets) if (!t.dir && mask(nameOf(t.path))) found.add(t.path);
  const dirs = targets.filter((t) => t.dir);
  const walked: string[][] = [];
  for (let i = 0; i < dirs.length; i += 8) {
    if (signal?.aborted) return [];
    // oxlint-disable-next-line no-await-in-loop -- bound concurrent walks; results are merged in target order
    const batch = await Promise.all(
      dirs
        .slice(i, i + 8)
        .map((t) => walkFiles(t.path, sources.readDir, accept, { recursive: options.recursive, signal })),
    );
    walked.push(...batch);
  }
  if (signal?.aborted) return [];
  for (const paths of walked) for (const p of paths) found.add(p);
  if (options.changedTextOnly) {
    const changed = new Set(await sources.changedFiles());
    for (const p of found) if (!changed.has(p)) found.delete(p);
  }
  return [...found].sort();
}

/** Reformat Code on directories or several files, as from the project view (⌥⌘L). */
export async function runReformat(targets: readonly ReformatTarget[], options: ReformatOptions): Promise<void> {
  await withBatchRun(async (controller, projectChanged) => {
    const key = "code.reformatFiles";
    let files: string[];
    try {
      files = await reformatTargets(
        targets,
        options,
        {
          readDir: (p) => call(commands.fsReadDir(p)),
          isText: await knownTextFile(),
          changedFiles,
        },
        controller.signal,
      );
    } catch (e) {
      if (controller.signal.aborted) return;
      notifications().notify({
        group: "analysis",
        level: "warning",
        title: "Reformat Code",
        body: e instanceof Error ? e.message : String(e),
        key,
      });
      return;
    }
    if (controller.signal.aborted) return;
    if (!files.length) {
      notifications().notify({
        group: "analysis",
        level: "info",
        title: "Reformat Code",
        body: options.changedTextOnly ? "No changed files to reformat" : "No files to reformat",
        key,
      });
      return;
    }
    const summary = await runOverFiles(
      files,
      { id: key, title: "Reformat Code", confirm: tx`Reformat ${files.length} files?`, ok: "Reformat" },
      {
        fixAll: false,
        optimizeImports: options.optimizeImports,
        reformat: true,
        changedTextOnly: options.changedTextOnly,
      },
      controller,
      projectChanged,
    );
    if (!summary) return;
    const { done, formatted, noFormatter, cancelled } = summary;
    const count = noFormatter.length;
    const names = noFormatter.slice(0, 5).map(nameOf).join(", ") + (count > 5 ? ", …" : "");
    notifications().notify({
      group: "analysis",
      level: "info",
      title: cancelled
        ? `Reformat Code cancelled after ${done} of ${files.length} files`
        : `Reformatted ${formatted} of ${files.length} files`,
      body: count ? tx`Skipped ${count} files without a formatter: ${names}` : undefined,
      key,
    });
  });
}
