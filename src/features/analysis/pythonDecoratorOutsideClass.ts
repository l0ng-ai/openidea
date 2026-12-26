/**
 * PyCharm's "Class-specific decorator is used outside the class": `@classmethod` or
 * `@staticmethod` on a function whose nearest enclosing class or function is not a class.
 * Syntax only: the decorator text must be exactly `@classmethod` or `@staticmethod`, and
 * Alt+Enter removes the decorator's line.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import {
  inspectionControlProviders,
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspRequest } from "@/editor/lsp/lsp";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  PYTHON_DECORATOR_OUTSIDE_CLASS_INSPECTION,
  PYTHON_DECORATOR_OUTSIDE_CLASS_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { decoratedStatement } from "./pythonMethodFirstArgAssignment";
import { decoratorInfo, removalRange, signatureHasError, type DecoratorInfo } from "./pythonNestedDecorators";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 400;
const PYTHON_SOURCE = "Python";

/** Exact decorator texts PyCharm reports outside a class. */
const CLASS_DECORATORS = new Set(["@classmethod", "@staticmethod"]);

export interface DecoratorOutsideClassFinding {
  /** The reported decorator, from `@` through its expression. */
  from: number;
  to: number;
  /** The decorator as written: `@classmethod` or `@staticmethod`. */
  decorator: string;
  /** Whole lines the quick fix removes, or null when the decorator shares its line with other code. */
  removal: { from: number; to: number } | null;
}

/** The nearest enclosing class or function of `fn`; only a class makes it a method. */
function containingClass(fn: SyntaxNode): SyntaxNode | null {
  for (let node = fn.parent; node; node = node.parent) {
    if (node.name === "ClassDefinition") return node;
    if (node.name === "FunctionDefinition") return null;
  }
  return null;
}

/** Whole-line removal range when the decorator is alone on its line (indentation and a trailing comment aside). */
function ownLineRemoval(doc: Text, info: DecoratorInfo): { from: number; to: number } | null {
  const line = doc.lineAt(info.from);
  if (doc.lineAt(info.exprTo).number !== line.number) return null;
  if (doc.sliceString(line.from, info.from).trim() !== "") return null;
  const after = doc.sliceString(info.exprTo, line.to).trimStart();
  if (after !== "" && !after.startsWith("#")) return null;
  const { removeFrom, removeTo } = removalRange(doc, info.from, info.exprTo);
  return { from: removeFrom, to: removeTo };
}

function visitFunction(fn: SyntaxNode, doc: Text, out: DecoratorOutsideClassFinding[]): void {
  const decorated = decoratedStatement(fn);
  if (!decorated || signatureHasError(fn) || containingClass(fn)) return;
  for (const child of decorated.getChildren("Decorator")) {
    // The `Decorator` node ends with the newline (and any trailing comment), so trim it to its text.
    const text = doc.sliceString(child.from, child.to).trim();
    if (!CLASS_DECORATORS.has(text)) continue;
    const info = decoratorInfo(child, doc);
    if (!info) continue;
    out.push({
      from: info.from,
      to: info.exprTo,
      decorator: text,
      removal: ownLineRemoval(doc, info),
    });
  }
}

/** Class-specific decorators used outside a class in `state`, in source order. */
export function decoratorOutsideClassFindings(state: EditorState): DecoratorOutsideClassFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const out: DecoratorOutsideClassFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name === "FunctionDefinition") visitFunction(ref.node, doc, out);
    },
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_DECORATOR_OUTSIDE_CLASS_INSPECTION]?.enabled ??
  enabledByDefault(PYTHON_DECORATOR_OUTSIDE_CLASS_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: DecoratorOutsideClassFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Reports class-specific decorators used outside a class in Python documents and removes them from `Alt+Enter`. */
export function pythonDecoratorOutsideClassExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_DECORATOR_OUTSIDE_CLASS_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_DECORATOR_OUTSIDE_CLASS_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = decoratorOutsideClassFindings(view.state);
      if (!findings.length) {
        clear();
        return;
      }
      try {
        const facts = await lspRequest(() => commands.docPythonFacts(ctx.doc));
        if (destroyed || current !== generation || view.state.doc !== doc) return;
        const now = inspectionProfile();
        if (!isOn(now)) {
          clear();
          return;
        }
        const diagnostics: Diagnostic[] = [];
        const visible: DecoratorOutsideClassFinding[] = [];
        for (const finding of findings) {
          const diagnostic: Diagnostic = {
            range: offsetsToRange(doc, finding.from, finding.to),
            severity: "warning",
            message: tx`Decorator ${finding.decorator} on a method outside the class`,
            source: PYTHON_SOURCE,
            code: PYTHON_DECORATOR_OUTSIDE_CLASS_INSPECTION,
          };
          if (isSuppressed(diagnostic, facts.suppressions)) continue;
          diagnostics.push(diagnostic);
          visible.push(finding);
        }
        latestFindings.set(view, { doc, findings: visible });
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_DECORATOR_OUTSIDE_CLASS_PRODUCER, [
          ...applyProfile(now, PYTHON_DECORATOR_OUTSIDE_CLASS_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonDecoratorOutsideClass]", e);
      }
    };

    const schedule = (delay = DEBOUNCE_MS) => {
      clearTimeout(timer);
      generation++;
      latestFindings.delete(view);
      latestFacts.delete(view);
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
        latestFindings.delete(view);
        latestFacts.delete(view);
        release();
      },
    };
  });

  const reports = (doc: Text, pos: number) =>
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_DECORATOR_OUTSIDE_CLASS_INSPECTION);

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const current = latestFindings.get(view);
    if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
    const { doc } = current;
    const out: ContributedIntention[] = [];
    for (const finding of current.findings) {
      const removal = finding.removal;
      if (!removal) continue;
      if (from > finding.to || to < finding.from) continue;
      const pos = Math.max(finding.from, Math.min(finding.to, from));
      if (!reports(doc, pos)) continue;
      out.push({
        id: `python.decoratorOutsideClass:${finding.from}:${finding.to}`,
        label: tx`Remove decorator`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          const now = inspectionProfile();
          if (!isOn(now)) return;
          const still = decoratorOutsideClassFindings(view.state).find(
            (f) =>
              f.from === finding.from &&
              f.to === finding.to &&
              f.decorator === finding.decorator &&
              f.removal !== null &&
              f.removal.from === removal.from &&
              f.removal.to === removal.to,
          );
          if (!still) return;
          const range = still.removal;
          if (!range || !reports(view.state.doc, still.from)) return;
          view.dispatch({
            changes: { from: range.from, to: range.to, insert: "" },
            selection: { anchor: range.from },
            userEvent: "input",
          });
        },
      });
    }
    return out;
  };

  return [
    plugin,
    inspectionControlProviders.of((view, id) => suppressControls(view, id, latestFacts.get(view))),
    quickFixProviders.of((view, from, to) => fixes(view, from, to)),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
