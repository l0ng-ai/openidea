/** Derive Unity suffixes from the Project view's existing listings, including hidden .meta siblings. */
import type { FileEntry } from "@/bindings";
import { tx, useI18n } from "@/platform/i18n";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { setFileDecorations, type FileDecoration } from "@/workbench/contributions";
import { isSameOrInside, joinPath, parentOf } from "./paths";
import { useProjectTree } from "./store";

const ASMDEF = /\.asmdef$/i;
const META = /\.meta$/i;
const MAX_ASMDEF_BYTES = 512 * 1024;
const BATCH = 8;
const ignored = (name: string) => name.startsWith(".") || name.endsWith("~") || name.toLowerCase() === "cvs";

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
  const cleaned = text.replace(/^\u{feff}/u, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    try {
      parsed = JSON.parse(stripJsonc(cleaned));
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const name = (parsed as { name?: unknown }).name;
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  return trimmed && trimmed.length <= 256 ? trimmed : null;
}

interface Folder {
  missing: string[];
  definitions: FileEntry[];
  skipped: string[];
}

// A listing's identity is stable until its contents or metadata change (mergeListing).
function inspect(entries: readonly FileEntry[], assets: boolean): Folder {
  const sidecars = new Set<string>();
  const folder: Folder = { missing: [], definitions: [], skipped: [] };
  for (const e of entries) {
    if (e.kind === "file" && META.test(e.name)) sidecars.add(e.name.toLowerCase());
  }
  for (const e of entries) {
    if (e.hidden || e.ignored || e.excluded || ignored(e.name) || e.kind === "symlink") {
      if (e.kind !== "file") folder.skipped.push(e.path);
      continue;
    }
    if (e.kind === "file") {
      if (META.test(e.name) || /\.tmp$/i.test(e.name)) continue;
      if (ASMDEF.test(e.name) && e.size <= MAX_ASMDEF_BYTES) folder.definitions.push(e);
    }
    if (assets && !sidecars.has(e.name.toLowerCase() + ".meta")) folder.missing.push(e.path);
  }
  return folder;
}

export function watchUnityTreeDecorations(): () => void {
  const folders = new WeakMap<readonly FileEntry[], Folder>();
  const names = new WeakMap<FileEntry, string | null>();
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let published = false;
  let previous: { folders: Folder[]; warnings: boolean; label: string } | null = null;
  const clear = () => {
    if (published) setFileDecorations("unity", new Map());
    published = false;
    previous = null;
  };

  async function refresh(root: string, request: number) {
    const { listings, options } = useProjectTree.getState();
    const assets = joinPath(root, "Assets");
    const packages = joinPath(root, "Packages");
    const visible: Folder[] = [];
    const definitions: FileEntry[] = [];
    const skip = new Set<string>();
    const warning = tx("This asset has no .meta file");
    // Visit parents first so an excluded folder stays excluded even if it has a cached listing.
    for (const dir of [...listings.keys()].sort()) {
      const inAssets = isSameOrInside(dir, assets);
      if (!inAssets && !isSameOrInside(dir, packages) && dir !== root) continue;
      if (
        skip.has(dir) ||
        skip.has(parentOf(dir)) ||
        dir
          .slice(root.length + 1)
          .split("/")
          .some(ignored)
      ) {
        skip.add(dir);
        continue;
      }
      const entries = listings.get(dir)!;
      let folder = folders.get(entries);
      if (!folder) {
        folder = inspect(entries, inAssets);
        folders.set(entries, folder);
      }
      for (const path of folder.skipped) skip.add(path);
      if (dir !== root && (folder.definitions.length || folder.missing.length)) visible.push(folder);
    }
    if (
      previous &&
      options.showUnityMetaWarnings === previous.warnings &&
      warning === previous.label &&
      visible.length === previous.folders.length &&
      visible.every((folder, i) => previous?.folders[i] === folder)
    )
      return;
    const decorations = new Map<string, FileDecoration>();
    for (const folder of visible) {
      if (options.showUnityMetaWarnings) {
        for (const path of folder.missing) {
          decorations.set(path, {
            tooltip: warning,
            suffix: [{ text: "", icon: "warning", label: warning, color: "var(--warning)" }],
          });
        }
      }
      for (const entry of folder.definitions) definitions.push(entry);
    }

    const pending = definitions.filter((e) => !names.has(e));
    for (let i = 0; i < pending.length; i += BATCH) {
      const batch = pending.slice(i, i + BATCH);
      // oxlint-disable-next-line no-await-in-loop -- bound outstanding reads even on remote hosts
      const texts = await call(commands.fsReadTexts(batch.map((e) => e.path))).catch(() => []);
      if (request !== generation) return;
      batch.forEach((entry, index) => {
        const text = texts[index];
        if (text != null) names.set(entry, text.length <= MAX_ASMDEF_BYTES ? parseAsmdefName(text) : null);
      });
    }
    for (const entry of definitions) {
      const name = names.get(entry);
      if (!name) continue;
      const d = decorations.get(entry.path);
      decorations.set(entry.path, {
        tooltip: d?.tooltip ? `${name} · ${d.tooltip}` : name,
        suffix: [...(d?.suffix ?? []), { text: name }],
      });
    }
    if (!decorations.size) return clear();
    previous = { folders: visible, warnings: options.showUnityMetaWarnings, label: warning };
    published = true;
    setFileDecorations("unity", decorations);
  }

  const schedule = () => {
    const { root, unity } = useProjectTree.getState();
    const request = ++generation;
    clearTimeout(timer);
    if (!root || !unity) return clear();
    timer = setTimeout(() => void refresh(root, request), 80);
  };
  const unsubscribe = useProjectTree.subscribe((state, prev) => {
    if (state.root !== prev.root) clear();
    if (
      state.root !== prev.root ||
      !!state.unity !== !!prev.unity ||
      (state.unity &&
        (state.listings !== prev.listings ||
          state.options.showUnityMetaWarnings !== prev.options.showUnityMetaWarnings))
    )
      schedule();
  });
  // A same-size edit can keep the same timestamp on coarse filesystems.
  const off = onIdeEvent("fsChanged", (event) => {
    const { unity, listings } = useProjectTree.getState();
    if (!unity) return;
    let dirty = false;
    for (const path of event.modified) {
      if (!ASMDEF.test(path)) continue;
      const entry = listings.get(parentOf(path))?.find((e) => e.path === path);
      if (entry) {
        names.delete(entry);
        dirty = true;
      }
    }
    if (dirty) {
      previous = null;
      schedule();
    }
  });
  const locale = useI18n.subscribe(schedule);
  schedule();
  return () => {
    generation++;
    clearTimeout(timer);
    unsubscribe();
    off();
    locale();
    clear();
  };
}
