/**
 * PyCharm's "Redundant parentheses": parentheses that do not change how an expression is read.
 * Syntax only: the Lezer tree decides, PyCharm's three options tune the check, and Alt+Enter
 * removes the parentheses. Multi-line parentheses, comments, tuples except in `return`/`yield`
 * and contexts that need the parentheses are left alone.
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
  inspectionOption,
  inspectionProfile,
  PYTHON_REDUNDANT_PARENTHESES_INSPECTION,
  PYTHON_REDUNDANT_PARENTHESES_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 400;
const PYTHON_SOURCE = "Python";
const IGNORE_PERC_OPERATOR = "myIgnorePercOperator";
const IGNORE_TUPLE_IN_RETURN = "myIgnoreTupleInReturn";
const IGNORE_EMPTY_BASE_CLASSES = "myIgnoreEmptyBaseClasses";

const PARENTHESIZED = "ParenthesizedExpression";
const TUPLE = "TupleExpression";
const RETURN_OR_YIELD = new Set(["ReturnStatement", "YieldStatement", "YieldExpression"]);
const LITERALS = new Set(["Number", "String", "FormatString", "ContinuedString", "Boolean", "None", "Ellipsis"]);
const TUPLE_PUNCTUATION = new Set(["(", ")", ",", "*", "**"]);
/** Parents in which removing an `and`/`or` group would bind differently. */
const AND_OR_UNSAFE_PARENTS = new Set(["UnaryExpression", "AwaitExpression", "MemberExpression", "CallExpression"]);
const INTEGER_LITERAL = /^(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|[0-9][0-9_]*)$/;
const WORD = /[A-Za-z0-9_]/;

export interface RedundantParenthesesOptions {
  ignorePercOperator?: boolean;
  ignoreTupleInReturn?: boolean;
  ignoreEmptyBaseClasses?: boolean;
}

export interface RedundantParenthesesFinding {
  from: number;
  to: number;
  /** The text that replaces `[from, to)` when the quick fix removes the parentheses. */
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

function hasNewline(node: SyntaxNode, doc: Text): boolean {
  return doc.sliceString(node.from, node.to).includes("\n");
}

function hasChild(node: SyntaxNode, name: string): boolean {
  for (let child = node.firstChild; child; child = child.nextSibling) if (child.name === name) return true;
  return false;
}

/** Error anywhere in a statement before its body: an unreliable header suppresses its findings. */
function headerHasError(statement: SyntaxNode): boolean {
  for (let child = statement.firstChild; child; child = child.nextSibling) {
    if (child.name === "Body" || child.name === "Comment") continue;
    if (child.type.isError || hasError(child)) return true;
  }
  return false;
}

/** The single expression a `( … )` node wraps, or null for malformed nodes. */
function parenthesizedContent(node: SyntaxNode): SyntaxNode | null {
  let content: SyntaxNode | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "(" || child.name === ")" || child.name === "Comment") continue;
    if (content || child.type.isError) return null;
    content = child;
  }
  return content;
}

/** The expression inside nested parentheses, or null for malformed nodes. */
function innermost(node: SyntaxNode): SyntaxNode | null {
  let inner = parenthesizedContent(node);
  while (inner && inner.name === PARENTHESIZED) inner = parenthesizedContent(inner);
  return inner;
}

/** The text of what a parenthesized expression wraps, with nested parentheses flattened. */
function flattenedText(node: SyntaxNode, doc: Text): string | null {
  const inner = innermost(node);
  return inner ? doc.sliceString(inner.from, inner.to) : null;
}

/** Text that keeps one pair of parentheses around `inner`, for operands that need them. */
function onePair(doc: Text, inner: SyntaxNode): string {
  return `(${doc.sliceString(inner.from, inner.to)})`;
}

function isParenthesizedTuple(node: SyntaxNode): boolean {
  return node.name === TUPLE && node.firstChild?.name === "(";
}

/** Elements of a parenthesized tuple; `*` in tuple unpacking is not an element. */
function tupleElementCount(node: SyntaxNode): number {
  let count = 0;
  for (let child = node.firstChild; child; child = child.nextSibling)
    if (!TUPLE_PUNCTUATION.has(child.name) && child.name !== "Comment") count++;
  return count;
}

function tupleContent(node: SyntaxNode, doc: Text): string | null {
  const open = node.firstChild;
  const close = node.lastChild;
  if (!open || !close || open.name !== "(" || close.name !== ")") return null;
  return doc.sliceString(open.to, close.from);
}

function isAttribute(node: SyntaxNode): boolean {
  return node.name === "MemberExpression" && hasChild(node, ".");
}

/** Names and qualified attribute references, which PyCharm treats alike. */
function isReference(node: SyntaxNode): boolean {
  return node.name === "VariableName" || isAttribute(node);
}

function isIntegerLiteral(node: SyntaxNode, doc: Text): boolean {
  return node.name === "Number" && INTEGER_LITERAL.test(doc.sliceString(node.from, node.to));
}

function isRemainderOperator(parent: SyntaxNode, doc: Text): boolean {
  if (parent.name !== "BinaryExpression") return false;
  for (let child = parent.firstChild; child; child = child.nextSibling)
    if (child.name === "ArithOp" && doc.sliceString(child.from, child.to) === "%") return true;
  return false;
}

function operands(node: SyntaxNode): [SyntaxNode, SyntaxNode] | null {
  let left: SyntaxNode | null = null;
  let right: SyntaxNode | null = null;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "Comment") continue;
    if (!left) left = child;
    right = child;
  }
  return left && right && left.from !== right.from ? [left, right] : null;
}

/** `(a) and (b)` inside one parenthesized expression, as PyCharm's and/or rule requires. */
function isParenthesizedAndOr(expr: SyntaxNode): boolean {
  if (!hasChild(expr, "and") && !hasChild(expr, "or")) return false;
  const pair = operands(expr);
  if (!pair) return false;
  const [left, right] = pair;
  if (left.name !== PARENTHESIZED || right.name !== PARENTHESIZED) return false;
  const leftInner = parenthesizedContent(left);
  const rightInner = parenthesizedContent(right);
  return (
    leftInner !== null &&
    rightInner !== null &&
    leftInner.name !== "BinaryExpression" &&
    rightInner.name !== "BinaryExpression"
  );
}

function unsafeAndOrParent(parent: SyntaxNode): boolean {
  if (AND_OR_UNSAFE_PARENTS.has(parent.name) || parent.name === "Decorator") return true;
  if (parent.name === "BinaryExpression") return !hasChild(parent, "and") && !hasChild(parent, "or");
  return false;
}

/** `text` fitted into the source at `[from, to)`: a space where tokens would otherwise merge. */
function withSpacing(doc: Text, from: number, to: number, text: string): string {
  if (!text) return text;
  const before = from > 0 ? doc.sliceString(from - 1, from) : "";
  const after = to < doc.length ? doc.sliceString(to, to + 1) : "";
  const lead = WORD.test(before) && WORD.test(text[0]!) ? " " : "";
  const trail = WORD.test(after) && WORD.test(text[text.length - 1]!) ? " " : "";
  return `${lead}${text}${trail}`;
}

function report(node: SyntaxNode, content: string | null, doc: Text, out: RedundantParenthesesFinding[]): void {
  if (content === null) return;
  out.push({ from: node.from, to: node.to, replacement: withSpacing(doc, node.from, node.to, content) });
}

function visitParenthesized(
  node: SyntaxNode,
  doc: Text,
  options: RedundantParenthesesOptions,
  out: RedundantParenthesesFinding[],
): void {
  const parent = node.parent;
  // PyCharm reports the inner expression of a double parenthesis instead of the outer node.
  if (!parent || parent.name === PARENTHESIZED) return;
  if (hasNewline(node, doc) || hasComment(node) || hasError(node)) return;
  const expr = parenthesizedContent(node);
  const deepest = innermost(node);
  if (!expr || !deepest) return;
  if (deepest.name === TUPLE && options.ignoreTupleInReturn) return;
  const inCondition = parent.name === "IfStatement" || parent.name === "WhileStatement";
  if (inCondition && headerHasError(parent)) return;
  const inReturnOrYield = RETURN_OR_YIELD.has(parent.name);
  if (inReturnOrYield && parent.name !== "ReturnStatement" && hasChild(parent, "from")) return;
  if (!inCondition && hasError(parent)) return;

  if (isReference(expr) || LITERALS.has(expr.name)) {
    if (options.ignorePercOperator && isRemainderOperator(parent, doc)) return;
    if (isAttribute(parent) && isIntegerLiteral(expr, doc)) return;
    report(node, flattenedText(node, doc), doc, out);
    return;
  }
  if (inCondition) {
    if (expr.name === TUPLE || expr.name === "LambdaExpression" || expr.name === "ComprehensionExpression") return;
    if (deepest.name === "YieldExpression") {
      if (expr.name === PARENTHESIZED) report(node, onePair(doc, deepest), doc, out);
      return;
    }
    report(node, flattenedText(node, doc), doc, out);
    return;
  }
  if (inReturnOrYield) {
    if (hasChild(parent, ",")) return; // an element of an unparenthesized `return a, b` tuple
    if (expr.name === TUPLE && tupleElementCount(expr) === 1) return;
    // `return yield 1` and `return x := 1` are syntax errors; keep the innermost pair.
    if (deepest.name === "YieldExpression" || deepest.name === "NamedExpression") {
      if (expr.name === PARENTHESIZED) report(node, onePair(doc, deepest), doc, out);
      return;
    }
    report(node, flattenedText(node, doc), doc, out);
    return;
  }
  if (expr.name === "BinaryExpression") {
    if (unsafeAndOrParent(parent)) return;
    if (!isParenthesizedAndOr(expr)) return;
    report(node, flattenedText(node, doc), doc, out);
    return;
  }
  if (expr.name === PARENTHESIZED) report(expr, flattenedText(expr, doc), doc, out);
}

function visitTuple(
  node: SyntaxNode,
  doc: Text,
  options: RedundantParenthesesOptions,
  out: RedundantParenthesesFinding[],
): void {
  const parent = node.parent;
  if (!parent || parent.name === PARENTHESIZED || options.ignoreTupleInReturn) return;
  if (!RETURN_OR_YIELD.has(parent.name)) return;
  if (hasNewline(node, doc) || hasComment(node) || hasError(node)) return;
  if (parent.name !== "ReturnStatement" && hasChild(parent, "from")) return;
  if (hasChild(parent, ",")) return;
  if (tupleElementCount(node) === 1 || hasError(parent)) return;
  report(node, tupleContent(node, doc), doc, out);
}

function visitClassArgList(
  node: SyntaxNode,
  doc: Text,
  options: RedundantParenthesesOptions,
  out: RedundantParenthesesFinding[],
): void {
  const parent = node.parent;
  if (!parent || parent.name !== "ClassDefinition" || options.ignoreEmptyBaseClasses) return;
  if (hasNewline(node, doc) || hasComment(node) || hasError(node)) return;
  for (let child = node.firstChild; child; child = child.nextSibling)
    if (child.name !== "(" && child.name !== ")" && child.name !== "Comment") return;
  if (headerHasError(parent)) return;
  out.push({ from: node.from, to: node.to, replacement: "" });
}

/** Redundant parentheses of `state`, in source order, under PyCharm's three options. */
export function redundantParenthesesFindings(
  state: EditorState,
  options: RedundantParenthesesOptions = {},
): RedundantParenthesesFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const out: RedundantParenthesesFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      const node = ref.node;
      if (node.name === PARENTHESIZED) visitParenthesized(node, doc, options, out);
      else if (isParenthesizedTuple(node)) visitTuple(node, doc, options, out);
      else if (node.name === "ArgList" && node.parent?.name === "ClassDefinition")
        visitClassArgList(node, doc, options, out);
    },
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_REDUNDANT_PARENTHESES_INSPECTION]?.enabled ??
  enabledByDefault(PYTHON_REDUNDANT_PARENTHESES_INSPECTION);

function optionsOf(profile: ProfileOverrides): RedundantParenthesesOptions {
  return {
    ignorePercOperator: inspectionOption(profile, PYTHON_REDUNDANT_PARENTHESES_INSPECTION, IGNORE_PERC_OPERATOR),
    ignoreTupleInReturn: inspectionOption(profile, PYTHON_REDUNDANT_PARENTHESES_INSPECTION, IGNORE_TUPLE_IN_RETURN),
    ignoreEmptyBaseClasses: inspectionOption(
      profile,
      PYTHON_REDUNDANT_PARENTHESES_INSPECTION,
      IGNORE_EMPTY_BASE_CLASSES,
    ),
  };
}

interface LatestFindings {
  doc: Text;
  findings: RedundantParenthesesFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Reports redundant parentheses in Python documents and removes them from `Alt+Enter`. */
export function pythonRedundantParenthesesExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_REDUNDANT_PARENTHESES_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_REDUNDANT_PARENTHESES_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = redundantParenthesesFindings(view.state, optionsOf(profile));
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
        const visible: RedundantParenthesesFinding[] = [];
        for (const finding of findings) {
          const diagnostic: Diagnostic = {
            range: offsetsToRange(doc, finding.from, finding.to),
            severity: "info",
            message: tx`Remove redundant parentheses`,
            source: PYTHON_SOURCE,
            code: PYTHON_REDUNDANT_PARENTHESES_INSPECTION,
          };
          if (isSuppressed(diagnostic, facts.suppressions)) continue;
          diagnostics.push(diagnostic);
          visible.push(finding);
        }
        latestFindings.set(view, { doc, findings: visible });
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_REDUNDANT_PARENTHESES_PRODUCER, [
          ...applyProfile(now, PYTHON_REDUNDANT_PARENTHESES_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonRedundantParentheses]", e);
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
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_REDUNDANT_PARENTHESES_INSPECTION);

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
        id: `python.removeRedundantParentheses:${finding.from}`,
        label: tx`Remove redundant parentheses`,
        quickFix: true,
        run: () => {
          // The document or profile may have changed while the popup was open.
          if (view.state.readOnly || view.state.doc !== doc) return;
          const now = inspectionProfile();
          if (!isOn(now)) return;
          const still = redundantParenthesesFindings(view.state, optionsOf(now)).find(
            (f) => f.from === finding.from && f.to === finding.to && f.replacement === finding.replacement,
          );
          if (!still || !reports(view.state.doc, still.from)) return;
          view.dispatch({
            changes: { from: still.from, to: still.to, insert: still.replacement },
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
