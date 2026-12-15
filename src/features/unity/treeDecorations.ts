/**
 * Project tree decorations for a Unity project: assembly names beside `.asmdef` files, and a
 * warning on assets under `Assets` whose `.meta` file is missing.
 *
 * The scan is asynchronous, runs over the project's own file system (local or remote) and is
 * bounded in directories, entries, depth and concurrency so a large `Assets` tree never blocks
 * the UI or floods the host. Changes under `Assets` / `Packages` schedule a fresh, debounced scan.
 */
import { tx } from "@/platform/i18n";
import { onIdeEvent } from "@/platform/ipc";
import { setFileDecorations, type DecorationSegment, type FileDecoration } from "@/workbench/contributions";
import { projectFs, type ProjectFs } from "../project-tree/fs";
import { isDirEntry } from "../project-tree/model";
import { isSameOrInside, joinPath } from "../project-tree/paths";
import { useProjectTree } from "../project-tree/store";

export const UNITY_TREE_DECORATIONS = "unity";

export interface UnityTreeScanLimits {
  maxDirs: number;
  maxEntries: number;
  maxDepth: number;
  maxPathLength: number;
  maxAsmdefBytes: number;
  concurrency: number;
}

export const DEFAULT_UNITY_TREE_LIMITS: UnityTreeScanLimits = {
  maxDirs: 1024,
  maxEntries: 20_000,
  maxDepth: 32,
  maxPathLength: 4096,
  maxAsmdefBytes: 512 * 1024,
  concurrency: 4,
};

/** How long file-change bursts are coalesced before rescanning. */
const REFRESH_DELAY = 150;

const ASMDEF = /\.asmdef$/i;
const META = /\.meta$/i;

/** Files and folders Unity ignores (hidden and backup names) need no `.meta` file. */
const unityIgnoredName = (name: string) => name.startsWith(".") || name.endsWith("~");

/** Strips JSONC comments and trailing commas while respecting strings. */
function stripJsonc(input: string): string {
  let withoutComments = "";
  let inString = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      withoutComments += ch;
      if (ch === "\\" && i + 1 < input.length) withoutComments += input[++i];
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      withoutComments += ch;
    } else if (ch === "/" && input[i + 1] === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n" && input[i] !== "\r") i++;
      withoutComments += " ";
    } else if (ch === "/" && input[i + 1] === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i++;
      withoutComments += " ";
    } else {
      withoutComments += ch;
    }
  }
  let out = "";
  inString = false;
  for (let i = 0; i < withoutComments.length; i++) {
    const ch = withoutComments[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < withoutComments.length) out += withoutComments[++i];
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let next = i + 1;
      while (next < withoutComments.length && /\s/.test(withoutComments[next]!)) next++;
      if (withoutComments[next] === "}" || withoutComments[next] === "]") continue;
    }
    out += ch;
  }
  return out;
}

/** The `name` of an assembly definition file, tolerating BOM, comments and trailing commas. */
export function parseAsmdefName(text: string): string | null {
  const cleaned = stripJsonc(text.replace(/^\u{feff}/u, ""));
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const name = (parsed as { name?: unknown }).name;
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  return trimmed && trimmed.length <= 256 ? trimmed : null;
}

interface ScanDir {
  dir: string;
  depth: number;
  checkMeta: boolean;
}

/**
 * Reads the Unity tree below `root` with bounded, parallel directory reads and returns the
 * decorations keyed by absolute path. Missing/unreadable folders are skipped.
 */
export async function scanUnityTreeDecorations(
  fs: Pick<ProjectFs, "readDir" | "readText">,
  root: string,
  overrides: Partial<UnityTreeScanLimits> = {},
): Promise<Map<string, FileDecoration>> {
  const limits = { ...DEFAULT_UNITY_TREE_LIMITS, ...overrides };
  const assets = joinPath(root, "Assets");
  const packages = joinPath(root, "Packages");
  const assemblies = new Map<string, string>();
  const missingMeta = new Set<string>();
  const asmdefs: string[] = [];
  let dirsRead = 0;
  let entriesRead = 0;
  let stopped = false;

  const scanArea = async (start: string, checkMeta: boolean) => {
    const queue: ScanDir[] = [{ dir: start, depth: 0, checkMeta }];
    while (queue.length && !stopped) {
      const batch: ScanDir[] = [];
      while (batch.length < limits.concurrency && queue.length && dirsRead < limits.maxDirs) {
        batch.push(queue.shift()!);
        dirsRead++;
      }
      if (!batch.length) {
        stopped = true;
        break;
      }
      // oxlint-disable-next-line no-await-in-loop -- bounded, level-by-level scan; each batch stays within the concurrency limit
      await Promise.all(
        batch.map(async (item) => {
          const list = await fs.readDir(item.dir).catch(() => null);
          if (!list || stopped) return;
          const names = new Set(list.map((e) => e.name.toLowerCase()));
          for (const entry of list) {
            if (entriesRead >= limits.maxEntries) {
              stopped = true;
              return;
            }
            entriesRead++;
            if (unityIgnoredName(entry.name)) continue;
            const path = joinPath(item.dir, entry.name);
            if (path.length > limits.maxPathLength) continue;
            if (!META.test(entry.name)) {
              if (item.checkMeta && !names.has(`${entry.name}.meta`.toLowerCase())) missingMeta.add(path);
              if (!isDirEntry(entry) && ASMDEF.test(entry.name) && entry.size <= limits.maxAsmdefBytes)
                asmdefs.push(path);
            }
            if (entry.kind === "dir" && item.depth < limits.maxDepth)
              queue.push({ dir: path, depth: item.depth + 1, checkMeta: item.checkMeta });
          }
        }),
      );
    }
  };

  await scanArea(assets, true);
  if (!stopped) await scanArea(packages, false);

  for (let i = 0; i < asmdefs.length; i += limits.concurrency) {
    const batch = asmdefs.slice(i, i + limits.concurrency);
    // oxlint-disable-next-line no-await-in-loop -- read assembly definitions in bounded batches
    await Promise.all(
      batch.map(async (path) => {
        try {
          const name = parseAsmdefName(await fs.readText(path));
          if (name) assemblies.set(path, name);
        } catch {
          // The file disappeared or cannot be read; leave it undecorated.
        }
      }),
    );
  }

  const out = new Map<string, FileDecoration>();
  const decorated = new Set([...missingMeta, ...assemblies.keys()]);
  for (const path of decorated) {
    const suffix: DecorationSegment[] = [];
    const missing = missingMeta.has(path);
    if (missing)
      suffix.push({
        text: "",
        icon: "warning",
        label: tx("Missing .meta file"),
        color: "var(--warning)",
      });
    const assembly = assemblies.get(path);
    if (assembly) suffix.push({ text: assembly });
    const decoration: FileDecoration = { suffix };
    if (missing) decoration.tooltip = tx("Missing .meta file");
    out.set(path, decoration);
  }
  return out;
}

function installUnityTreeDecorations(root: string): () => void {
  let disposed = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const refresh = (delay: number) => {
    const request = ++generation;
    clearTimeout(timer);
    const run = async () => {
      const decorations = await scanUnityTreeDecorations(projectFs(root), root);
      if (disposed || request !== generation) return;
      setFileDecorations(UNITY_TREE_DECORATIONS, decorations);
    };
    if (delay > 0) timer = setTimeout(() => void run(), delay);
    else void run();
  };
  const assets = joinPath(root, "Assets");
  const packages = joinPath(root, "Packages");
  const inTree = (p: string) => isSameOrInside(p, assets) || isSameOrInside(p, packages);
  const overlapsTree = (p: string) => inTree(p) || isSameOrInside(assets, p) || isSameOrInside(packages, p);

  const offFs = onIdeEvent("fsChanged", (e) => {
    if ([...e.created, ...e.modified, ...e.removed].some(inTree)) refresh(REFRESH_DELAY);
  });
  const offExcluded = onIdeEvent("excludedDirsChanged", (e) => {
    if (e.dirs.some(overlapsTree)) refresh(REFRESH_DELAY);
  });
  refresh(0);

  return () => {
    disposed = true;
    generation++;
    clearTimeout(timer);
    offFs();
    offExcluded();
  };
}

/**
 * Follows the Project view's Unity project: installs decorations for it, refreshes them when its
 * assets change, and removes them when the project changes or stops being a Unity project.
 */
export function watchUnityTreeDecorations(): () => void {
  let root: string | null = null;
  let dispose: (() => void) | null = null;
  const sync = () => {
    const { root: nextRoot, unity } = useProjectTree.getState();
    const next = nextRoot && unity ? nextRoot : null;
    if (next === root) return;
    dispose?.();
    dispose = null;
    root = next;
    if (next) dispose = installUnityTreeDecorations(next);
    else setFileDecorations(UNITY_TREE_DECORATIONS, new Map());
  };
  const unsubscribe = useProjectTree.subscribe(sync);
  sync();
  return () => {
    unsubscribe();
    dispose?.();
    dispose = null;
    root = null;
    setFileDecorations(UNITY_TREE_DECORATIONS, new Map());
  };
}
