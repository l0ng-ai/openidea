/** The list of Show Scratch Files: what is in the scratches folder, and how the filter narrows it. */
import { isIgnoredName } from "@/platform/ignoredNames";
import { call, commands } from "@/platform/ipc";
import { fuzzyMatch } from "@/ui";

export interface ScratchFile {
  path: string;
  name: string;
  /** Folder below the scratches folder, "" at its top. */
  folder: string;
  mtimeMs: number;
}

const MAX_FILES = 2000;
const MAX_DEPTH = 4;

/**
 * The files below the scratches folder `dir`, the last changed one first. Goes level by level, so a big
 * folder tree reaches the limits before it can push out the files above it.
 */
export async function listScratchFiles(dir: string): Promise<ScratchFile[]> {
  const files: ScratchFile[] = [];
  let level = [{ folder: "", entries: await call(commands.fsReadDir(dir)) }];
  for (let depth = 0; level.length; depth++) {
    const dirs: { path: string; folder: string }[] = [];
    for (const { folder, entries } of level)
      for (const e of entries) {
        if (isIgnoredName(e.name)) continue;
        if (e.kind === "dir") dirs.push({ path: e.path, folder: folder ? `${folder}/${e.name}` : e.name });
        else if (e.kind === "file" || e.targetKind === "file")
          files.push({ path: e.path, name: e.name, folder, mtimeMs: e.mtimeMs ?? 0 });
      }
    if (depth === MAX_DEPTH || files.length >= MAX_FILES) break;
    // oxlint-disable-next-line no-await-in-loop -- each level comes from the one above
    level = await Promise.all(
      dirs.map(async ({ path, folder }) => ({
        folder,
        // A subfolder that can't be read must not hide the other files.
        entries: await call(commands.fsReadDir(path)).catch(() => []),
      })),
    );
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_FILES);
}

export interface ScratchFileRow {
  file: ScratchFile;
  matches: number[] | null;
}

/** With a filter: names that start with it, then other matching names, then files in a matching folder. */
export function scratchFileRows(files: readonly ScratchFile[], filter: string): ScratchFileRow[] {
  const q = filter.trim();
  if (!q) return files.map((file) => ({ file, matches: null }));
  const prefix: ScratchFileRow[] = [];
  const fuzzy: ScratchFileRow[] = [];
  const folder: ScratchFileRow[] = [];
  for (const file of files) {
    const matches = fuzzyMatch(file.name, q);
    if (file.name.toLowerCase().startsWith(q.toLowerCase())) prefix.push({ file, matches });
    else if (matches) fuzzy.push({ file, matches });
    else if (file.folder && `${file.folder}/${file.name}`.toLowerCase().includes(q.toLowerCase()))
      folder.push({ file, matches: null });
  }
  return [...prefix, ...fuzzy, ...folder];
}
