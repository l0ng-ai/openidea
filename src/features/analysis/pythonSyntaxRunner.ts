/**
 * Runs the syntax-only Python inspections in one shared pass per editor view: one view plugin,
 * one debounce timer, one inspection-profile subscription, one syntax-tree snapshot, one
 * `PythonFacts` request and one batched diagnostics publication. Each inspection supplies its
 * own check, diagnostic construction, enablement, optional size guard and editor providers.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { Tree } from "@lezer/common";
import type { EditorDocContext } from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnosticsBatch, type DiagnosticPublication } from "@/editor/lsp/diagnostics";
import {
  applyProfile,
  inspectionProfile,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { isCancelled, isTauri, type Diagnostic, type PythonFacts } from "@/platform/ipc";
import { pythonFactsOf } from "./pythonFacts";
import type { FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 400;

export interface PythonSyntaxReport<F> {
  /** Diagnostics to publish for this producer (profile applied by the runner). */
  diagnostics: Diagnostic[];
  /** Findings kept for quick fixes and intentions. */
  findings: F[];
}

export interface PythonSyntaxInspection {
  producer: string;
  /** Prefix for console.debug logging, matching the old per-plugin tags. */
  debugName: string;
  isOn(profile: ProfileOverrides): boolean;
  /** Documents longer than this skip the inspection (and its syntax-tree work). */
  maxLength?: number;
  find(state: EditorState, tree: Tree, profile: ProfileOverrides): readonly unknown[];
  report(doc: Text, findings: readonly unknown[], facts: PythonFacts): PythonSyntaxReport<unknown>;
  /** Keep the last facts while a run is scheduled, for Suppress rows on a stale view. */
  keepFactsOnSchedule?: boolean;
  controls(ctx: EditorDocContext): Extension[];
}

/** Builds an inspection descriptor, erasing the finding type for the shared runner. */
export function pythonSyntaxInspection<F>(spec: {
  producer: string;
  debugName: string;
  isOn(profile: ProfileOverrides): boolean;
  maxLength?: number;
  find(state: EditorState, tree: Tree, profile: ProfileOverrides): F[];
  report(doc: Text, findings: readonly F[], facts: PythonFacts): PythonSyntaxReport<F>;
  keepFactsOnSchedule?: boolean;
  controls(ctx: EditorDocContext): Extension[];
}): PythonSyntaxInspection {
  return {
    producer: spec.producer,
    debugName: spec.debugName,
    isOn: spec.isOn,
    maxLength: spec.maxLength,
    find: spec.find,
    report: (doc, findings, facts) => spec.report(doc, findings as readonly F[], facts),
    keepFactsOnSchedule: spec.keepFactsOnSchedule,
    controls: spec.controls,
  };
}

interface LatestFindings {
  doc: Text;
  findings: unknown[];
}

interface ViewResults {
  findings: Map<string, LatestFindings>;
  facts: Map<string, FactsOf>;
}

const results = new WeakMap<EditorView, ViewResults>();

function resultsOf(view: EditorView): ViewResults {
  let current = results.get(view);
  if (!current) results.set(view, (current = { findings: new Map(), facts: new Map() }));
  return current;
}

/** Findings of `producer` from the last publish of `view`, with the document they describe. */
export function latestSyntaxFindings<F>(view: EditorView, producer: string): { doc: Text; findings: F[] } | undefined {
  const latest = results.get(view)?.findings.get(producer);
  return latest ? { doc: latest.doc, findings: latest.findings as F[] } : undefined;
}

/** Parser facts of `producer` from the last publish of `view`, for `# noinspection` Suppress rows. */
export function latestSyntaxFacts(view: EditorView, producer: string): FactsOf | undefined {
  return results.get(view)?.facts.get(producer);
}

function forget(view: EditorView, producer: string) {
  const current = results.get(view);
  current?.findings.delete(producer);
  current?.facts.delete(producer);
}

/** Extensions for a shared Python syntax-inspection pass, or `[]` when the document is not editable Python. */
export function pythonSyntaxExtensions(
  ctx: EditorDocContext,
  inspections: readonly PythonSyntaxInspection[],
): Extension {
  if (!inspections.length || ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const releases = inspections.map((inspection) => holdFileDiagnostics(ctx.path, inspection.producer));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      let tree: Tree | undefined;
      const treeOf = () => (tree ??= ensureSyntaxTree(view.state, view.state.doc.length, 50) ?? syntaxTree(view.state));
      const active: { inspection: PythonSyntaxInspection; findings: readonly unknown[] }[] = [];
      const cleared = new Set<string>();
      for (const inspection of inspections) {
        if (!inspection.isOn(profile) || (inspection.maxLength !== undefined && doc.length > inspection.maxLength)) {
          forget(view, inspection.producer);
          cleared.add(inspection.producer);
          continue;
        }
        let findings: readonly unknown[];
        try {
          findings = inspection.find(view.state, treeOf(), profile);
        } catch (e) {
          if (!isCancelled(e)) console.debug(`[${inspection.debugName}]`, e);
          continue;
        }
        if (!findings.length) {
          forget(view, inspection.producer);
          cleared.add(inspection.producer);
          continue;
        }
        active.push({ inspection, findings });
      }
      if (!active.length) {
        if (cleared.size)
          setFileDiagnosticsBatch(
            ctx.path,
            inspections
              .filter((inspection) => cleared.has(inspection.producer))
              .map((inspection) => ({ source: inspection.producer, items: [] })),
          );
        return;
      }
      let facts: PythonFacts;
      try {
        facts = await pythonFactsOf(ctx.doc, doc);
      } catch (e) {
        if (!destroyed && current === generation) {
          if (!isCancelled(e)) for (const { inspection } of active) console.debug(`[${inspection.debugName}]`, e);
          if (cleared.size)
            setFileDiagnosticsBatch(
              ctx.path,
              inspections
                .filter((inspection) => cleared.has(inspection.producer))
                .map((inspection) => ({ source: inspection.producer, items: [] })),
            );
        }
        return;
      }
      if (destroyed || current !== generation || view.state.doc !== doc) return;
      const now = inspectionProfile();
      const publications = new Map<string, Diagnostic[]>();
      for (const { inspection, findings } of active) {
        if (!inspection.isOn(now)) {
          forget(view, inspection.producer);
          cleared.add(inspection.producer);
          continue;
        }
        try {
          const report = inspection.report(doc, findings, facts);
          const latest = resultsOf(view);
          latest.findings.set(inspection.producer, { doc, findings: report.findings });
          latest.facts.set(inspection.producer, { facts, doc });
          publications.set(inspection.producer, [...applyProfile(now, inspection.producer, report.diagnostics)]);
        } catch (e) {
          if (!destroyed && current === generation && !isCancelled(e)) console.debug(`[${inspection.debugName}]`, e);
        }
      }
      const batch: DiagnosticPublication[] = [];
      for (const inspection of inspections) {
        const items = publications.get(inspection.producer);
        if (items) batch.push({ source: inspection.producer, items });
        else if (cleared.has(inspection.producer)) batch.push({ source: inspection.producer, items: [] });
      }
      if (batch.length) setFileDiagnosticsBatch(ctx.path, batch);
    };

    const schedule = (delay = DEBOUNCE_MS) => {
      clearTimeout(timer);
      generation++;
      const latest = results.get(view);
      if (latest) {
        latest.findings.clear();
        for (const inspection of inspections)
          if (!inspection.keepFactsOnSchedule) latest.facts.delete(inspection.producer);
      }
      timer = setTimeout(() => void run(), delay);
    };

    const offProfile = subscribeInspectionProfile(() => schedule(0));
    void run();
    return {
      update: (update) => {
        if (update.docChanged) schedule();
      },
      destroy: () => {
        destroyed = true;
        generation++;
        clearTimeout(timer);
        offProfile();
        results.delete(view);
        for (const release of releases) release();
      },
    };
  });
  const controls = inspections.flatMap((inspection) => inspection.controls(ctx));
  return [plugin, ...controls];
}
