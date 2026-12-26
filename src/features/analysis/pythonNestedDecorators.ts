/**
 * PyCharm's "Problematic nesting of decorators": a decorator above `@classmethod` or
 * `@staticmethod` receives the descriptor those return instead of a plain callable.
 * Syntax only: the decorator's last name component is matched against a known-safe list,
 * and Alt+Enter removes the reported decorator's line.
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
  PYTHON_NESTED_DECORATORS_INSPECTION,
  PYTHON_NESTED_DECORATORS_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 400;
const PYTHON_SOURCE = "Python";

/** Innermost decorators whose result is a descriptor rather than a plain callable. */
const INNER_DECORATORS = new Set(["classmethod", "staticmethod", "builtins.classmethod", "builtins.staticmethod"]);
/** Outer decorators known to accept the descriptor returned by `classmethod` / `staticmethod`. */
const UNAFFECTED_DECORATORS = new Set([
  "final",
  "no_type_check",
  "overload",
  "override",
  "type_check_only",
  "singledispatchmethod",
  "field_validator",
  "model_validator",
  "validator",
  "cache_page",
  "retry",
]);

export interface NestedDecoratorsFinding {
  /** The affected outer decorator's expression after `@`. */
  from: number;
  to: number;
  /** The innermost decorator's expression as written, such as `classmethod` or `builtins.classmethod`. */
  inner: string;
  /** The whole-line range the quick fix removes. */
  removeFrom: number;
  removeTo: number;
}

export interface DecoratorInfo {
  from: number;
  exprFrom: number;
  exprTo: number;
  text: string;
  finalName: string | null;
}

function hasError(node: SyntaxNode): boolean {
  let error = node.type.isError;
  if (!error)
    node.cursor().iterate((n) => {
      if (n.type.isError) {
        error = true;
        return false;
      }
      return true;
    });
  return error;
}

/** The expression of a `Decorator` node, ignoring `@` and a trailing comment, or null on syntax errors. */
export function decoratorInfo(node: SyntaxNode, doc: Text): DecoratorInfo | null {
  if (hasError(node)) return null;
  let exprFrom = -1;
  let exprTo = -1;
  let finalName: string | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "At" || child.name === "Comment") continue;
    if (exprFrom < 0) exprFrom = child.from;
    exprTo = child.to;
    if (child.name === "VariableName" || child.name === "PropertyName")
      finalName = doc.sliceString(child.from, child.to);
  }
  if (exprFrom < 0 || exprTo < 0) return null;
  return { from: node.from, exprFrom, exprTo, text: doc.sliceString(exprFrom, exprTo), finalName };
}

/** Whether a decorated definition's signature (not its body) contains parser errors. */
export function signatureHasError(definition: SyntaxNode): boolean {
  if (definition.type.isError) return true;
  for (let child = definition.firstChild; child; child = child.nextSibling) {
    if (child.name === "Body") {
      const colon = child.firstChild;
      if (!colon || colon.name !== ":" || colon.type.isError) return true;
      continue;
    }
    if (hasError(child)) return true;
  }
  return false;
}

/** Whole lines from the decorator's line through the line its expression ends on, including indentation. */
export function removalRange(
  doc: Text,
  decoratorFrom: number,
  exprTo: number,
): { removeFrom: number; removeTo: number } {
  const first = doc.lineAt(decoratorFrom);
  const last = doc.lineAt(exprTo);
  return {
    removeFrom: first.from,
    removeTo: last.number < doc.lines ? doc.line(last.number + 1).from : doc.length,
  };
}

function visitDecorated(node: SyntaxNode, doc: Text, out: NestedDecoratorsFinding[]): void {
  const decorators: DecoratorInfo[] = [];
  let definition: SyntaxNode | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "Decorator") {
      const info = decoratorInfo(child, doc);
      if (!info) return;
      decorators.push(info);
    } else if (child.name === "Comment") {
      continue;
    } else if (child.name === "FunctionDefinition" || child.name === "ClassDefinition") {
      if (definition) return;
      definition = child;
    } else {
      return;
    }
  }
  if (!definition || !decorators.length) return;
  if (signatureHasError(definition)) return;
  const inner = decorators[decorators.length - 1]!;
  if (!INNER_DECORATORS.has(inner.text)) return;
  // Decorators run bottom-up: `classmethod` / `staticmethod` return the descriptor that
  // outer decorators wrap. Report the outermost one that is not known to accept it.
  for (const outer of decorators.slice(0, -1)) {
    if (outer.finalName !== null && UNAFFECTED_DECORATORS.has(outer.finalName)) continue;
    out.push({
      from: outer.exprFrom,
      to: outer.exprTo,
      inner: inner.text,
      ...removalRange(doc, outer.from, outer.exprTo),
    });
    return;
  }
}

/** Problematic decorator nests in `state`, in source order. */
export function nestedDecoratorsFindings(state: EditorState): NestedDecoratorsFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const out: NestedDecoratorsFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name === "DecoratedStatement") visitDecorated(ref.node, doc, out);
    },
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_NESTED_DECORATORS_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_NESTED_DECORATORS_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: NestedDecoratorsFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Reports problematic decorator nesting in Python documents and removes the decorator from `Alt+Enter`. */
export function pythonNestedDecoratorsExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_NESTED_DECORATORS_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_NESTED_DECORATORS_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = nestedDecoratorsFindings(view.state);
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
        const visible: NestedDecoratorsFinding[] = [];
        for (const finding of findings) {
          const diagnostic: Diagnostic = {
            range: offsetsToRange(doc, finding.from, finding.to),
            severity: "info",
            message: tx`This decorator will not receive the callable it may expect; the previously called decorator '${finding.inner}' returns a special object`,
            source: PYTHON_SOURCE,
            code: PYTHON_NESTED_DECORATORS_INSPECTION,
          };
          if (isSuppressed(diagnostic, facts.suppressions)) continue;
          diagnostics.push(diagnostic);
          visible.push(finding);
        }
        latestFindings.set(view, { doc, findings: visible });
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_NESTED_DECORATORS_PRODUCER, [
          ...applyProfile(now, PYTHON_NESTED_DECORATORS_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonNestedDecorators]", e);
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
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_NESTED_DECORATORS_INSPECTION);

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const current = latestFindings.get(view);
    if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
    const { doc } = current;
    const out: ContributedIntention[] = [];
    for (const finding of current.findings) {
      if (from > finding.to || to < finding.from) continue;
      const pos = Math.max(finding.from, Math.min(finding.to, from));
      if (!reports(doc, pos)) continue;
      out.push({
        id: `python.nestedDecorators:${finding.from}:${finding.to}`,
        label: tx`Remove decorator`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          const now = inspectionProfile();
          if (!isOn(now)) return;
          const still = nestedDecoratorsFindings(view.state).find(
            (f) =>
              f.from === finding.from &&
              f.to === finding.to &&
              f.inner === finding.inner &&
              f.removeFrom === finding.removeFrom &&
              f.removeTo === finding.removeTo,
          );
          if (!still || !reports(view.state.doc, still.from)) return;
          view.dispatch({
            changes: { from: still.removeFrom, to: still.removeTo, insert: "" },
            selection: { anchor: still.removeFrom },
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
