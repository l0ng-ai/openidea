/**
 * PyCharm's "List initialization can be replaced with a literal": a single name assigned a list
 * literal followed by consecutive `name.append(arg)` statements, which can be written as one list
 * literal. Syntax only: comments, unusual arguments and other statements stop the sequence.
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
  PYTHON_LIST_CREATION_INSPECTION,
  PYTHON_LIST_CREATION_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 400;
const PYTHON_SOURCE = "Python";

export interface ListCreationFinding {
  /** The assignment statement the problem is reported on. */
  from: number;
  to: number;
  /** The list literal that starts the replacement. */
  literalFrom: number;
  literalTo: number;
  target: string;
  /** Existing elements and appended arguments, in order. */
  items: string[];
  /** End of the last folded `append` statement. */
  end: number;
  /** Text that replaces `[literalFrom, end)`: the rebuilt assignment. */
  replacement: string;
}

interface AppendCall {
  to: number;
  arg: string;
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

function hasComment(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name === "Comment") {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

/** The nodes between the opening and closing brackets of `node`, or null when they are missing. */
function bracketed(node: SyntaxNode, open: string, close: string, doc: Text): SyntaxNode[] | null {
  const first = node.firstChild;
  const last = node.lastChild;
  if (!first || !last || first.from >= last.from) return null;
  if (doc.sliceString(first.from, first.to) !== open || doc.sliceString(last.from, last.to) !== close) return null;
  const out: SyntaxNode[] = [];
  // Nodes are compared by position: `firstChild` and `lastChild` return separate wrappers.
  for (let child = first.nextSibling; child && child.from < last.from; child = child.nextSibling) out.push(child);
  return out;
}

/** Existing elements of the list literal, or null when it contains comments or errors. */
function literalItems(doc: Text, literal: SyntaxNode): string[] | null {
  if (hasError(literal) || hasComment(literal)) return null;
  const inner = bracketed(literal, "[", "]", doc);
  if (!inner) return null;
  const items: string[] = [];
  let start: SyntaxNode | null = null;
  let end: SyntaxNode | null = null;
  const flush = () => {
    if (start && end) items.push(doc.sliceString(start.from, end.to));
    start = end = null;
  };
  for (const child of inner) {
    if (child.name === ",") {
      if (!start) return null;
      flush();
      continue;
    }
    if (child.name === "Comment" || child.type.isError) return null;
    if (!start) start = child;
    end = child;
  }
  flush();
  return items;
}

function mentions(node: SyntaxNode, name: string, doc: Text): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name === "VariableName" && doc.sliceString(n.from, n.to) === name) found = true;
    return !found;
  });
  return found;
}

/** The single argument of `name.append(arg)` in `statement`, or null when it is something else. */
function appendCall(doc: Text, statement: SyntaxNode, target: string): AppendCall | null {
  if (hasError(statement) || hasComment(statement)) return null;
  const parts = childrenOf(statement);
  if (parts.length !== 1 || parts[0]!.name !== "CallExpression") return null;
  const call = parts[0]!;
  const callParts = childrenOf(call);
  if (callParts.length !== 2) return null;
  const [callee, args] = callParts;
  if (callee!.name !== "MemberExpression" || args!.name !== "ArgList") return null;
  const member = childrenOf(callee!);
  if (member.length !== 3) return null;
  const [object, dot, property] = member;
  if (object!.name !== "VariableName" || doc.sliceString(object!.from, object!.to) !== target) return null;
  if (doc.sliceString(dot!.from, dot!.to) !== ".") return null;
  if (property!.name !== "PropertyName" || doc.sliceString(property!.from, property!.to) !== "append") return null;
  const inner = bracketed(args!, "(", ")", doc);
  if (!inner) return null;
  // One positional argument, optionally followed by a trailing comma; keywords, `*` and `**` stop.
  const trailingComma = inner.length === 2 && inner[1]!.name === ",";
  if (!(inner.length === 1 || trailingComma)) return null;
  const arg = inner[0]!;
  if (arg.name === "," || arg.name === "Comment" || arg.type.isError) return null;
  // An argument that reads the list (`a.append(len(a))`) needs what was appended before it.
  if (mentions(arg, target, doc)) return null;
  return { to: statement.to, arg: doc.sliceString(arg.from, arg.to) };
}

function findingForAssignment(node: SyntaxNode, doc: Text): ListCreationFinding | null {
  if (hasError(node) || hasComment(node)) return null;
  const parts = childrenOf(node);
  if (parts.length !== 3) return null;
  const [targetNode, op, literal] = parts;
  if (targetNode!.name !== "VariableName" || op!.name !== "AssignOp") return null;
  if (doc.sliceString(op!.from, op!.to) !== "=" || literal!.name !== "ArrayExpression") return null;
  const target = doc.sliceString(targetNode!.from, targetNode!.to);
  const elements = literalItems(doc, literal!);
  if (!elements) return null;
  const appends: AppendCall[] = [];
  for (let sibling = node.nextSibling; sibling; sibling = sibling.nextSibling) {
    if (sibling.name !== "ExpressionStatement") break;
    const call = appendCall(doc, sibling, target);
    if (!call) break;
    appends.push(call);
  }
  if (!appends.length) return null;
  const items = [...elements, ...appends.map((append) => append.arg)];
  const end = appends[appends.length - 1]!.to;
  const prefix = doc.sliceString(node.from, literal!.from);
  return {
    from: node.from,
    to: node.to,
    literalFrom: literal!.from,
    literalTo: literal!.to,
    target,
    items,
    end,
    replacement: `${prefix}[${items.join(", ")}]`,
  };
}

/** Multi-step list initializations in `state`, in source order. */
export function listCreationFindings(state: EditorState): ListCreationFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const out: ListCreationFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "AssignStatement") return;
      const parent = ref.node.parent?.name;
      if (parent !== "Script" && parent !== "Body") return;
      const finding = findingForAssignment(ref.node, doc);
      if (finding) out.push(finding);
    },
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_LIST_CREATION_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_LIST_CREATION_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: ListCreationFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Reports multi-step list initializations in Python documents and rewrites them from `Alt+Enter`. */
export function pythonListCreationExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_LIST_CREATION_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_LIST_CREATION_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = listCreationFindings(view.state);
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
        const visible: ListCreationFinding[] = [];
        for (const finding of findings) {
          const diagnostic: Diagnostic = {
            range: offsetsToRange(doc, finding.from, finding.to),
            severity: "info",
            message: tx`Multi-step list initialization can be replaced with a list literal`,
            source: PYTHON_SOURCE,
            code: PYTHON_LIST_CREATION_INSPECTION,
          };
          if (isSuppressed(diagnostic, facts.suppressions)) continue;
          diagnostics.push(diagnostic);
          visible.push(finding);
        }
        latestFindings.set(view, { doc, findings: visible });
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_LIST_CREATION_PRODUCER, [
          ...applyProfile(now, PYTHON_LIST_CREATION_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonListCreation]", e);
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
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_LIST_CREATION_INSPECTION);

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
        id: `python.listCreation:${finding.from}:${finding.to}`,
        label: tx`Replace with a list literal`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          const now = inspectionProfile();
          if (!isOn(now)) return;
          const still = listCreationFindings(view.state).find(
            (f) =>
              f.from === finding.from &&
              f.to === finding.to &&
              f.literalFrom === finding.literalFrom &&
              f.end === finding.end &&
              f.replacement === finding.replacement,
          );
          if (!still || !reports(view.state.doc, still.from)) return;
          view.dispatch({
            changes: { from: still.from, to: still.end, insert: still.replacement },
            selection: { anchor: still.from + still.replacement.length },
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
