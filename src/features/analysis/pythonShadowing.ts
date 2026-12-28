/**
 * PyCharm's "Shadowing names from outer scopes" inspection: the parser reports which names
 * shadow an enclosing scope's binding (`PythonFacts.shadowings`), and this editor plugin
 * turns them into weak warnings with a Rename fix.
 */
import type { Extension } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import {
  intentionProviders,
  quickFixProviders,
  rangeToOffsets,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { startRename } from "@/editor/lsp/rename";
import { tx } from "@/platform/i18n";
import {
  PYTHON_SHADOWING_NAMES_INSPECTION,
  PYTHON_SHADOWING_NAMES_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { isCancelled, isTauri, type Diagnostic, type Range } from "@/platform/ipc";
import { pythonFactsOf } from "./pythonFacts";
import { isSuppressed, type FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 500;
/** Stored under the producer: the inheritance checks group their diagnostics under "Python". */
const SOURCE = PYTHON_SHADOWING_NAMES_PRODUCER;
const refreshables = new Set<() => void>();
let watching = false;

function watchChanges() {
  if (watching) return;
  watching = true;
  const refreshAll = () => {
    for (const refresh of refreshables) refresh();
  };
  // The results depend only on the document text and the profile: filesystem changes and
  // server settles cannot change them, so only profile changes refresh open documents.
  subscribeInspectionProfile(refreshAll);
}

function inspectionEnabled(): boolean {
  const profile = inspectionProfile();
  return profile[PYTHON_SHADOWING_NAMES_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_SHADOWING_NAMES_INSPECTION);
}

const problem = (range: Range, message: string): Diagnostic => ({
  range,
  severity: "info",
  message,
  source: "Python",
  code: PYTHON_SHADOWING_NAMES_INSPECTION,
});

const sameDiagnostics = (a: readonly Diagnostic[], b: readonly Diagnostic[]): boolean =>
  a.length === b.length &&
  a.every((d, i) => {
    const other = b[i]!;
    return (
      d.range.start.line === other.range.start.line &&
      d.range.start.col === other.range.start.col &&
      d.range.end.line === other.range.end.line &&
      d.range.end.col === other.range.end.col &&
      d.severity === other.severity &&
      d.message === other.message &&
      d.source === other.source &&
      d.code === other.code &&
      d.unnecessary === other.unnecessary &&
      d.deprecated === other.deprecated &&
      d.server === other.server &&
      (d as Diagnostic & { typo?: boolean }).typo === (other as Diagnostic & { typo?: boolean }).typo
    );
  });

const viewers = new Map<string, number>();
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Runs the inspection on Python documents and publishes its weak warnings as local diagnostics. */
export function pythonShadowingExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  watchChanges();
  const renameFix = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly || !inspectionEnabled()) return [];
    const latest = latestFacts.get(view);
    if (!latest || latest.doc !== view.state.doc) return [];
    const range = latest.facts.shadowings
      .map((s) => rangeToOffsets(latest.doc, s.selection))
      .find((r) => r.from <= to && from <= r.to);
    if (!range) return [];
    const pos = Math.min(Math.max(from, range.from), range.to);
    if (!inspectionsAt(ctx.path, latest.doc, pos).some((i) => i.id === PYTHON_SHADOWING_NAMES_INSPECTION)) return [];
    return [
      {
        id: "python.shadowing.rename",
        label: tx("Rename element"),
        quickFix: true,
        run: () => {
          if (view.state.doc !== latest.doc || view.state.readOnly) return;
          if (!inspectionsAt(ctx.path, latest.doc, pos).some((i) => i.id === PYTHON_SHADOWING_NAMES_INSPECTION)) return;
          view.dispatch({ selection: { anchor: range.to, head: range.from }, userEvent: "select" });
          void startRename(view);
        },
      },
    ];
  };
  const fixes = [quickFixProviders.of((view, from, to) => renameFix(view, from, to))];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    viewers.set(ctx.path, (viewers.get(ctx.path) ?? 0) + 1);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sequence = 0;
    let disposed = false;
    let lastPublished: readonly Diagnostic[] | null = null;

    const publish = (items: readonly Diagnostic[]) => {
      if (lastPublished && sameDiagnostics(lastPublished, items)) return;
      lastPublished = items;
      setFileDiagnostics(ctx.path, SOURCE, [...items]);
    };

    const run = async () => {
      if (!inspectionEnabled()) {
        latestFacts.delete(view);
        publish([]);
        return;
      }
      const mine = ++sequence;
      const text = view.state.doc;
      try {
        const facts = await pythonFactsOf(ctx.doc, text);
        if (disposed || mine !== sequence || view.state.doc !== text) return;
        const found = facts.shadowings.map((s) => problem(s.selection, tx`Shadows name '${s.name}' from outer scope`));
        latestFacts.set(view, { facts, doc: text });
        const shown = found.filter((d) => !isSuppressed(d, facts.suppressions));
        publish(applyProfile(inspectionProfile(), SOURCE, shown));
      } catch (e) {
        if (!isCancelled(e)) console.debug("[pythonShadowing]", e);
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      sequence++;
      timer = setTimeout(() => void run(), DEBOUNCE_MS);
    };
    const refresh = () => schedule();
    refreshables.add(refresh);
    schedule();

    return {
      update: (update) => {
        if (update.docChanged) schedule();
      },
      destroy: () => {
        disposed = true;
        clearTimeout(timer);
        refreshables.delete(refresh);
        const left = (viewers.get(ctx.path) ?? 1) - 1;
        if (left > 0) {
          viewers.set(ctx.path, left);
          return;
        }
        viewers.delete(ctx.path);
        setFileDiagnostics(ctx.path, SOURCE, []);
      },
    };
  });
  const intentions = intentionProviders.of((view) => {
    const head = view.state.selection.main.head;
    return renameFix(view, head, head);
  });
  return [plugin, fixes, intentions];
}
