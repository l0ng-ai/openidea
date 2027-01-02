/** "problems" file decorations: files with errors (and their folders) get IDEA's red underline. */
import { fileHighlightingLevel, onHighlightingLevelChanged } from "@/platform/highlightingLevels";
import { setFileDecorationFilter, setFileDecorations, type FileDecoration } from "@/workbench/contributions";
import {
  countSeverities,
  fileDiagnostics,
  useProblems,
  type FileDiagnostics,
  type ProblemsMap,
  type SeverityCounts,
} from "./problemsStore";
import { tx } from "@/platform/i18n";

// A file's sources map is replaced whenever its diagnostics change, so it keys the counts.
const countsBySources = new WeakMap<FileDiagnostics, SeverityCounts>();

export function problemDecorations(map: ProblemsMap): Map<string, FileDecoration> {
  const out = new Map<string, FileDecoration>();
  for (const path of map.keys()) {
    const sources = map.get(path);
    if (!sources) continue;
    let c = countsBySources.get(sources);
    if (!c) countsBySources.set(sources, (c = countSeverities(fileDiagnostics(map, path))));
    if (!c.error) continue;
    const errors = c.error === 1 ? tx`${c.error} error` : tx`${c.error} errors`;
    const warnings = !c.warning ? "" : c.warning === 1 ? tx`${c.warning} warning` : tx`${c.warning} warnings`;
    out.set(path, { error: true, propagate: true, tooltip: warnings ? `${errors}, ${warnings}` : errors });
  }
  return out;
}

export function installProblemDecorations(): () => void {
  // Keep the published errors, including hidden ones. A level change only adjusts the
  // visible file count on that path and its ancestors, even for a closed file.
  let errors = new Map<string, FileDecoration>();
  const visible = new Map<string, number>();
  const update = (path: string, show: boolean) => {
    if (show === visible.has(path)) return false;
    if (show) visible.set(path, 1);
    else visible.delete(path);
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      const dir = path.slice(0, i);
      const count = (visible.get(dir) ?? 0) + (show ? 1 : -1);
      if (count) visible.set(dir, count);
      else visible.delete(dir);
    }
    return true;
  };
  const refresh = () => setFileDecorationFilter("problems", (path) => visible.has(path));
  refresh();
  const offLevel = onHighlightingLevelChanged((path) => {
    if (errors.has(path) && update(path, fileHighlightingLevel(path) === "inspections")) refresh();
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const push = () => {
    if (timer !== undefined) return;
    // Diagnostics often arrive in bursts (one event per file); coalesce.
    timer = setTimeout(() => {
      timer = undefined;
      const next = problemDecorations(useProblems.getState().map);
      for (const path of errors.keys()) if (!next.has(path)) update(path, false);
      for (const path of next.keys()) {
        if (!errors.has(path)) update(path, fileHighlightingLevel(path) === "inspections");
      }
      errors = next;
      setFileDecorations("problems", errors);
    }, 50);
  };
  if (useProblems.getState().map.size) push();
  const unsub = useProblems.subscribe((s, prev) => {
    if (s.map !== prev.map) push();
  });
  return () => {
    clearTimeout(timer);
    offLevel();
    unsub();
    setFileDecorations("problems", new Map());
    setFileDecorationFilter("problems", null);
  };
}
