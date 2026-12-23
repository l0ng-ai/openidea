/**
 * Built-in inspection for duplicate `<dependency>` declarations in Maven POM files (#10820).
 *
 * POM parsing, `<dependencies>` block scoping, and property/parent/profile resolution live in
 * `ide-build` (`maven::duplicate_dependencies_with`, exposed via `maven_duplicate_dependencies`);
 * this module publishes diagnostics, manages the inspection profile & linked-POM lifecycle, and
 * provides the **Remove duplicate dependency** quick fix.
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
import { isMavenPom } from "@/platform/buildFiles";
import { tx } from "@/platform/i18n";
import {
  inspectionProfile,
  MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION,
  MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER,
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
  type PomDuplicateDependency,
  type Range,
  type RequestId,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { mavenPomAtPath } from "./model";
import { useBuild } from "./store";

/** Large files are not scanned on each edit (matches `MAX_DUPLICATE_SCAN_BYTES` in `ide-build`). */
const MAX_LENGTH = 2_000_000;
const DELAY_MS = 200;
const ALTERNATE_POM_RE = /(?:^|[\\/])pom-[^\\/]+\.xml$/i;

interface ResolvedDuplicate {
  /** Opening `<dependency>` tag range (underlined by the diagnostic). */
  openFrom: number;
  openTo: number;
  /** Full `<dependency>...</dependency>` element range (deleted by the quick fix). */
  from: number;
  to: number;
  /** Source backend finding. */
  raw: PomDuplicateDependency;
}

function isStaticPomPath(path: string): boolean {
  return isMavenPom(path) || ALTERNATE_POM_RE.test(path);
}

function isLinkedPomPath(path: string): boolean {
  const { model, root } = useBuild.getState();
  const projectRoot = useProject.getState().project?.root ?? null;
  if (!model?.maven?.projects?.length || !root || root !== projectRoot) return false;
  return mavenPomAtPath(model.maven.projects, root, path) !== null;
}

/** Whether `path` names a Maven POM file (`pom.xml`, `pom-*.xml`, `*.pom`, or a linked project POM). */
export function isPomTarget(path: string): boolean {
  return isStaticPomPath(path) || isLinkedPomPath(path);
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

function resolveDuplicates(doc: Text, duplicates: readonly PomDuplicateDependency[]): ResolvedDuplicate[] {
  const out: ResolvedDuplicate[] = [];
  for (const raw of duplicates) {
    const open = validRangeOffsets(doc, raw.openTag);
    const elem = validRangeOffsets(doc, raw.element);
    if (!open || !elem) continue;
    out.push({ openFrom: open.from, openTo: open.to, from: elem.from, to: elem.to, raw });
  }
  return out;
}

/** Formats backend duplicate dependency findings as editor diagnostics. */
export function pomDuplicateDiagnostics(duplicates: readonly PomDuplicateDependency[]): Diagnostic[] {
  return duplicates.map((dup) => {
    const coord = dup.coordinate;
    let message: string;
    if (dup.extraOtherLines > 0) {
      const lines = dup.otherLines.join(", ");
      const count = dup.extraOtherLines;
      message = tx`Duplicate dependency '${coord}' (also declared on lines ${lines}, and ${count} more)`;
    } else if (dup.otherLines.length === 1) {
      const line = dup.otherLines[0]!;
      message = tx`Duplicate dependency '${coord}' (also declared on line ${line})`;
    } else {
      const lines = dup.otherLines.join(", ");
      message = tx`Duplicate dependency '${coord}' (also declared on lines ${lines})`;
    }
    return {
      range: dup.openTag,
      severity: "warning" as const,
      message,
      source: "Maven",
      code: null,
    };
  });
}

/** Computes a clean deletion range for removing a `<dependency>...</dependency>` block. */
export function dependencyRemovalRange(doc: Text, from: number, to: number): { from: number; to: number } {
  const startLine = doc.lineAt(from);
  const endLine = doc.lineAt(to);
  const before = doc.sliceString(startLine.from, from);
  const after = doc.sliceString(to, endLine.to);
  if (/^[ \t]*$/.test(before) && /^[ \t]*$/.test(after)) {
    if (endLine.number < doc.lines) return { from: startLine.from, to: endLine.to + 1 };
    if (startLine.number > 1) return { from: startLine.from - 1, to: endLine.to };
    return { from: startLine.from, to: endLine.to };
  }
  return { from, to };
}

const setDuplicates = StateEffect.define<readonly ResolvedDuplicate[]>();

const duplicatesField = StateField.define<readonly ResolvedDuplicate[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setDuplicates)) return e.value;
    if (tr.docChanged) return [];
    return value;
  },
});

const inspectionEnabled = () => inspectionProfile()[MAVEN_DUPLICATE_DEPENDENCIES_INSPECTION]?.enabled !== false;

function fixesForRange(view: EditorView, from: number, to: number, fullBlock: boolean): ContributedIntention[] {
  if (view.state.readOnly || !inspectionEnabled()) return [];
  const entries = view.state.field(duplicatesField, false);
  if (!entries?.length) return [];
  const doc = view.state.doc;
  const out: ContributedIntention[] = [];
  for (const dup of entries) {
    const hitFrom = fullBlock ? dup.from : dup.openFrom;
    const hitTo = fullBlock ? dup.to : dup.openTo;
    const overlaps = from === to ? from >= hitFrom && from <= hitTo : from < hitTo && to > hitFrom;
    if (!overlaps) continue;
    const remove = dependencyRemovalRange(doc, dup.from, dup.to);
    out.push({
      id: `maven.removeDuplicateDependency:${dup.from}`,
      label: tx("Remove duplicate dependency"),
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

/** How many open editors show each POM path: diagnostics clear when the last one closes. */
const viewers = new Map<string, number>();

function activePomDuplicateExtension(doc: EditorDocContext): Extension {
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
      setFileDiagnostics(doc.path, MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
      queueMicrotask(() => {
        if (!destroyed) view.dispatch({ effects: [setDuplicates.of([]), intentionsChanged.of(null)] });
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
        const raw = await call(commands.mavenDuplicateDependencies(doc.path, request));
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
        const resolved = resolveDuplicates(currentDoc, raw);
        setFileDiagnostics(
          doc.path,
          MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER,
          pomDuplicateDiagnostics(resolved.map((entry) => entry.raw)),
        );
        view.dispatch({ effects: [setDuplicates.of(resolved), intentionsChanged.of(null)] });
      } catch (e) {
        if (isCancelled(e)) return;
        if (disposed || destroyed || gen !== generation || inFlight !== request) return;
        console.debug("[POM duplicate dependencies]", e);
        setFileDiagnostics(doc.path, MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
        if (view.state.doc === currentDoc) {
          view.dispatch({ effects: [setDuplicates.of([]), intentionsChanged.of(null)] });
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

    // Subscribe to project switches before profile updates so a switch tears down before any
    // profile change from the incoming project can re-publish the outgoing POM's diagnostics.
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
          setFileDiagnostics(doc.path, MAVEN_DUPLICATE_DEPENDENCIES_PRODUCER, []);
        }
      },
    };
  });

  return [
    duplicatesField,
    plugin,
    quickFixProviders.of((view, from, to) => fixesForRange(view, from, to, false)),
    intentionProviders.of((view) => {
      const sel = view.state.selection.main;
      return fixesForRange(view, sel.from, sel.to, true);
    }),
  ];
}

export function pomDuplicateDependenciesExtension(doc: EditorDocContext): Extension {
  if (doc.virtual || doc.readOnly || doc.doc < 0) return [];
  if (isStaticPomPath(doc.path)) return activePomDuplicateExtension(doc);
  if (!doc.path.toLowerCase().endsWith(".xml")) return [];

  // Custom-named linked POMs (e.g. `<module>custom-build.xml</module>`) may open before the
  // build model finishes loading, or stay detached in a hidden/evicted `EditorSlot` tab.
  const slot = new Compartment();
  const initialActive = isLinkedPomPath(doc.path);
  const gate = ViewPlugin.define((view) => {
    let disposed = false;
    let queued = false;
    const sync = () => {
      if (disposed || queued) return;
      const applied = view.state.field(duplicatesField, false) !== undefined;
      if (isLinkedPomPath(doc.path) === applied) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (disposed) return;
        const desired = isLinkedPomPath(doc.path);
        const currentApplied = view.state.field(duplicatesField, false) !== undefined;
        if (desired === currentApplied) return;
        view.dispatch({ effects: slot.reconfigure(desired ? activePomDuplicateExtension(doc) : []) });
      });
    };
    const offBuild = useBuild.subscribe(sync);
    const offProject = useProject.subscribe(sync);
    // Reconcile immediately on mount in case `useBuild` changed while the tab was backgrounded or evicted.
    sync();
    return {
      destroy: () => {
        disposed = true;
        offBuild();
        offProject();
      },
    };
  });
  return [slot.of(initialActive ? activePomDuplicateExtension(doc) : []), gate];
}
