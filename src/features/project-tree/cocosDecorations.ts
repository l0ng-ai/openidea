/** Check only already loaded folders. The pane may hide a sidecar that is present in the listing. */
import type { FileEntry } from "@/bindings";
import { tx, useI18n } from "@/platform/i18n";
import { setFileDecorations, type FileDecoration } from "@/workbench/contributions";
import { isSameOrInside, joinPath, parentOf } from "./paths";
import { useProjectTree } from "./store";

function inspect(entries: readonly FileEntry[], suffix: string) {
  const names = new Set(entries.filter((e) => e.kind === "file").map((e) => e.name));
  const missing: string[] = [];
  const skipped: string[] = [];
  for (const entry of entries) {
    if (entry.hidden || entry.excluded || entry.ignored || entry.name.startsWith(".") || entry.kind === "symlink") {
      if (entry.kind !== "file") skipped.push(entry.path);
    } else if (!entry.name.endsWith(suffix) && !names.has(entry.name + suffix)) {
      missing.push(entry.path);
    }
  }
  return { missing, skipped };
}

export function watchCocosTreeDecorations(): () => void {
  let cache = new WeakMap<readonly FileEntry[], ReturnType<typeof inspect>>();
  let published = false;
  const clear = () => {
    if (published) setFileDecorations("cocos", new Map());
    published = false;
  };
  const refresh = () => {
    const { root, cocos, listings, options } = useProjectTree.getState();
    if (!root || !cocos || !options.showCocosMetaWarnings) return clear();
    const assets = joinPath(root, cocos.assetRoot);
    const warning = tx("This asset has no .meta file");
    const decoration: FileDecoration = {
      tooltip: warning,
      suffix: [{ text: "", icon: "warning", label: warning, color: "var(--warning)" }],
    };
    const decorations = new Map<string, FileDecoration>();
    const skip = new Set<string>();
    // Inspect parents before children to skip ignored or linked subtrees, even if cached.
    for (const dir of [...listings.keys()].sort()) {
      if (dir !== root && !isSameOrInside(dir, assets)) continue;
      if (skip.has(dir) || skip.has(parentOf(dir))) {
        skip.add(dir);
        continue;
      }
      const entries = listings.get(dir)!;
      let folder = cache.get(entries);
      if (!folder) {
        folder = inspect(entries, cocos.metaSuffix);
        cache.set(entries, folder);
      }
      for (const path of folder.skipped) skip.add(path);
      if (dir !== root) for (const path of folder.missing) decorations.set(path, decoration);
    }
    if (!decorations.size) return clear();
    published = true;
    setFileDecorations("cocos", decorations);
  };
  const stop = useProjectTree.subscribe((s, prev) => {
    if (s.root !== prev.root || s.cocos?.metaSuffix !== prev.cocos?.metaSuffix) cache = new WeakMap();
    if (
      s.root !== prev.root ||
      s.cocos !== prev.cocos ||
      (s.cocos &&
        (s.listings !== prev.listings || s.options.showCocosMetaWarnings !== prev.options.showCocosMetaWarnings))
    )
      refresh();
  });
  const locale = useI18n.subscribe(refresh);
  refresh();
  return () => {
    stop();
    locale();
    clear();
  };
}
