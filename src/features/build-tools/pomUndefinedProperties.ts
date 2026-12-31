/**
 * Built-in inspection for undefined `${property}` references in Maven POM files.
 *
 * POM parsing, parent/profile/built-in property resolution and `${...}` ranges live in
 * `ide-build` (`maven::undefined_properties_with`, exposed via `maven_undefined_properties`);
 * this module publishes diagnostics, manages the inspection profile & linked-POM lifecycle, and
 * provides the **Add property '…'** quick fix.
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
  MAVEN_UNDEFINED_PROPERTY_INSPECTION,
  MAVEN_UNDEFINED_PROPERTY_PRODUCER,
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
  type PomUndefinedProperty,
  type Range,
  type RequestId,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { mavenPomAtPath } from "./model";
import { isPomTarget } from "./pomDuplicateDependencies";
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

interface ResolvedProperty {
  from: number;
  to: number;
  name: string;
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

function resolveProperties(doc: Text, findings: readonly PomUndefinedProperty[]): ResolvedProperty[] {
  const out: ResolvedProperty[] = [];
  for (const raw of findings) {
    const range = validRangeOffsets(doc, raw.range);
    if (range) out.push({ ...range, name: raw.name });
  }
  return out;
}

/** Formats backend findings as editor diagnostics. */
export function pomUndefinedDiagnostics(findings: readonly PomUndefinedProperty[]): Diagnostic[] {
  return findings.map((finding) => ({
    range: finding.range,
    severity: "warning" as const,
    message: tx`Cannot resolve property '${finding.name}'`,
    source: "Maven",
    code: null,
  }));
}

/** Indentation of the first child of a `<properties>` block, or two spaces by default. */
function propertiesIndent(doc: Text, blockFrom: number, blockTo: number): string {
  const block = doc.sliceString(blockFrom, blockTo);
  const firstLine = block.split("\n", 2)[1];
  const match = firstLine?.match(/^[ \t]*/);
  return match && match[0].length > 0 ? match[0] : "  ";
}

/**
 * Insertion that declares `name` inside `<properties>`, creating the block if needed.
 * `cursor` is the offset inside the newly inserted empty value.
 */
export function propertyDeclarationInsert(
  doc: Text,
  name: string,
): { from: number; to: number; insert: string; cursor: number } | null {
  const text = doc.toString();
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  // Match a `<properties>` opening tag outside XML comments, with its closing tag.
  const propertiesRe = /<properties(?:\s[^>]*)?\/?>/g;
  let match: RegExpExecArray | null;
  let block: { from: number; to: number; selfClosing: boolean } | null = null;
  while ((match = propertiesRe.exec(text)) !== null) {
    const before = text.slice(0, match.index);
    if ((before.match(/<!--/g) ?? []).length !== (before.match(/-->/g) ?? []).length) continue;
    const openEnd = match.index + match[0].length;
    if (/\/>\s*$/.test(match[0])) {
      block = { from: match.index, to: openEnd, selfClosing: true };
    } else {
      const close = text.indexOf("</properties>", openEnd);
      if (close >= 0) block = { from: match.index, to: close + "</properties>".length, selfClosing: false };
    }
    if (block) break;
  }

  if (block) {
    if (block.selfClosing) {
      const insert = `<properties>${nl}  <${name}></${name}>${nl}</properties>`;
      const cursor = block.from + insert.indexOf(`</${name}>`);
      return { from: block.from, to: block.to, insert, cursor };
    }
    const indent = propertiesIndent(doc, block.from, block.to);
    const closeStart = block.to - "</properties>".length;
    const lineStart = doc.lineAt(closeStart).from;
    const existingIndent = doc.sliceString(lineStart, closeStart);
    const insert = `${indent}<${name}></${name}>${nl}${existingIndent}`;
    return { from: lineStart, to: closeStart, insert, cursor: lineStart + indent.length + `<${name}>`.length };
  }

  const close = text.lastIndexOf("</project>");
  if (close < 0) return null;
  const insert = `<properties>${nl}  <${name}></${name}>${nl}</properties>${nl}`;
  return { from: close, to: close, insert, cursor: close + `<properties>\n  <${name}>`.length };
}

const setProperties = StateEffect.define<readonly ResolvedProperty[]>();

const propertiesField = StateField.define<readonly ResolvedProperty[]>({
  create: () => [],
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setProperties)) return e.value;
    if (tr.docChanged) return [];
    return value;
  },
});

const inspectionEnabled = () => inspectionProfile()[MAVEN_UNDEFINED_PROPERTY_INSPECTION]?.enabled !== false;

function fixesForRange(view: EditorView, from: number, to: number): ContributedIntention[] {
  if (view.state.readOnly || !inspectionEnabled()) return [];
  const entries = view.state.field(propertiesField, false);
  if (!entries?.length) return [];
  const doc = view.state.doc;
  const out: ContributedIntention[] = [];
  for (const entry of entries) {
    const overlaps = from === to ? from >= entry.from && from <= entry.to : from < entry.to && to > entry.from;
    if (!overlaps) continue;
    const fix = propertyDeclarationInsert(doc, entry.name);
    if (!fix) continue;
    out.push({
      id: `maven.addUndefinedProperty:${entry.name}:${entry.from}`,
      label: tx`Add property '${entry.name}'`,
      quickFix: true,
      emphasis: true,
      run: () => {
        if (view.state.doc !== doc) return;
        view.dispatch({
          changes: { from: fix.from, to: fix.to, insert: fix.insert },
          selection: { anchor: fix.cursor },
          userEvent: "input.quickFix",
        });
      },
    });
  }
  return out;
}

/** How many open editors show each POM path: diagnostics clear when the last one closes. */
const viewers = new Map<string, number>();

function activePomUndefinedExtension(doc: EditorDocContext): Extension {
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
      setFileDiagnostics(doc.path, MAVEN_UNDEFINED_PROPERTY_PRODUCER, []);
      queueMicrotask(() => {
        if (!destroyed) view.dispatch({ effects: [setProperties.of([]), intentionsChanged.of(null)] });
      });
    };

    const refresh = async () => {
      if (disposed || destroyed || useProject.getState().project?.root !== initialRoot) return;
      const gen = ++generation;
      cancelInFlight();
      const currentDoc = view.state.doc;
      if (
        !isTauri() ||
        !inspectionEnabled() ||
        currentDoc.length > MAX_LENGTH ||
        !currentDoc.toString().includes("${")
      ) {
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
        const raw = await call(commands.mavenUndefinedProperties(doc.path, request));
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
        const resolved = resolveProperties(currentDoc, raw);
        setFileDiagnostics(doc.path, MAVEN_UNDEFINED_PROPERTY_PRODUCER, pomUndefinedDiagnostics(raw));
        view.dispatch({ effects: [setProperties.of(resolved), intentionsChanged.of(null)] });
      } catch (e) {
        if (isCancelled(e)) return;
        if (disposed || destroyed || gen !== generation || inFlight !== request) return;
        console.debug("[POM undefined properties]", e);
        setFileDiagnostics(doc.path, MAVEN_UNDEFINED_PROPERTY_PRODUCER, []);
        if (view.state.doc === currentDoc) {
          view.dispatch({ effects: [setProperties.of([]), intentionsChanged.of(null)] });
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
          setFileDiagnostics(doc.path, MAVEN_UNDEFINED_PROPERTY_PRODUCER, []);
        }
      },
    };
  });

  return [
    propertiesField,
    plugin,
    quickFixProviders.of((view, from, to) => fixesForRange(view, from, to)),
    intentionProviders.of((view) => {
      const sel = view.state.selection.main;
      return fixesForRange(view, sel.from, sel.to);
    }),
  ];
}

export function pomUndefinedPropertiesExtension(doc: EditorDocContext): Extension {
  if (doc.virtual || doc.readOnly || doc.doc < 0) return [];
  if (isStaticPomPath(doc.path)) return activePomUndefinedExtension(doc);
  if (!doc.path.toLowerCase().endsWith(".xml")) return [];

  const slot = new Compartment();
  const initialActive = isLinkedPomPath(doc.path);
  const gate = ViewPlugin.define((view) => {
    let disposed = false;
    let queued = false;
    const sync = () => {
      if (disposed || queued) return;
      const applied = view.state.field(propertiesField, false) !== undefined;
      if (isLinkedPomPath(doc.path) === applied) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (disposed) return;
        const desired = isLinkedPomPath(doc.path);
        const currentApplied = view.state.field(propertiesField, false) !== undefined;
        if (desired === currentApplied) return;
        view.dispatch({ effects: slot.reconfigure(desired ? activePomUndefinedExtension(doc) : []) });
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
  return [slot.of(initialActive ? activePomUndefinedExtension(doc) : []), gate];
}
