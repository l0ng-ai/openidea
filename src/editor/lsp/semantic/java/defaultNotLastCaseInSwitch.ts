/**
 * IntelliJ's DefaultNotLastCaseInSwitch inspection: reports a `default` label in a `switch` statement
 * that is followed by another case label, such as `switch (x) { default: a(); break; case 1: ... }`,
 * and offers "Make 'default' the last case" to move the default branch to the end of the switch.
 *
 * Only `switch` statements are checked: `@lezer/java` 1.1.5 parses neither switch expressions nor
 * `when` guards, and a switch expression in `return switch (...) { ... }` recovers as a switch statement
 * after a malformed `return`, so switches outside statement positions, after statements with parse
 * errors, with errors in the header or block, or without a closing `}` are skipped. Errors that
 * `yield` leaves around its operand are tolerated because `yield` is an identifier to the grammar; a
 * direct `yield ...;` statement is recognised from its text.
 *
 * The fix is offered for a `default ->` rule when the rule is complete and its label carries no `when`
 * guard. For an old-style `default:` label, as in IntelliJ, the direct statement before the next label
 * must be a `break` or `yield` statement and, when another label precedes `default`, so must the direct
 * statement before `default`; in addition the last branch must end with a terminating statement
 * (`break`, `return`, `throw`, `continue` or `yield`), so moving `default` past it cannot change which
 * branch runs. Variables of an old-style switch are visible in all later branches, so the fix is not
 * offered either when a later branch uses a variable that `default` declares, or the other way round. The move takes the
 * text from `default` up to the next label, comments included, and inserts it after the last
 * non-whitespace content before `}`, indented as `default` was.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION,
  JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { isMemberName } from "./reassigned";

const INTENTION_ID = "java.makeDefaultLastCase";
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
/** Bodies a `SwitchRule` can have (`-> expression;`, `-> throw ...;` or `-> { ... }`). */
const RULE_BODIES = new Set(["ExpressionStatement", "ThrowStatement", "Block"]);

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION]?.enabled ??
  enabledByDefault(JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION);

/** The move that makes `default` the last case; offsets are in the document. */
export interface DefaultNotLastCaseInSwitchMove {
  /** Start of the removed text: the `default` label or arrow rule. */
  from: number;
  /** End of the removed text: the start of the next label, including comments and whitespace before it. */
  to: number;
  /** Where the text goes: after the last non-whitespace content before the closing `}`. */
  at: number;
  /** The indented text inserted at `at`. */
  insert: string;
}

/** A `default` label followed by another case label in a `switch` statement. */
export interface DefaultNotLastCaseInSwitch {
  /** Start of the `default` keyword (the diagnostic range). */
  from: number;
  /** End of the `default` keyword. */
  to: number;
  /** Start of the switch statement. */
  switchFrom: number;
  /** End of the switch statement. */
  switchTo: number;
  /** End of the `default:` label or `default -> ...` rule, where the action is offered. */
  actionTo: number;
  /** The move that makes `default` the last case, or null when none is safe. */
  move: DefaultNotLastCaseInSwitchMove | null;
}

interface LabelEntry {
  /** The `SwitchLabel` node. */
  label: SyntaxNode;
  /** The `SwitchRule` around an arrow label, else null. */
  rule: SyntaxNode | null;
  /** The `default` keyword of a default label, else null. */
  keyword: SyntaxNode | null;
  /** Start of the text the move takes: the label or rule. */
  from: number;
}

interface SwitchBody {
  block: SyntaxNode;
  close: SyntaxNode;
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
function toleratedError(error: SyntaxNode, block: SyntaxNode, doc: Text): boolean {
  if (isYieldStatement(doc.sliceString(error.from, error.to))) return true;
  for (let node = error.parent; node && node.from >= block.from && node.to <= block.to; node = node.parent) {
    if (node.name === "ExpressionStatement") return isYieldStatement(doc.sliceString(node.from, node.to));
    if (node.name === "Block" || node.name === "SwitchBlock" || node.name === "SwitchRule") return false;
  }
  return false;
}

function blockHasErrors(block: SyntaxNode, doc: Text): boolean {
  let found = false;
  block.cursor().iterate(({ node, type }) => {
    if (!found && type.isError && !toleratedError(node, block, doc)) found = true;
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
function switchBodyOf(node: SyntaxNode, treeLength: number, docLength: number, doc: Text): SwitchBody | null {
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
  const close = closingBrace(block, doc);
  if (!close) return null;
  if (headerHasError(node, block) || blockHasErrors(block, doc)) return null;
  return { block, close };
}

function labelsOf(block: SyntaxNode): LabelEntry[] {
  const out: LabelEntry[] = [];
  for (let child = block.firstChild; child; child = child.nextSibling) {
    if (child.name === "SwitchRule") {
      const label = child.getChild("SwitchLabel");
      if (label) out.push({ label, rule: child, keyword: label.getChild("default"), from: label.from });
    } else if (child.name === "SwitchLabel") {
      out.push({ label: child, rule: null, keyword: child.getChild("default"), from: child.from });
    }
  }
  return out;
}

/** End of the `:` after a colon label, or null when it is missing. */
function colonEnd(label: SyntaxNode): number | null {
  for (let next = label.nextSibling; next; next = next.nextSibling) {
    if (isComment(next)) continue;
    return next.name === ":" ? next.to : null;
  }
  return null;
}

/** The body of an arrow rule, after its label. */
function ruleBody(label: SyntaxNode): SyntaxNode | null {
  for (let child = label.nextSibling; child; child = child.nextSibling) {
    if (RULE_BODIES.has(child.name)) return child;
  }
  return null;
}

/** Whether a `when` identifier sits in the rule header before its body. */
function hasWhenGuard(rule: SyntaxNode, body: SyntaxNode, doc: Text): boolean {
  let found = false;
  rule.cursor().iterate(({ name, from, to }) => {
    if (!found && name === "Identifier" && to <= body.from && doc.sliceString(from, to) === "when") found = true;
  });
  return found;
}

function whitespaceBefore(doc: Text, pos: number, limit: number): string {
  let at = pos;
  while (at > limit && /\s/.test(doc.sliceString(at - 1, at))) at--;
  return doc.sliceString(at, pos);
}

function contentEndBefore(doc: Text, close: number, limit: number): number {
  let end = close;
  while (end > limit && /\s/.test(doc.sliceString(end - 1, end))) end--;
  return end;
}

function moveOf(
  block: SyntaxNode,
  close: SyntaxNode,
  from: number,
  nextFrom: number,
  doc: Text,
): DefaultNotLastCaseInSwitchMove | null {
  if (nextFrom <= from) return null;
  const moved = doc.sliceString(from, nextFrom).replace(/\s+$/, "");
  if (!moved) return null;
  const at = contentEndBefore(doc, close.from, block.from);
  // The insertion point must come after the removed range.
  if (at < nextFrom) return null;
  const insert = whitespaceBefore(doc, from, block.from) + moved;
  // On one line with a trailing `// comment`, the moved branch would become part of it.
  if (block.resolve(at, -1).name === "LineComment" && !/^[^\S\n]*\n/.test(insert)) return null;
  // So would the `}` after a moved branch that ends with one.
  if (block.resolve(from + moved.length, -1).name === "LineComment" && !/\n/.test(doc.sliceString(at, close.from)))
    return null;
  return { from, to: nextFrom, at, insert };
}

function endsWithSemicolon(node: SyntaxNode, doc: Text): boolean {
  return !hasError(node) && doc.sliceString(node.from, node.to).endsWith(";");
}

/** Whether `node` is a direct `break` or `yield` statement that ends its branch. */
function isBreakOrYield(node: SyntaxNode, doc: Text): boolean {
  if (node.name === "BreakStatement") return endsWithSemicolon(node, doc);
  return isYieldStatement(doc.sliceString(node.from, node.to));
}

/** Statements that end a switch branch so it cannot fall through to what follows. */
function isTerminating(node: SyntaxNode, doc: Text): boolean {
  if (
    node.name === "BreakStatement" ||
    node.name === "ContinueStatement" ||
    node.name === "ReturnStatement" ||
    node.name === "ThrowStatement"
  )
    return endsWithSemicolon(node, doc);
  return isYieldStatement(doc.sliceString(node.from, node.to));
}

/** The last statement-like child before the closing `}`, comments and the brace aside. */
function lastBeforeClose(block: SyntaxNode): SyntaxNode | null {
  for (let child = block.lastChild; child; child = child.prevSibling) {
    if (child.name === "}" || child.name === "{" || isComment(child)) continue;
    return child;
  }
  return null;
}

/** Names of the variables that the siblings from `first` up to `end` add to the switch block's scope; a local class stays in its branch. */
function declaredNames(first: SyntaxNode, end: number, doc: Text): Set<string> {
  const names = new Set<string>();
  const add = (def: SyntaxNode | null) => def && names.add(doc.sliceString(def.from, def.to));
  for (let node: SyntaxNode | null = first; node && node.from < end; node = node.nextSibling) {
    // The grammar reads `a.b.c.D<E> n = F::g;` as an assignment to the comparison `a.b.c.D < E > n`,
    // and `>> n` after nested type arguments as a shift.
    let target = node.getChild("AssignmentExpression")?.firstChild;
    if (target?.name === "BinaryExpression") {
      while (target?.name === "BinaryExpression") target = target.lastChild;
      add(target ?? null);
    }
    if (node.name !== "LocalVariableDeclaration") continue;
    // The grammar reads `yield n;` as a declaration of `n` with the type `yield`.
    const type = node.getChild("TypeName");
    if (type && doc.sliceString(type.from, type.to) === "yield") continue;
    for (const declarator of node.getChildren("VariableDeclarator")) add(declarator.getChild("Definition"));
  }
  return names;
}

/** Whether the siblings from `first` up to `end` use one of `names`, or declare it in a nested scope. */
function mentions(first: SyntaxNode, end: number, names: ReadonlySet<string>, doc: Text): boolean {
  if (!names.size) return false;
  const inNode = (node: SyntaxNode): boolean => {
    if (node.name === "TypeName" || node.name === "Definition" || (node.name === "Identifier" && !isMemberName(node)))
      return names.has(doc.sliceString(node.from, node.to));
    for (let child = node.firstChild; child; child = child.nextSibling) if (inNode(child)) return true;
    return false;
  };
  for (let node: SyntaxNode | null = first; node && node.from < end; node = node.nextSibling)
    if (inNode(node)) return true;
  return false;
}

function fixableMove(
  block: SyntaxNode,
  close: SyntaxNode,
  entry: LabelEntry,
  next: LabelEntry,
  before: LabelEntry | undefined,
  doc: Text,
): DefaultNotLastCaseInSwitchMove | null {
  if (entry.rule) {
    if (hasError(entry.rule)) return null;
    const body = ruleBody(entry.label);
    if (!body) return null;
    if (hasWhenGuard(entry.rule, body, doc)) return null;
    return moveOf(block, close, entry.from, next.from, doc);
  }
  if (colonEnd(entry.label) === null) return null;
  const beforeNext = previousCode(next.rule ?? next.label);
  if (!beforeNext || !isBreakOrYield(beforeNext, doc)) return null;
  if (before) {
    const beforeDefault = previousCode(entry.label);
    if (!beforeDefault || !isBreakOrYield(beforeDefault, doc)) return null;
  }
  const last = lastBeforeClose(block);
  if (!last || !isTerminating(last, doc)) return null;
  const rest = next.rule ?? next.label;
  if (mentions(rest, close.from, declaredNames(entry.label, next.from, doc), doc)) return null;
  if (mentions(entry.label, next.from, declaredNames(rest, close.from, doc), doc)) return null;
  return moveOf(block, close, entry.from, next.from, doc);
}

function findingOf(
  node: SyntaxNode,
  treeLength: number,
  docLength: number,
  doc: Text,
): DefaultNotLastCaseInSwitch | null {
  const body = switchBodyOf(node, treeLength, docLength, doc);
  if (!body) return null;
  const labels = labelsOf(body.block);
  let index = -1;
  let seenAfter = false;
  for (let i = labels.length - 1; i >= 0; i--) {
    if (labels[i]!.keyword) {
      if (seenAfter) index = i;
      break;
    }
    seenAfter = true;
  }
  if (index < 0) return null;
  const entry = labels[index]!;
  const next = labels[index + 1]!;
  const keyword = entry.keyword!;
  const actionTo = entry.rule ? entry.rule.to : (colonEnd(entry.label) ?? entry.label.to);
  return {
    from: keyword.from,
    to: keyword.to,
    switchFrom: node.from,
    switchTo: node.to,
    actionTo,
    move: fixableMove(body.block, body.close, entry, next, labels[index - 1], doc),
  };
}

/** Every `default` label followed by another case label in a `switch` statement, in document order. */
export function defaultNotLastCaseInSwitches(
  state: EditorState,
  tree: Tree = syntaxTree(state),
): DefaultNotLastCaseInSwitch[] {
  const out: DefaultNotLastCaseInSwitch[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "SwitchStatement") return;
      const found = findingOf(ref.node, tree.length, state.doc.length, state.doc);
      if (found) out.push(found);
    },
  });
  return out.sort((a, b) => a.from - b.from);
}

/** The finding whose default label contains `pos`. */
export function defaultNotLastCaseInSwitchAt(state: EditorState, pos: number): DefaultNotLastCaseInSwitch | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolve(pos, side); node; node = node.parent) {
      if (node.name !== "SwitchStatement" || pos < node.from || pos > node.to) continue;
      const found = findingOf(node, tree.length, state.doc.length, state.doc);
      if (found && pos >= found.from && pos <= found.actionTo) return found;
    }
  }
  return null;
}

function apply(view: EditorView, move: DefaultNotLastCaseInSwitchMove) {
  const start = move.at - (move.to - move.from);
  const indent = /^\s*/.exec(move.insert)![0].length;
  view.dispatch({
    changes: [
      { from: move.from, to: move.to, insert: "" },
      { from: move.at, to: move.at, insert: move.insert },
    ],
    selection: { anchor: start + indent },
    userEvent: "input",
    scrollIntoView: true,
  });
}

/** The action at the caret: move the `default` branch of the switch to the end. */
export function javaDefaultNotLastCaseInSwitchIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = defaultNotLastCaseInSwitchAt(state, state.selection.main.head);
  if (!found || !found.move) return [];
  const doc = state.doc;
  return [
    {
      id: INTENTION_ID,
      label: tx("Make 'default' the last case"),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup waited for the language server.
        if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
        const current = defaultNotLastCaseInSwitchAt(view.state, view.state.selection.main.head);
        if (!current || !current.move || current.from !== found.from || current.to !== found.to) return;
        apply(view, current.move);
      },
    },
  ];
}

function fixOf(view: EditorView, found: DefaultNotLastCaseInSwitch, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Make 'default' the last case"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const current = defaultNotLastCaseInSwitches(view.state).find(
        (candidate) => candidate.from === found.from && candidate.to === found.to,
      );
      if (!current || !current.move) return;
      apply(view, current.move);
    },
  };
}

/** The fix for each reported default label in the diagnostic range `from..to`. */
export function javaDefaultNotLastCaseInSwitchFixes(
  view: EditorView,
  from: number,
  to: number,
): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  return defaultNotLastCaseInSwitches(state)
    .filter((found) => found.move && found.from <= to && found.to >= from)
    .map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: DefaultNotLastCaseInSwitch): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "warning",
    message: tx("'default' branch not last case in 'switch' statement"),
    source: "Java",
    code: JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION,
  };
}

class DefaultNotLastCaseInSwitchPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_PRODUCER);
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
    setFileDiagnostics(this.path, JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_PRODUCER, items);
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
    const items = defaultNotLastCaseInSwitches(state, tree).map((found) => diagnosticOf(state.doc, found));
    const now = inspectionProfile();
    this.publish([...applyProfile(now, JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_PRODUCER, items)]);
  }
}

/** Reports a `default` label that is not the last case of its `switch` in Java files. */
export function defaultNotLastCaseInSwitchExtension(): Extension {
  return ViewPlugin.fromClass(DefaultNotLastCaseInSwitchPlugin);
}
