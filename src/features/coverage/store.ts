/**
 * Coverage suites of this project window: the last few runs stay selectable,
 * one, or several merged, are shown (editor gutter, project tree, Coverage tool window) until hidden.
 */
import { create } from "zustand";
import { setContext } from "@/platform/context";
import type { CoverageSuite, FileCoverage } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { setFileDecorations, type FileDecoration } from "@/workbench/contributions";
import { coverageBadges, coverageTree, mergeSuites } from "./model";

/** Suites kept (IDEA keeps a list of recent suites to choose from). */
export const MAX_SUITES = 5;

export interface Suite {
  id: string;
  /** Run configuration name, or the imported report's file name. */
  name: string;
  createdAt: number;
  /** The report file of an imported suite ("Import a report collected in CI"). */
  file?: string;
  data: CoverageSuite;
  byPath: Map<string, FileCoverage>;
}

interface CoverageState {
  /** Newest first. */
  suites: Suite[];
  /** The chosen suites; several are shown merged. */
  activeIds: readonly string[];
  /** Whether the active suites are shown in editors and the project tree. */
  visible: boolean;
  /** Coverage tool window filter: hide fully covered files. */
  hideFullyCovered: boolean;
  /** Coverage tool window filter: only files with local VCS changes. */
  showOnlyModified: boolean;
}

export const useCoverage = create<CoverageState>(() => ({
  suites: [],
  activeIds: [],
  visible: false,
  hideFullyCovered: false,
  showOnlyModified: false,
}));

export function captureCoverageProject() {
  const { project, opening } = useProject.getState();
  if (!project || opening) return null;
  const root = project.root;
  return {
    root,
    isCurrent: () => {
      const current = useProject.getState();
      return !current.opening && current.project?.root === root;
    },
  };
}

let seq = 0;

/** Id of the suite `activeSuite` merges from several active ones. */
export const MERGED_ID = "merged";

let merged: { parts: readonly Suite[]; suite: Suite } | null = null;

/** The active suite, or the active suites merged; the same object until the selection changes. */
export function activeSuite(s: CoverageState = useCoverage.getState()): Suite | null {
  const parts = s.suites.filter((x) => s.activeIds.includes(x.id));
  if (parts.length < 2) {
    merged = null;
    return parts[0] ?? null;
  }
  if (merged?.parts.length !== parts.length || merged.parts.some((p, i) => p !== parts[i])) {
    const name = parts.map((p) => p.name).join(" + ");
    merged = { parts, suite: toSuite(MERGED_ID, name, mergeSuites(parts.map((p) => p.data))) };
  }
  return merged.suite;
}

function toSuite(id: string, name: string, data: CoverageSuite, file?: string): Suite {
  return { id, name, createdAt: Date.now(), file, data, byPath: new Map(data.files.map((f) => [f.path, f])) };
}

/** The shown coverage of `path`, if any. */
export function shownFileCoverage(path: string, s: CoverageState = useCoverage.getState()): FileCoverage | null {
  if (!s.visible) return null;
  return activeSuite(s)?.byPath.get(path) ?? null;
}

/** Adds a suite and shows it alone; `keep` are suites the limit of recent ones must not drop. */
export function addSuite(name: string, data: CoverageSuite, file?: string, keep: readonly string[] = []): Suite {
  const suite = toSuite(`suite${++seq}`, name, data, file);
  useCoverage.setState((s) => ({
    // A re-imported file replaces its earlier suite.
    suites: [suite, ...s.suites.filter((x) => !file || x.file !== file)].filter(
      (x, i) => i < MAX_SUITES || keep.includes(x.id),
    ),
    activeIds: [suite.id],
    visible: true,
  }));
  return suite;
}

export function selectSuite(id: string) {
  if (id === MERGED_ID) setCoverageVisible(true);
  else showSuites([id]);
}

/** Shows the suites `ids`, merged when there are several. */
export function showSuites(ids: readonly string[]) {
  useCoverage.setState((s) => {
    const activeIds = ids.filter((id) => s.suites.some((x) => x.id === id));
    return activeIds.length ? { activeIds, visible: true } : {};
  });
}

export function closeSuite(id: string) {
  useCoverage.setState((s) => {
    // Closing the merged results leaves their suites, with the newest one shown.
    if (id === MERGED_ID)
      return {
        activeIds: s.suites
          .filter((x) => s.activeIds.includes(x.id))
          .slice(0, 1)
          .map((x) => x.id),
      };
    const suites = s.suites.filter((x) => x.id !== id);
    const rest = s.activeIds.filter((x) => x !== id);
    const activeIds = rest.length ? rest : suites.slice(0, 1).map((x) => x.id);
    return { suites, activeIds, visible: s.visible && activeIds.length > 0 };
  });
}

export function setCoverageVisible(visible: boolean) {
  useCoverage.setState((s) => ({ visible: visible && s.activeIds.length > 0 }));
}

export function setHideFullyCovered(hideFullyCovered: boolean) {
  useCoverage.setState({ hideFullyCovered });
}

export function setShowOnlyModified(showOnlyModified: boolean) {
  useCoverage.setState({ showOnlyModified });
}

export function resetCoverage() {
  useCoverage.setState({ suites: [], activeIds: [], visible: false });
}

/** Keeps the `coverageVisible` context key and the project tree badges in sync. */
export function syncCoverageViews(): () => void {
  const apply = (s: CoverageState) => {
    setContext("coverageVisible", s.visible);
    setContext("coverageSuites", s.suites.length > 0);
    const suite = s.visible ? activeSuite(s) : null;
    const root = useProject.getState().project?.root;
    const decorations = new Map<string, FileDecoration>();
    if (suite && root) {
      for (const [path, badge] of coverageBadges(coverageTree(suite.data, root, false)))
        decorations.set(path, { badge });
    }
    setFileDecorations("coverage", decorations);
  };
  apply(useCoverage.getState());
  const unsub = useCoverage.subscribe((s, prev) => {
    if (s.visible !== prev.visible || s.activeIds !== prev.activeIds || s.suites !== prev.suites) apply(s);
  });
  return () => {
    unsub();
    setFileDecorations("coverage", new Map());
  };
}

// ---------------------------------------------------------------------------
// Imported reports, remembered per project so "Manage Coverage Reports" lists
// them after a restart.

export interface ImportedReport {
  path: string;
  name: string;
  importedAt: number;
}

const IMPORTED_KEY = "openidea.coverage.imported.v1:";
const MAX_IMPORTED = 20;

export function importedReports(root: string | null = useProject.getState().project?.root ?? null): ImportedReport[] {
  if (!root) return [];
  try {
    const v: unknown = JSON.parse(globalThis.localStorage?.getItem(IMPORTED_KEY + root) ?? "[]");
    if (!Array.isArray(v)) return [];
    return v.filter(
      (r): r is ImportedReport =>
        !!r && typeof r.path === "string" && typeof r.name === "string" && typeof r.importedAt === "number",
    );
  } catch {
    return [];
  }
}

function saveImported(root: string, reports: ImportedReport[]) {
  try {
    globalThis.localStorage?.setItem(IMPORTED_KEY + root, JSON.stringify(reports.slice(0, MAX_IMPORTED)));
  } catch {
    /* storage unavailable */
  }
}

export function rememberImport(root: string, report: ImportedReport) {
  saveImported(root, [report, ...importedReports(root).filter((r) => r.path !== report.path)]);
}

export function forgetImport(path: string) {
  const root = useProject.getState().project?.root;
  if (root)
    saveImported(
      root,
      importedReports(root).filter((r) => r.path !== path),
    );
}

/** A row of "Manage Coverage Reports": a loaded suite, or an imported report not loaded now. */
export interface ReportEntry {
  key: string;
  name: string;
  /** Tool or file shown beside the name. */
  detail: string;
  time: number;
  suite: Suite | null;
  file: string | null;
}

export function reportEntries(suites: readonly Suite[], imported: readonly ImportedReport[]): ReportEntry[] {
  const out: ReportEntry[] = suites.map((s) => ({
    key: s.id,
    name: s.name,
    detail: s.file ?? s.data.runner,
    time: s.createdAt,
    suite: s,
    file: s.file ?? null,
  }));
  for (const r of imported) {
    if (suites.some((s) => s.file === r.path)) continue;
    out.push({ key: `file:${r.path}`, name: r.name, detail: r.path, time: r.importedAt, suite: null, file: r.path });
  }
  return out;
}
