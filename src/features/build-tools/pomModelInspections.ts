/**
 * Built-in Maven POM model inspections: required coordinates and versions, invalid scope /
 * packaging / optional values, duplicate definitions and unused properties.
 *
 * POM parsing and resolution live in `ide-build` (`maven::pom_model_problems_with`, exposed via
 * `maven_pom_model_problems`); this module publishes diagnostics per inspection, manages the
 * inspection profiles & linked-POM lifecycle, and provides Alt+Enter quick fixes.
 */
import { Compartment, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  intentionProviders,
  intentionsChanged,
  onEditorEvent,
  quickFixProviders,
  rangeToOffsets,
  whenSynced,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { isMavenPom } from "@/platform/buildFiles";
import { tx } from "@/platform/i18n";
import {
  inspectionProfile,
  MAVEN_DUPLICATE_DEFINITION_INSPECTION,
  MAVEN_DUPLICATE_DEFINITION_PRODUCER,
  MAVEN_INVALID_MODEL_VALUE_INSPECTION,
  MAVEN_INVALID_MODEL_VALUE_PRODUCER,
  MAVEN_MISSING_COORDINATE_INSPECTION,
  MAVEN_MISSING_COORDINATE_PRODUCER,
  MAVEN_MISSING_VERSION_INSPECTION,
  MAVEN_MISSING_VERSION_PRODUCER,
  MAVEN_UNKNOWN_ELEMENT_INSPECTION,
  MAVEN_UNKNOWN_ELEMENT_PRODUCER,
  MAVEN_UNUSED_PROPERTY_INSPECTION,
  MAVEN_UNUSED_PROPERTY_PRODUCER,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import {
  call,
  commands,
  isCancelled,
  isTauri,
  nextRequestId,
  onIdeEvent,
  type Diagnostic,
  type PomModelProblem,
  type PomModelProblemKind,
  type Range,
  type RequestId,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { mavenPomAtPath } from "./model";
import { dependencyRemovalRange, isPomTarget } from "./pomDuplicateDependencies";
import { useBuild } from "./store";

const MAX_LENGTH = 2_000_000;
const DELAY_MS = 200;
const ALTERNATE_POM_RE = /(?:^|[\\/])pom-[^\\/]+\.xml$/i;

const isStaticPomPath = (path: string) => isMavenPom(path) || ALTERNATE_POM_RE.test(path);

function isLinkedPomPath(path: string): boolean {
  const { model, root } = useBuild.getState();
  const projectRoot = useProject.getState().project?.root ?? null;
  if (!model?.maven?.projects?.length || !root || root !== projectRoot) return false;
  return mavenPomAtPath(model.maven.projects, root, path) !== null;
}

/** Each POM model problem kind maps to its own configurable inspection. */
const BY_KIND: Record<PomModelProblemKind, { inspection: string; producer: string; severity: Diagnostic["severity"] }> =
  {
    missingCoordinate: {
      inspection: MAVEN_MISSING_COORDINATE_INSPECTION,
      producer: MAVEN_MISSING_COORDINATE_PRODUCER,
      severity: "error",
    },
    missingVersion: {
      inspection: MAVEN_MISSING_VERSION_INSPECTION,
      producer: MAVEN_MISSING_VERSION_PRODUCER,
      severity: "error",
    },
    invalidValue: {
      inspection: MAVEN_INVALID_MODEL_VALUE_INSPECTION,
      producer: MAVEN_INVALID_MODEL_VALUE_PRODUCER,
      severity: "warning",
    },
    duplicateDefinition: {
      inspection: MAVEN_DUPLICATE_DEFINITION_INSPECTION,
      producer: MAVEN_DUPLICATE_DEFINITION_PRODUCER,
      severity: "warning",
    },
    unusedProperty: {
      inspection: MAVEN_UNUSED_PROPERTY_INSPECTION,
      producer: MAVEN_UNUSED_PROPERTY_PRODUCER,
      severity: "warning",
    },
    unknownElement: {
      inspection: MAVEN_UNKNOWN_ELEMENT_INSPECTION,
      producer: MAVEN_UNKNOWN_ELEMENT_PRODUCER,
      severity: "error",
    },
  };

const ALL_PRODUCERS = Object.values(BY_KIND).map((b) => b.producer);
const inspectionEnabled = (id: string) => inspectionProfile()[id]?.enabled !== false;

/** Formats a backend finding as an editor diagnostic message. */
export function pomModelMessage(p: PomModelProblem): string {
  switch (p.kind) {
    case "missingCoordinate":
      return tx`Missing <${p.detail}> in <${p.container ?? "dependency"}>`;
    case "missingVersion":
      return p.suggestedVersion
        ? tx`Dependency '${p.detail}' has no version (managed: ${p.suggestedVersion})`
        : tx`Dependency '${p.detail}' has no version`;
    case "invalidValue":
      return tx`Invalid ${p.detail} '${p.value ?? ""}'`;
    case "duplicateDefinition":
      return tx`Duplicate ${p.detail} '${p.value ?? ""}' (first declared on line ${p.firstLine ?? 1})`;
    case "unusedProperty":
      return tx`Unused property '${p.detail}'`;
    case "unknownElement":
      return p.value
        ? tx`Unknown element <${p.detail}> in <${p.container ?? "project"}> (did you mean <${p.value}>?)`
        : tx`Unknown element <${p.detail}> in <${p.container ?? "project"}>`;
  }
}

/** Groups backend findings into diagnostics keyed by their inspection producer. */
export function pomModelDiagnosticsByProducer(problems: readonly PomModelProblem[]): Map<string, Diagnostic[]> {
  const out = new Map<string, Diagnostic[]>();
  for (const producer of ALL_PRODUCERS) out.set(producer, []);
  for (const problem of problems) {
    const meta = BY_KIND[problem.kind];
    if (!inspectionEnabled(meta.inspection)) continue;
    out.get(meta.producer)!.push({
      range: problem.range,
      severity: meta.severity,
      message: pomModelMessage(problem),
      source: "Maven",
      code: null,
    });
  }
  return out;
}

interface ResolvedProblem {
  from: number;
  to: number;
  elementFrom: number | null;
  elementTo: number | null;
  insertAt: number | null;
  problem: PomModelProblem;
}

function validOffsets(doc: Text, range: Range): { from: number; to: number } | null {
  if (
    !Number.isInteger(range.start.line) ||
    !Number.isInteger(range.end.line) ||
    range.start.line < 0 ||
    range.end.line < range.start.line ||
    range.end.line >= doc.lines
  ) {
    return null;
  }
  const offsets = rangeToOffsets(doc, range);
  return offsets.from >= 0 && offsets.to >= offsets.from ? offsets : null;
}

function resolveProblems(doc: Text, problems: readonly PomModelProblem[]): ResolvedProblem[] {
  const out: ResolvedProblem[] = [];
  for (const problem of problems) {
    const range = validOffsets(doc, problem.range);
    if (!range) continue;
    const element = problem.element ? validOffsets(doc, problem.element) : null;
    const insert = problem.insertAt ? validOffsets(doc, { start: problem.insertAt, end: problem.insertAt }) : null;
    out.push({
      ...range,
      elementFrom: element?.from ?? null,
      elementTo: element?.to ?? null,
      insertAt: insert?.from ?? null,
      problem,
    });
  }
  return out;
}

/** Insertion of a missing child element just before the parent's closing tag. */
export function childElementInsert(
  doc: Text,
  insertAt: number,
  tag: string,
  value = "",
): { from: number; to: number; insert: string; cursor: number } | null {
  if (insertAt < 0 || insertAt > doc.length) return null;
  const line = doc.lineAt(insertAt);
  const before = doc.sliceString(line.from, insertAt);
  if (!/^[ \t]*$/.test(before)) return null;
  const indent = before + "  ";
  const nl = doc.toString().includes("\r\n") ? "\r\n" : "\n";
  const insert = `${nl}${indent}<${tag}>${value}</${tag}>${nl}${before}`;
  return { from: line.from, to: insertAt, insert, cursor: line.from + insert.indexOf(`>${value}</`) + 1 };
}

function fixForEntry(view: EditorView, entry: ResolvedProblem): ContributedIntention | null {
  const { problem } = entry;
  const meta = BY_KIND[problem.kind];
  if (view.state.readOnly || !inspectionEnabled(meta.inspection)) return null;
  const doc = view.state.doc;

  if ((problem.kind === "missingCoordinate" || problem.kind === "missingVersion") && entry.insertAt !== null) {
    const tag = problem.kind === "missingVersion" ? "version" : problem.detail;
    const value = problem.kind === "missingVersion" ? (problem.suggestedVersion ?? "") : "";
    const insert = childElementInsert(doc, entry.insertAt, tag, value);
    if (!insert) return null;
    const label =
      problem.kind === "missingVersion" && problem.suggestedVersion
        ? tx`Add version '${problem.suggestedVersion}'`
        : tx`Add <${tag}>`;
    return {
      id: `maven.pomModel.add:${problem.kind}:${entry.from}`,
      label,
      quickFix: true,
      emphasis: true,
      run: () => {
        if (view.state.doc !== doc) return;
        view.dispatch({
          changes: { from: insert.from, to: insert.to, insert: insert.insert },
          selection: { anchor: insert.cursor },
          userEvent: "input.quickFix",
        });
      },
    };
  }

  if (
    (problem.kind === "duplicateDefinition" || problem.kind === "unusedProperty") &&
    entry.elementFrom !== null &&
    entry.elementTo !== null
  ) {
    const remove = dependencyRemovalRange(doc, entry.elementFrom, entry.elementTo);
    const label =
      problem.kind === "unusedProperty"
        ? tx`Remove unused property '${problem.detail}'`
        : tx`Remove duplicate ${problem.detail}`;
    return {
      id: `maven.pomModel.remove:${problem.kind}:${entry.from}`,
      label,
      quickFix: true,
      run: () => {
        if (view.state.doc !== doc) return;
        view.dispatch({
          changes: { from: remove.from, to: remove.to, insert: "" },
          userEvent: "delete.quickFix",
        });
      },
    };
  }
  return null;
}

function fixesForRange(view: EditorView, from: number, to: number): ContributedIntention[] {
  const entries = view.state.field(problemsField, false);
  if (!entries?.length) return [];
  const out: ContributedIntention[] = [];
  for (const entry of entries) {
    const overlaps = from === to ? from >= entry.from && from <= entry.to : from < entry.to && to > entry.from;
    if (!overlaps) continue;
    const fix = fixForEntry(view, entry);
    if (fix) out.push(fix);
  }
  return out;
}

const setProblems = StateEffect.define<readonly ResolvedProblem[]>();

const problemsField = StateField.define<readonly ResolvedProblem[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setProblems)) return e.value;
    if (tr.docChanged) return [];
    return value;
  },
});

/** How many open editors show each POM path: diagnostics clear when the last one closes. */
const viewers = new Map<string, number>();

function activePomModelExtension(doc: EditorDocContext): Extension {
  const plugin = ViewPlugin.define((view) => {
    const initialRoot = useProject.getState().project?.root;
    let prevMaven = useBuild.getState().model?.maven;
    viewers.set(doc.path, (viewers.get(doc.path) ?? 0) + 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let inFlight: RequestId | undefined;
    let disposed = false;
    let destroyed = false;

    const cancelInFlight = () => {
      if (inFlight !== undefined) {
        const id = inFlight;
        inFlight = undefined;
        void Promise.resolve(commands.cancelRequest(id)).catch(() => {});
      }
    };

    const clearLocal = () => {
      for (const producer of ALL_PRODUCERS) setFileDiagnostics(doc.path, producer, []);
      queueMicrotask(() => {
        if (!destroyed) view.dispatch({ effects: [setProblems.of([]), intentionsChanged.of(null)] });
      });
    };

    const refresh = async () => {
      if (disposed || destroyed || useProject.getState().project?.root !== initialRoot) return;
      const gen = ++generation;
      cancelInFlight();
      const currentDoc = view.state.doc;
      const anyEnabled = Object.values(BY_KIND).some((m) => inspectionEnabled(m.inspection));
      if (!isTauri() || !anyEnabled || currentDoc.length > MAX_LENGTH || !currentDoc.toString().includes("<project")) {
        clearLocal();
        return;
      }
      const request = nextRequestId();
      inFlight = request;
      try {
        await whenSynced(view);
        if (
          disposed ||
          destroyed ||
          gen !== generation ||
          inFlight !== request ||
          view.state.doc !== currentDoc ||
          useProject.getState().project?.root !== initialRoot
        ) {
          return;
        }
        const raw = await call(commands.mavenPomModelProblems(doc.path, request));
        if (
          disposed ||
          destroyed ||
          gen !== generation ||
          inFlight !== request ||
          view.state.doc !== currentDoc ||
          useProject.getState().project?.root !== initialRoot
        ) {
          return;
        }
        const grouped = pomModelDiagnosticsByProducer(raw);
        for (const producer of ALL_PRODUCERS) {
          setFileDiagnostics(doc.path, producer, grouped.get(producer) ?? []);
        }
        view.dispatch({ effects: [setProblems.of(resolveProblems(currentDoc, raw)), intentionsChanged.of(null)] });
      } catch (e) {
        if (isCancelled(e)) return;
        if (disposed || destroyed || gen !== generation || inFlight !== request) return;
        console.debug("[POM model inspections]", e);
        clearLocal();
      } finally {
        if (inFlight === request) inFlight = undefined;
      }
    };

    const schedule = (delay = DELAY_MS) => {
      if (disposed || destroyed || useProject.getState().project?.root !== initialRoot) return;
      clearTimeout(timer);
      generation++;
      cancelInFlight();
      timer = setTimeout(() => void refresh(), delay);
    };

    const offEditor = onEditorEvent((event) => {
      if (
        (event.type === "docChanged" || event.type === "docSaved") &&
        event.path !== doc.path &&
        isPomTarget(event.path)
      ) {
        schedule(500);
      }
    });
    const offFiles = onIdeEvent("fsChanged", (event) => {
      if ([...event.created, ...event.modified, ...event.removed].some(isPomTarget)) schedule(500);
    });
    const offRoots = onIdeEvent("projectRootsChanged", () => schedule(300));
    const offSettings = onIdeEvent("settingsChanged", (event) => {
      if (event.key.startsWith("languages.java.")) schedule(300);
    });
    const offBuild = useBuild.subscribe((state) => {
      if (state.model?.maven === prevMaven) return;
      prevMaven = state.model?.maven;
      schedule(300);
    });

    const stopListeners = () => {
      offEditor();
      offFiles();
      offRoots();
      offSettings();
      offBuild();
      offProfile();
    };

    const stopForProjectSwitch = () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      generation++;
      cancelInFlight();
      stopListeners();
      clearLocal();
    };

    const offProject = useProject.subscribe((state, prev) => {
      if (state.project?.root !== initialRoot) {
        stopForProjectSwitch();
        return;
      }
      if (state.project?.trusted !== prev.project?.trusted) {
        clearTimeout(timer);
        generation++;
        cancelInFlight();
        if (state.project?.trusted === false) clearLocal();
        else schedule(0);
      }
    });
    const offProfile = subscribeInspectionProfile(() => {
      if (disposed || destroyed || useProject.getState().project?.root !== initialRoot) return;
      clearTimeout(timer);
      void refresh();
    });

    void refresh();

    return {
      update: (u: ViewUpdate) => {
        if (!u.docChanged || disposed || destroyed) return;
        schedule(DELAY_MS);
      },
      destroy: () => {
        disposed = true;
        destroyed = true;
        clearTimeout(timer);
        generation++;
        cancelInFlight();
        stopListeners();
        offProject();
        const remaining = (viewers.get(doc.path) ?? 1) - 1;
        if (remaining > 0) viewers.set(doc.path, remaining);
        else {
          viewers.delete(doc.path);
          for (const producer of ALL_PRODUCERS) setFileDiagnostics(doc.path, producer, []);
        }
      },
    };
  });

  return [
    problemsField,
    plugin,
    quickFixProviders.of((view, from, to) => fixesForRange(view, from, to)),
    intentionProviders.of((view) => {
      const sel = view.state.selection.main;
      return fixesForRange(view, sel.from, sel.to);
    }),
  ];
}

export function pomModelInspectionsExtension(doc: EditorDocContext): Extension {
  if (doc.virtual || doc.readOnly || doc.doc < 0) return [];
  if (isStaticPomPath(doc.path)) return activePomModelExtension(doc);
  if (!doc.path.toLowerCase().endsWith(".xml")) return [];

  const slot = new Compartment();
  const initialActive = isLinkedPomPath(doc.path);
  const gate = ViewPlugin.define((view) => {
    let disposed = false;
    let queued = false;
    const sync = () => {
      if (disposed || queued) return;
      const applied = view.state.field(problemsField, false) !== undefined;
      if (isLinkedPomPath(doc.path) === applied) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (disposed) return;
        const desired = isLinkedPomPath(doc.path);
        const currentApplied = view.state.field(problemsField, false) !== undefined;
        if (desired === currentApplied) return;
        view.dispatch({ effects: slot.reconfigure(desired ? activePomModelExtension(doc) : []) });
      });
    };
    const offBuild = useBuild.subscribe(sync);
    const offProject = useProject.subscribe(sync);
    sync();
    return {
      destroy: () => {
        disposed = true;
        offBuild();
        offProject();
      },
    };
  });
  return [slot.of(initialActive ? activePomModelExtension(doc) : []), gate];
}
