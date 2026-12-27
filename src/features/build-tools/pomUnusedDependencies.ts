/**
 * Built-in inspection for declared `<dependency>` entries no source or resource of the module
 * references. The package/reference matching lives in `ide-build` (`maven::unused_dependencies`,
 * exposed via `maven_unused_dependencies`); this module publishes diagnostics, manages the
 * inspection profile & linked-POM lifecycle, and provides the **Remove unused dependency** fix.
 */
import { Compartment, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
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
import { tx } from "@/platform/i18n";
import {
  inspectionProfile,
  MAVEN_UNUSED_DEPENDENCY_INSPECTION,
  MAVEN_UNUSED_DEPENDENCY_PRODUCER,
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
  type PomUnusedDependency,
  type Range,
  type RequestId,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { mavenPomAtPath } from "./model";
import { dependencyRemovalRange, isPomTarget } from "./pomDuplicateDependencies";
import { useBuild } from "./store";

const MAX_LENGTH = 2_000_000;
const DELAY_MS = 300;
const ALTERNATE_POM_RE = /(?:^|[\\/])pom-[^\\/]+\.xml$/i;

interface ResolvedUnused {
  openFrom: number;
  openTo: number;
  from: number;
  to: number;
  raw: PomUnusedDependency;
}

function isStaticPomPath(path: string): boolean {
  return /(?:^|[\\/])pom\.xml$/i.test(path) || ALTERNATE_POM_RE.test(path) || /\.pom$/i.test(path);
}

function isLinkedPomPath(path: string): boolean {
  const { model, root } = useBuild.getState();
  const projectRoot = useProject.getState().project?.root ?? null;
  if (!model?.maven?.projects?.length || !root || root !== projectRoot) return false;
  return mavenPomAtPath(model.maven.projects, root, path) !== null;
}

function validRangeOffsets(doc: Text, range: Range): { from: number; to: number } | null {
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
  return offsets.from < offsets.to ? offsets : null;
}

function resolveUnused(doc: Text, findings: readonly PomUnusedDependency[]): ResolvedUnused[] {
  const out: ResolvedUnused[] = [];
  for (const raw of findings) {
    const open = validRangeOffsets(doc, raw.openTag);
    const elem = validRangeOffsets(doc, raw.element);
    if (!open || !elem) continue;
    out.push({ openFrom: open.from, openTo: open.to, from: elem.from, to: elem.to, raw });
  }
  return out;
}

/** Formats backend findings as editor diagnostics. */
export function pomUnusedDependencyDiagnostics(findings: readonly PomUnusedDependency[]): Diagnostic[] {
  return findings.map((finding) => ({
    range: finding.openTag,
    severity: "warning" as const,
    message: tx`Unused declared dependency '${finding.groupId}:${finding.artifactId}'`,
    source: "Maven",
    code: null,
  }));
}

const setUnused = StateEffect.define<readonly ResolvedUnused[]>();

const unusedField = StateField.define<readonly ResolvedUnused[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setUnused)) return e.value;
    if (tr.docChanged) return [];
    return value;
  },
});

const inspectionEnabled = () => inspectionProfile()[MAVEN_UNUSED_DEPENDENCY_INSPECTION]?.enabled !== false;

function fixesForRange(view: EditorView, from: number, to: number, fullBlock: boolean): ContributedIntention[] {
  if (view.state.readOnly || !inspectionEnabled()) return [];
  const entries = view.state.field(unusedField, false);
  if (!entries?.length) return [];
  const doc = view.state.doc;
  const out: ContributedIntention[] = [];
  for (const finding of entries) {
    const hitFrom = fullBlock ? finding.from : finding.openFrom;
    const hitTo = fullBlock ? finding.to : finding.openTo;
    const overlaps = from === to ? from >= hitFrom && from <= hitTo : from < hitTo && to > hitFrom;
    if (!overlaps) continue;
    const remove = dependencyRemovalRange(doc, finding.from, finding.to);
    out.push({
      id: `maven.removeUnusedDependency:${finding.from}`,
      label: tx("Remove unused dependency"),
      quickFix: true,
      emphasis: true,
      run: () => {
        if (view.state.doc !== doc) return;
        view.dispatch({
          changes: { from: remove.from, to: remove.to, insert: "" },
          userEvent: "delete.quickFix",
        });
      },
    });
  }
  return out;
}

const viewers = new Map<string, number>();

function activePomUnusedExtension(doc: EditorDocContext): Extension {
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
      setFileDiagnostics(doc.path, MAVEN_UNUSED_DEPENDENCY_PRODUCER, []);
      queueMicrotask(() => {
        if (!destroyed) view.dispatch({ effects: [setUnused.of([]), intentionsChanged.of(null)] });
      });
    };

    const refresh = async () => {
      if (disposed || destroyed || useProject.getState().project?.root !== initialRoot) return;
      const gen = ++generation;
      cancelInFlight();
      const currentDoc = view.state.doc;
      if (!isTauri() || !inspectionEnabled() || currentDoc.length > MAX_LENGTH) {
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
        const raw = await call(commands.mavenUnusedDependencies(doc.path, request));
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
        const resolved = resolveUnused(currentDoc, raw);
        setFileDiagnostics(
          doc.path,
          MAVEN_UNUSED_DEPENDENCY_PRODUCER,
          pomUnusedDependencyDiagnostics(resolved.map((entry) => entry.raw)),
        );
        view.dispatch({ effects: [setUnused.of(resolved), intentionsChanged.of(null)] });
      } catch (e) {
        if (isCancelled(e)) return;
        if (disposed || destroyed || gen !== generation || inFlight !== request) return;
        console.debug("[POM unused dependencies]", e);
        setFileDiagnostics(doc.path, MAVEN_UNUSED_DEPENDENCY_PRODUCER, []);
        if (view.state.doc === currentDoc) {
          view.dispatch({ effects: [setUnused.of([]), intentionsChanged.of(null)] });
        }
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
        (isPomTarget(event.path) || /\.(?:java|kt|scala|groovy|xml|properties|ya?ml)$/i.test(event.path))
      ) {
        schedule(700);
      }
    });
    const offFiles = onIdeEvent("fsChanged", (event) => {
      const paths = [...event.created, ...event.modified, ...event.removed];
      if (paths.some((p) => isPomTarget(p) || /\.(?:java|kt|scala|groovy|xml|properties|ya?ml)$/i.test(p))) {
        schedule(700);
      }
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
      update: (u) => {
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
          setFileDiagnostics(doc.path, MAVEN_UNUSED_DEPENDENCY_PRODUCER, []);
        }
      },
    };
  });

  return [
    unusedField,
    plugin,
    quickFixProviders.of((view, from, to) => fixesForRange(view, from, to, false)),
    intentionProviders.of((view) => {
      const sel = view.state.selection.main;
      return fixesForRange(view, sel.from, sel.to, true);
    }),
  ];
}

export function pomUnusedDependenciesExtension(doc: EditorDocContext): Extension {
  if (doc.virtual || doc.readOnly || doc.doc < 0) return [];
  if (isStaticPomPath(doc.path)) return activePomUnusedExtension(doc);
  if (!doc.path.toLowerCase().endsWith(".xml")) return [];

  const slot = new Compartment();
  const initialActive = isLinkedPomPath(doc.path);
  const gate = ViewPlugin.define((view) => {
    let disposed = false;
    let queued = false;
    const sync = () => {
      if (disposed || queued) return;
      const applied = view.state.field(unusedField, false) !== undefined;
      if (isLinkedPomPath(doc.path) === applied) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (disposed) return;
        const desired = isLinkedPomPath(doc.path);
        const currentApplied = view.state.field(unusedField, false) !== undefined;
        if (desired === currentApplied) return;
        view.dispatch({ effects: slot.reconfigure(desired ? activePomUnusedExtension(doc) : []) });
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
  return [slot.of(initialActive ? activePomUnusedExtension(doc) : []), gate];
}
