/**
 * PyCharm's "Dictionary initialization can be replaced with a literal": a single name assigned a
 * dictionary literal followed by consecutive `name[key] = value` statements, which can be written
 * as one dictionary literal. Syntax only: comments, non-literal keys, references to the dictionary
 * and other statements stop the sequence.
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
  PYTHON_DICT_CREATION_INSPECTION,
  PYTHON_DICT_CREATION_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 400;
const PYTHON_SOURCE = "Python";

/** Key literals whose text is the same inside `name[key]` and inside a dictionary display. */
const KEY_LITERALS = new Set(["String", "Number", "Boolean", "None"]);

export interface DictCreationFinding {
  /** Start of the first assignment. */
  from: number;
  /** End of the last folded `name[key] = value` statement. */
  to: number;
  target: string;
  /** Text that replaces `[from, to)`: the rebuilt assignment. */
  replacement: string;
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

/** Whether `node` or anything inside it is a reference to the name `name`. */
function referencesName(node: SyntaxNode, name: string, doc: Text): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name === "VariableName" && doc.sliceString(n.from, n.to) === name) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

/**
 * The text between the braces of `literal`, or null when the literal is not a single-line list of
 * `key: value` pairs (comments, `**` entries, a trailing comma, errors or line breaks).
 */
function dictionaryLiteral(doc: Text, literal: SyntaxNode): string | null {
  if (hasError(literal) || hasComment(literal)) return null;
  if (/[\r\n]/.test(doc.sliceString(literal.from, literal.to))) return null;
  const inner = bracketed(literal, "{", "}", doc);
  if (!inner) return null;
  let index = 0;
  while (index < inner.length) {
    const key = inner[index]!;
    const colon = inner[index + 1];
    const value = inner[index + 2];
    if (!colon || !value) return null;
    if (key.name === "Comment" || key.type.isError) return null;
    if (doc.sliceString(key.from, key.to) === "**") return null;
    if (doc.sliceString(colon.from, colon.to) !== ":") return null;
    if (value.name === "Comment" || value.name === "," || value.type.isError) return null;
    index += 3;
    if (index === inner.length) break;
    if (inner[index]!.name !== ",") return null;
    index += 1;
    if (index === inner.length) return null;
  }
  return doc.sliceString(literal.from + 1, literal.to - 1);
}

/** The entry of `name[key] = value` in `statement`, or null when it is something else. */
function subscriptAssignment(doc: Text, statement: SyntaxNode, target: string): string | null {
  if (hasError(statement) || hasComment(statement)) return null;
  const parts = childrenOf(statement);
  if (parts.length !== 3) return null;
  const [access, op, value] = parts;
  if (op!.name !== "AssignOp" || doc.sliceString(op!.from, op!.to) !== "=") return null;
  if (access!.name !== "MemberExpression" || value!.type.isError || value!.name === "Comment") return null;
  // A bare `yield` is only valid as the whole right-hand side of an assignment.
  if (value!.name === "YieldExpression") return null;
  const accessParts = childrenOf(access!);
  if (accessParts.length !== 4) return null;
  const [object, open, key, close] = accessParts;
  if (object!.name !== "VariableName" || doc.sliceString(object!.from, object!.to) !== target) return null;
  if (doc.sliceString(open!.from, open!.to) !== "[" || doc.sliceString(close!.from, close!.to) !== "]") return null;
  if (!KEY_LITERALS.has(key!.name)) return null;
  // Assigning the dictionary to itself (or to a value that reads it) would change behaviour.
  if (referencesName(key!, target, doc) || referencesName(value!, target, doc)) return null;
  return `${doc.sliceString(key!.from, key!.to)}: ${doc.sliceString(value!.from, value!.to)}`;
}

function findingForAssignment(node: SyntaxNode, doc: Text): DictCreationFinding | null {
  if (hasError(node) || hasComment(node)) return null;
  const parts = childrenOf(node);
  if (parts.length !== 3) return null;
  const [targetNode, op, literal] = parts;
  if (targetNode!.name !== "VariableName" || op!.name !== "AssignOp") return null;
  if (doc.sliceString(op!.from, op!.to) !== "=" || literal!.name !== "DictionaryExpression") return null;
  const inner = dictionaryLiteral(doc, literal!);
  if (inner === null) return null;
  const target = doc.sliceString(targetNode!.from, targetNode!.to);
  const entries: string[] = [];
  let last = node;
  for (let sibling = node.nextSibling; sibling; sibling = sibling.nextSibling) {
    if (sibling.name !== "AssignStatement") break;
    if (doc.sliceString(last.to, sibling.from).trim() !== "") break;
    const entry = subscriptAssignment(doc, sibling, target);
    if (!entry) break;
    entries.push(entry);
    last = sibling;
  }
  if (!entries.length) return null;
  // Keep the existing entries as written; only move trailing whitespace inside the braces.
  let body: string;
  if (inner.trim()) {
    const trimmed = inner.replace(/\s+$/, "");
    body = `{${trimmed}, ${entries.join(", ")}${inner.slice(trimmed.length)}}`;
  } else {
    body = `{${entries.join(", ")}}`;
  }
  return {
    from: node.from,
    to: last.to,
    target,
    replacement: `${target} = ${body}`,
  };
}

/** Multi-step dictionary initializations in `state`, in source order. */
export function dictCreationFindings(state: EditorState): DictCreationFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const out: DictCreationFinding[] = [];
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
  profile[PYTHON_DICT_CREATION_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_DICT_CREATION_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: DictCreationFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Reports multi-step dictionary initializations in Python documents and rewrites them from `Alt+Enter`. */
export function pythonDictCreationExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_DICT_CREATION_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_DICT_CREATION_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = dictCreationFindings(view.state);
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
        const visible: DictCreationFinding[] = [];
        for (const finding of findings) {
          const diagnostic: Diagnostic = {
            range: offsetsToRange(doc, finding.from, finding.to),
            severity: "info",
            message: tx("This dictionary creation could be rewritten as a dictionary literal"),
            source: PYTHON_SOURCE,
            code: PYTHON_DICT_CREATION_INSPECTION,
          };
          if (isSuppressed(diagnostic, facts.suppressions)) continue;
          diagnostics.push(diagnostic);
          visible.push(finding);
        }
        latestFindings.set(view, { doc, findings: visible });
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_DICT_CREATION_PRODUCER, [
          ...applyProfile(now, PYTHON_DICT_CREATION_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonDictCreation]", e);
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
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_DICT_CREATION_INSPECTION);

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
        id: `python.dictCreation:${finding.from}:${finding.to}`,
        label: tx("Replace dictionary creation"),
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          const now = inspectionProfile();
          if (!isOn(now)) return;
          const still = dictCreationFindings(view.state).find(
            (f) => f.from === finding.from && f.to === finding.to && f.replacement === finding.replacement,
          );
          if (!still || !reports(view.state.doc, still.from)) return;
          view.dispatch({
            changes: { from: still.from, to: still.to, insert: still.replacement },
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
