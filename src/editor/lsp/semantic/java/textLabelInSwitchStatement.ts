/**
 * IntelliJ's TextLabelInSwitchStatement inspection: reports a statement label written directly
 * inside a `switch` statement, such as `case 1: loop: for (...) { ... }` or `case 1: case2: break;`,
 * since it is often a typo for a `case` label or an accidental jump target. There is no quick fix.
 *
 * Only direct `LabeledStatement` children of a classic `SwitchBlock` are reported: labels inside a
 * block or another nested statement are not. `@lezer/java` 1.1.5 parses neither switch expressions
 * nor `when` guards, and a switch expression in `return switch (...) { ... }` recovers as a switch
 * statement after a malformed `return`, so switches outside statement positions, after statements
 * with parse errors, with errors in the header or block, or without a closing `}` are skipped.
 * Errors that `yield` leaves around its operand are tolerated because `yield` is an identifier to
 * the grammar, and so is the empty error left when a label is followed directly by another case
 * label (`case 1: label: case 2:`). A label that a nested `break label` still uses is reported as
 * well, as in IntelliJ.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_INSPECTION,
  JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INSPECT_DELAY = 300;
/** What can follow `yield` when it names a variable: an operator, call, index, member access or label colon. */
const NOT_YIELD_STATEMENT = /^\s*(?:[=.,;:?()[\]{}]|[-+*/%&|^<>]=?|\+\+|--|<<|>>>?)/;
/** Containers whose direct child `SwitchStatement` is a statement, not a recovered expression. */
const STATEMENT_PARENTS = new Set([
  "Program",
  "Block",
  "ConstructorBody",
  "SwitchBlock",
  "LabeledStatement",
  "IfStatement",
  "WhileStatement",
  "DoStatement",
  "ForStatement",
  "EnhancedForStatement",
]);
/** Statements that always end with `;`; a recovered one before a switch means the switch came from an expression. */
const SEMICOLON_STATEMENTS = new Set([
  "ExpressionStatement",
  "LocalVariableDeclaration",
  "ReturnStatement",
  "ThrowStatement",
  "BreakStatement",
  "ContinueStatement",
  "DoStatement",
  "AssertStatement",
  "ExplicitConstructorInvocation",
]);

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_INSPECTION]?.enabled ??
  enabledByDefault(JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_INSPECTION);

/** A statement label written directly inside a `switch` statement; offsets are in the document. */
export interface TextLabelInSwitchStatement {
  /** The label name. */
  label: string;
  /** Start of the label identifier (the diagnostic range). */
  from: number;
  /** End of the label identifier. */
  to: number;
  /** Start of the switch statement. */
  switchFrom: number;
  /** End of the switch statement. */
  switchTo: number;
}

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

const isComment = (node: SyntaxNode) => node.name === "LineComment" || node.name === "BlockComment";

/** The nearest previous sibling that is not a comment. */
function previousCode(node: SyntaxNode): SyntaxNode | null {
  for (let prev = node.prevSibling; prev; prev = prev.prevSibling) if (!isComment(prev)) return prev;
  return null;
}

/** The nearest following sibling that is not a comment or an empty error node. */
function nextCode(node: SyntaxNode): SyntaxNode | null {
  for (let next = node.nextSibling; next; next = next.nextSibling) {
    if (isComment(next)) continue;
    if (next.type.isError && next.from === next.to) continue;
    return next;
  }
  return null;
}

/** A direct `yield <expression>;` statement, recognised from its text since `yield` is an identifier to the grammar. */
function isYieldStatement(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("yield") || !trimmed.endsWith(";")) return false;
  if (!/^yield(?:\s|$)/.test(trimmed)) return false;
  const rest = trimmed.slice("yield".length);
  if (!rest.trim()) return false;
  return !NOT_YIELD_STATEMENT.test(rest);
}

/** Whether the error is one of the ones `@lezer/java` leaves around a `yield ...;` statement. */
function toleratedYieldError(error: SyntaxNode, block: SyntaxNode, doc: Text): boolean {
  if (isYieldStatement(doc.sliceString(error.from, error.to))) return true;
  for (let node = error.parent; node && node.from >= block.from && node.to <= block.to; node = node.parent) {
    if (node.name === "ExpressionStatement") return isYieldStatement(doc.sliceString(node.from, node.to));
    if (node.name === "Block" || node.name === "SwitchBlock" || node.name === "SwitchRule") return false;
  }
  return false;
}

/** Whether `labeled` is a direct child of `block`, or nested in direct labeled children of it, before a case label. */
function labelBeforeCase(labeled: SyntaxNode, block: SyntaxNode): boolean {
  let outer = labeled;
  while (outer.parent?.name === "LabeledStatement") outer = outer.parent;
  if (outer.parent !== block) return false;
  return nextCode(outer)?.name === "SwitchLabel";
}

/** The empty error `@lezer/java` leaves after `label:` when another case label follows it directly. */
function toleratedLabelError(error: SyntaxNode, block: SyntaxNode): boolean {
  if (error.from !== error.to || !error.parent) return false;
  if (error.parent.name === "LabeledStatement") return labelBeforeCase(error.parent, block);
  if (error.parent !== block) return false;
  let prev = previousCode(error);
  if (prev?.name === ":") prev = previousCode(prev);
  return prev?.name === "LabeledStatement" && nextCode(error)?.name === "SwitchLabel";
}

function blockHasErrors(block: SyntaxNode, doc: Text): boolean {
  let found = false;
  block.cursor().iterate(({ node, type }) => {
    if (!found && type.isError && !toleratedYieldError(node, block, doc) && !toleratedLabelError(node, block))
      found = true;
  });
  return found;
}

/** Whether an error lies outside the block, in the `switch (...)` header. */
function headerHasError(node: SyntaxNode, block: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type, from, to }) => {
    if (!found && type.isError && (from < block.from || to > block.to)) found = true;
  });
  return found;
}

function closingBrace(block: SyntaxNode, doc: Text): SyntaxNode | null {
  const close = block.lastChild;
  if (!close || close.name !== "}" || close.to !== block.to) return null;
  return doc.sliceString(close.from, close.to) === "}" ? close : null;
}

/** The block of a complete switch statement, or null for a recovered switch expression or broken code. */
function switchBodyOf(node: SyntaxNode, treeLength: number, docLength: number, doc: Text): SyntaxNode | null {
  if (node.name !== "SwitchStatement") return null;
  // The rest of a long file may not be parsed yet.
  if (node.to >= treeLength && treeLength < docLength) return null;
  if (!node.parent || !STATEMENT_PARENTS.has(node.parent.name)) return null;
  const prev = previousCode(node);
  if (prev) {
    const text = doc.sliceString(prev.from, prev.to);
    // A switch expression in `return switch (...)` recovers after a return or declaration that never got its `;`.
    if (hasError(prev) && !isYieldStatement(text)) return null;
    if (SEMICOLON_STATEMENTS.has(prev.name) && !text.endsWith(";")) return null;
  }
  if (!node.getChild("switch") || !node.getChild("ParenthesizedExpression")) return null;
  const block = node.getChild("SwitchBlock");
  if (!block || block.firstChild?.name !== "{") return null;
  if (!closingBrace(block, doc)) return null;
  if (headerHasError(node, block) || blockHasErrors(block, doc)) return null;
  return block;
}

/** The `Label` nodes of the direct `LabeledStatement` children of `block`, in document order. */
function directLabels(block: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = block.firstChild; child; child = child.nextSibling) {
    if (child.name !== "LabeledStatement") continue;
    const label = child.getChild("Label");
    if (label) out.push(label);
  }
  return out;
}

/** Every statement label written directly inside a `switch` statement, in document order. */
export function textLabelsInSwitchStatements(
  state: EditorState,
  tree: Tree = syntaxTree(state),
): TextLabelInSwitchStatement[] {
  const out: TextLabelInSwitchStatement[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "SwitchStatement") return;
      const block = switchBodyOf(ref.node, tree.length, state.doc.length, state.doc);
      if (!block) return;
      for (const label of directLabels(block)) {
        const name = state.doc.sliceString(label.from, label.to);
        if (!name) continue;
        out.push({
          label: name,
          from: label.from,
          to: label.to,
          switchFrom: ref.node.from,
          switchTo: ref.node.to,
        });
      }
    },
  });
  return out.sort((a, b) => a.from - b.from);
}

function diagnosticOf(text: Text, found: TextLabelInSwitchStatement): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "warning",
    message: tx`Text label ${found.label} in 'switch' statement`,
    source: "Java",
    code: JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_INSPECTION,
  };
}

class TextLabelInSwitchStatementPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_PRODUCER);
    this.offProfile = subscribeInspectionProfile(() => this.schedule());
    this.schedule();
  }

  update(u: ViewUpdate) {
    if (u.docChanged) this.schedule();
  }

  destroy() {
    this.schedule.cancel();
    this.offProfile();
    this.release?.();
  }

  private publish(items: Diagnostic[]) {
    if (!this.path) return;
    setFileDiagnostics(this.path, JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_PRODUCER, items);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private run() {
    const doc = docOf(this.view);
    if (!doc || isLibrarySource(doc)) return;
    if (!isOn()) {
      this.publish([]);
      return;
    }
    const state = this.view.state;
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    const items = textLabelsInSwitchStatements(state, tree).map((found) => diagnosticOf(state.doc, found));
    const now = inspectionProfile();
    this.publish([...applyProfile(now, JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_PRODUCER, items)]);
  }
}

/** Reports statement labels written directly inside `switch` statements in Java files. */
export function textLabelInSwitchStatementExtension(): Extension {
  return ViewPlugin.fromClass(TextLabelInSwitchStatementPlugin);
}
