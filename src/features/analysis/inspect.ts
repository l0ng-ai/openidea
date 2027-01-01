/**
 * Inspect Code: batch language-server diagnostics over a scope, grouped
 * like IDEA's Inspection Results (severity → inspection → file → problem).
 */
import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import { whenAllSynced } from "@/editor/api";
import { followEdits, keepReported, resultAt, type ResultRange } from "@/editor/resultPositions";
import {
  call,
  commands,
  isTauri,
  nextRequestId,
  onIdeEvent,
  type Diagnostic,
  type FileEntry,
  type InspectEvent,
  type InspectSummary,
  type RequestId,
  type SearchScope,
} from "@/platform/ipc";
import {
  activeProfileId,
  applyProfileMixed,
  applyProfileSeverity,
  noteDiagnosticCodes,
  profileOverrides,
  producerOf,
  type ProfileId,
  type ProfileOverrides,
} from "@/platform/inspections";
import { basename, samePath, useProject } from "@/platform/project";
import { notifications, toolWindowService } from "@/workbench/contributions";
import { escapeScopeGlob, maskMatcher, maskScopePattern } from "./mask";
import { describeScope, resolveScope, type ScopeChoice } from "./scope";

export type SeverityKey = "error" | "warning" | "info";

export interface InspectionProblem {
  path: string;
  relPath: string;
  d: Diagnostic;
}

export interface InspectionFileGroup {
  path: string;
  relPath: string;
  problems: InspectionProblem[];
}

export interface InspectionKindGroup {
  /** `source` or `source(code)`, e.g. `eslint(no-unused-vars)`. */
  kind: string;
  count: number;
  files: InspectionFileGroup[];
}

export interface InspectionSeverityGroup {
  severity: SeverityKey;
  count: number;
  kinds: InspectionKindGroup[];
}

export interface InspectedFileResult {
  path: string;
  relPath: string;
  diagnostics: Diagnostic[];
}

/** One inspection, named by the producer its diagnostics arrive under and, when the inspection is one of a producer's codes, the code. */
export interface InspectionTarget {
  producer: string;
  code?: string;
}

/** `files` reduced to the diagnostics of `target`, with the profile's severity for it applied (an inspection the profile turns off still runs). */
export function filterInspectionFiles(
  files: Iterable<InspectedFileResult>,
  target: InspectionTarget,
  profile: ProfileOverrides,
): InspectedFileResult[] {
  const out: InspectedFileResult[] = [];
  for (const file of files) {
    const kept = file.diagnostics.filter(
      (d) => producerOf(d) === target.producer && (!target.code || d.code === target.code),
    );
    if (!kept.length) continue;
    const diagnostics = applyProfileSeverity(profile, target.producer, kept);
    out.push({ path: file.path, relPath: file.relPath, diagnostics: [...diagnostics] });
  }
  return out;
}

const SEVERITY_ORDER: SeverityKey[] = ["error", "warning", "info"];

export const severityKey = (d: Diagnostic): SeverityKey => (d.severity === "hint" ? "info" : d.severity);

export function kindOf(d: Diagnostic): string {
  const source = d.source || "Language server";
  return d.code ? `${source}(${d.code})` : source;
}

/** Groups results by severity, then inspection kind, then file (all sorted). */
export function groupInspection(files: Iterable<InspectedFileResult>): InspectionSeverityGroup[] {
  const tree = new Map<SeverityKey, Map<string, Map<string, InspectionFileGroup>>>();
  for (const f of files) {
    for (const d of f.diagnostics) {
      const sev = severityKey(d);
      let kinds = tree.get(sev);
      if (!kinds) tree.set(sev, (kinds = new Map()));
      const kind = kindOf(d);
      let byFile = kinds.get(kind);
      if (!byFile) kinds.set(kind, (byFile = new Map()));
      let group = byFile.get(f.path);
      if (!group) byFile.set(f.path, (group = { path: f.path, relPath: f.relPath, problems: [] }));
      group.problems.push({ path: f.path, relPath: f.relPath, d });
    }
  }
  const pos = (p: InspectionProblem) => [p.d.range.start.line, p.d.range.start.col] as const;
  return SEVERITY_ORDER.filter((s) => tree.has(s)).map((severity) => {
    const kinds = [...tree.get(severity)!.entries()]
      .map(([kind, byFile]) => {
        const groups = [...byFile.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
        for (const g of groups) g.problems.sort((a, b) => pos(a)[0] - pos(b)[0] || pos(a)[1] - pos(b)[1]);
        return { kind, count: groups.reduce((n, g) => n + g.problems.length, 0), files: groups };
      })
      .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
    return { severity, count: kinds.reduce((n, k) => n + k.count, 0), kinds };
  });
}

export interface InspectState {
  running: boolean;
  total: number;
  done: number;
  /** Unfiltered server results, retained so disabled inspections can be restored and the run's mask reapplied. */
  rawFiles: Map<string, InspectedFileResult>;
  /** Files with problems, by path. */
  files: Map<string, InspectedFileResult>;
  summary: InspectSummary | null;
  scopeLabel: string | null;
  error: string | null;
  /** Scope of the last run (Rerun). */
  last: ScopeChoice | null;
  /** Inspection profile of the last run. */
  profile: ProfileId | null;
  /** The single inspection the last run was limited to (Run Inspection by Name); null: the whole profile. */
  inspection: InspectionTarget | null;
  /** File name mask of the last run; empty for every file. */
  mask: string;
  /**
   * The mask could not narrow the scope on the backend (an unreadable directory outside the
   * project); only the results are filtered, so the summary's file counts cover the whole scope.
   */
  maskFallback: boolean;
  /** Problems excluded from the results (⌫), by `problemId`. */
  excluded: ReadonlySet<string>;
  /** Groups opened (true) or closed by hand, by tree key; they override `expandAll`. */
  toggled: ReadonlyMap<string, boolean>;
  /** Expand All (true) or Collapse All (false) in this run; null: groups open to the default depth. */
  expandAll: boolean | null;
}

const initialInspection = (): InspectState => ({
  running: false,
  total: 0,
  done: 0,
  rawFiles: new Map(),
  files: new Map(),
  summary: null,
  scopeLabel: null,
  error: null,
  last: null,
  profile: null,
  inspection: null,
  mask: "",
  maskFallback: false,
  excluded: new Set(),
  toggled: new Map(),
  expandAll: null,
});

/** Stable identity of a problem across regroupings. */
export const problemId = (p: InspectionProblem) =>
  `${p.path}\u0000${p.d.range.start.line}:${p.d.range.start.col}\u0000${kindOf(p.d)}\u0000${p.d.message}`;

/** Whether a finished run has problems to export (not excluded). */
export const canExportInspection = ({ running, files, excluded }: InspectState): boolean =>
  !running &&
  [...files.values()].some(({ path, relPath, diagnostics }) =>
    diagnostics.some((d) => !excluded.has(problemId({ path, relPath, d }))),
  );

/** Excludes `problems`, or includes them again when all are excluded already. */
export function toggleExcludedProblems(problems: readonly InspectionProblem[]) {
  const ids = problems.map(problemId);
  const excluded = new Set(useInspection.getState().excluded);
  if (ids.every((id) => excluded.has(id))) ids.forEach((id) => excluded.delete(id));
  else ids.forEach((id) => excluded.add(id));
  useInspection.setState({ excluded });
}

export const useInspection = create<InspectState>(initialInspection);

/** Rebuild from server diagnostics rather than previously overridden severities. */
function projectResults(
  rawFiles: Map<string, InspectedFileResult>,
  profileId: ProfileId,
  inspection?: InspectionTarget | null,
  mask = "",
) {
  const profile = profileOverrides(profileId);
  const matchesMask = maskMatcher(mask);
  if (inspection) {
    const files = new Map<string, InspectedFileResult>();
    for (const file of filterInspectionFiles(rawFiles.values(), inspection, profile)) {
      if (matchesMask(basename(file.path))) files.set(file.path, file);
    }
    return { files, problems: [...files.values()].reduce((n, f) => n + f.diagnostics.length, 0) };
  }
  const files = new Map<string, InspectedFileResult>();
  for (const [path, file] of rawFiles) {
    if (!matchesMask(basename(path))) continue;
    const diagnostics = applyProfileMixed(profile, file.diagnostics);
    if (diagnostics.length) files.set(path, { ...file, diagnostics });
  }
  return { files, problems: [...files.values()].reduce((n, f) => n + f.diagnostics.length, 0) };
}

/** Keep both completed and streaming results in sync with edits to their chosen profile. */
export function installInspectionProfileSync() {
  return useProject.subscribe((state, prev) => {
    if (state.settings?.inspections === prev.settings?.inspections) return;
    const { rawFiles, profile, inspection, mask, summary } = useInspection.getState();
    if (profile === null) return;
    const { files, problems } = projectResults(rawFiles, profile, inspection, mask);
    useInspection.setState({ files, summary: summary ? { ...summary, problems } : null });
  });
}

let inflight: RequestId | null = null;
/** What the last run found so far, also what `rawFiles` doesn't show yet. */
let foundFiles: ReadonlyMap<string, InspectedFileResult> = new Map();

const places = new WeakMap<InspectedFileResult, readonly ResultRange[]>();
/** Where the problems of `file` are. By range object: a severity from the profile copies the diagnostic. */
function placesIn(file: InspectedFileResult): readonly ResultRange[] {
  let list = places.get(file);
  if (!list) places.set(file, (list = file.diagnostics.map((d) => resultAt(d.range))));
  return list;
}

/** When a file was last edited, and the servers that reported its problems after that. */
const edited = new Map<string, { at: number; reported: Set<string> }>();

/** Keeps track of the servers' reports, for `mayPredateEdit`. */
export function installInspectionReports() {
  return onIdeEvent("diagnostics", (e) => edited.get(e.path)?.reported.add(e.source));
}

/**
 * Whether `d` can be from the text before the last edit. For an open file the backend answers with what a server
 * reported last, without the version. A report right after an edit can still be for the text before it, and a server
 * need not report again when nothing changed for it: so 2 s for the first, and no more than 10 s without a report.
 */
function mayPredateEdit(path: string, d: Diagnostic): boolean {
  const last = edited.get(path);
  if (!last) return false;
  const age = performance.now() - last.at;
  return age < 2000 || (age < 10_000 && !last.reported.has(producerOf(d)));
}

followEdits((path) => {
  edited.set(path, { at: performance.now(), reported: new Set() });
  const file = foundFiles.get(path);
  return file ? [placesIn(file)] : [];
});

export function cancelInspection() {
  if (inflight === null) return;
  void commands.cancelRequest(inflight).catch(() => undefined);
}

/** The window switched projects: stops the run and forgets its results. */
export function resetInspection() {
  cancelInspection();
  inflight = null;
  foundFiles = new Map();
  edited.clear();
  useInspection.setState(initialInspection());
}

const normPath = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "");

/** `directory` relative to `root` (`""` for the root), or null when it lies outside it. */
function projectRelativeDir(root: string, directory: string): string | null {
  const rootPath = normPath(root);
  let dirPath = normPath(directory);
  if (!rootPath || !dirPath) return null;
  if (samePath(rootPath, dirPath)) return "";
  if (/^([A-Za-z]:)?\//.test(dirPath)) {
    const comparable = (path: string) => (/^[A-Za-z]:\//.test(path) ? path.toLowerCase() : path);
    if (!comparable(dirPath).startsWith(`${comparable(rootPath)}/`)) return null;
    dirPath = dirPath.slice(rootPath.length + 1);
  } else {
    dirPath = dirPath.replace(/^\.\//, "");
  }
  if (!dirPath) return "";
  const parts = dirPath.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return dirPath;
}

/** Absolute path of a directory scope choice, for walking a directory outside the project. */
function absoluteDir(root: string, directory: string): string {
  const dir = normPath(directory.trim());
  if (/^([A-Za-z]:)?\//.test(dir)) return dir;
  const base = normPath(root);
  return base ? `${base}/${dir.replace(/^\.\//, "")}` : dir;
}

/** Files under `dir` matching the mask, walking it like the backend's directory scope. */
async function listDirectoryFiles(dir: string, matches: (name: string) => boolean): Promise<string[] | null> {
  const out: string[] = [];
  const queue = [dir];
  let first = true;
  while (queue.length) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- each directory read supplies the next queue entries
      const entries: FileEntry[] = await call(commands.fsReadDir(queue.shift()!));
      first = false;
      for (const entry of entries) {
        if (entry.kind === "symlink" || entry.name === ".git") continue;
        if (entry.kind === "dir") {
          if (!entry.ignored && !entry.excluded) queue.push(entry.path);
        } else if (matches(entry.name)) out.push(entry.path);
      }
    } catch {
      // An unreadable root falls back to the broad scope; unreadable subdirectories are skipped like the backend walk.
      if (first) return null;
    }
  }
  return out.sort();
}

/**
 * Narrows a scope to a file mask, so `Started`, the per-file events and the
 * summary's inspected/failed/skipped counts cover only mask-matching files.
 * `null` when the scope cannot be narrowed and the caller filters in the UI.
 */
export async function narrowScopeForMask(scope: SearchScope, mask: string, root: string): Promise<SearchScope | null> {
  const pattern = maskScopePattern(mask);
  switch (scope.kind) {
    case "project":
      return { kind: "pattern", pattern };
    case "files": {
      const matches = maskMatcher(mask);
      return { kind: "files", paths: scope.paths.filter((path) => matches(basename(path))) };
    }
    case "pattern":
      return { kind: "pattern", pattern: `(${scope.pattern}) && (${pattern})` };
    case "directory": {
      const rel = projectRelativeDir(root, scope.path);
      if (rel !== null)
        return {
          kind: "pattern",
          pattern: rel ? `(file:${escapeScopeGlob(rel)}//*) && (${pattern})` : pattern,
        };
      const files = await listDirectoryFiles(absoluteDir(root, scope.path), maskMatcher(mask));
      return files ? { kind: "files", paths: files } : null;
    }
    default:
      return null;
  }
}

/**
 * Inspect Code over `choice` with `profileId` (default: the profile in effect); with
 * `inspection`, only that inspection's problems are shown; `mask` limits the files by
 * name (`*.py, !*.min.js`), applied before the backend inspects them.
 */
export async function runInspection(
  choice: ScopeChoice,
  profileId: ProfileId = activeProfileId(),
  inspection: InspectionTarget | null = null,
  mask = "",
): Promise<void> {
  const trimmedMask = mask.trim();
  const scope = await resolveScope(choice);
  if (typeof scope === "string") {
    notifications().notify({ group: "analysis", level: "warning", title: "Inspect Code", body: scope });
    return;
  }
  cancelInspection();
  const id = nextRequestId();
  inflight = id;
  const label = describeScope(choice, scope);
  useInspection.setState({
    running: true,
    total: 0,
    done: 0,
    rawFiles: new Map(),
    files: new Map(),
    summary: null,
    error: null,
    scopeLabel: trimmedMask ? `${label} (${trimmedMask})` : label,
    // Rerun repeats this run's scope: "Current file" stays the file inspected now.
    last: choice.kind === "file" && scope.kind === "files" ? { ...choice, file: scope.paths[0] } : choice,
    profile: profileId,
    inspection,
    mask: trimmedMask,
    maskFallback: false,
    excluded: new Set(),
    toggled: new Map(),
    expandAll: null,
  });
  toolWindowService().show("inspection");
  if (!isTauri()) {
    useInspection.setState({ running: false, error: "Inspect Code needs the desktop app" });
    return;
  }
  const root = useProject.getState().project?.root ?? "";
  const narrowed = trimmedMask ? await narrowScopeForMask(scope, trimmedMask, root) : scope;
  if (inflight !== id) return;
  const maskFallback = Boolean(trimmedMask) && narrowed === null;
  const maskScoped = !maskFallback;
  if (maskFallback) useInspection.setState({ maskFallback: true });
  const found = new Map<string, InspectedFileResult>();
  foundFiles = found;
  const matchesMask = maskMatcher(trimmedMask);
  let maskedDone = 0;
  let startedTotal = 0;
  let flush: ReturnType<typeof setTimeout> | null = null;
  const publish = () => {
    flush = null;
    if (inflight === id)
      useInspection.setState({
        rawFiles: new Map(found),
        files: projectResults(found, profileId, inspection, trimmedMask).files,
      });
  };
  await whenAllSynced();
  if (inflight !== id) return;
  const channel = new Channel<InspectEvent>();
  channel.onmessage = (ev) => {
    if (inflight !== id) return;
    switch (ev.type) {
      case "started":
        startedTotal = ev.total;
        // A narrowed mask scope counts only matching served files; a broad fallback stays indeterminate.
        useInspection.setState({ total: maskScoped ? ev.total : 0 });
        break;
      case "file": {
        for (const d of ev.file.diagnostics) if (d.code) noteDiagnosticCodes(producerOf(d), [d]);
        found.set(ev.file.path, ev.file);
        keepReported(placesIn(ev.file).filter((_, i) => mayPredateEdit(ev.file.path, ev.file.diagnostics[i]!)));
        if (trimmedMask) {
          // A File event finishes a mask-matching file, whether it was inspected, had no server or failed.
          if (matchesMask(basename(ev.file.path))) maskedDone++;
          useInspection.setState({ done: maskedDone });
        } else {
          useInspection.setState({ done: ev.done });
        }
        flush ??= setTimeout(publish, 150);
        break;
      }
      case "done": {
        const { files, problems } = projectResults(found, profileId, inspection, trimmedMask);
        if (flush) clearTimeout(flush);
        inflight = null;
        // With a narrowed mask scope the summary's files/failed/skipped already cover only
        // mask-matching files. In the fallback they span the whole scope and the view hides them
        // (`maskFallback`) instead of showing counts that disagree with the filtered results.
        useInspection.setState({
          running: false,
          rawFiles: new Map(found),
          files,
          ...(trimmedMask ? { total: maskScoped ? startedTotal || maskedDone : 0, done: maskedDone } : {}),
          // Problems the profile and chosen inspection kept, not all the servers reported.
          summary: { ...ev.summary, problems },
        });
        break;
      }
    }
  };
  try {
    await call(commands.inspectCode(id, narrowed ?? scope, channel));
  } catch (e) {
    if (inflight === id) {
      inflight = null;
      useInspection.setState({ running: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
}

export function rerunInspection() {
  const { last, profile, inspection, mask } = useInspection.getState();
  if (last) void runInspection(last, profile ?? undefined, inspection, mask);
}
