/**
 * PhpStorm's PhpUnnecessaryStopStatementInspection and quick fix.
 *
 * A bare `return;` that is the last statement of a function or method, and a bare `continue;`
 * that is the last statement of a loop, are reported as "Unnecessary 'return/continue' statement".
 * The "Remove" quick fix deletes the statement, together with its line when it is alone on it.
 * Return or continue statements with an expression, unbraced loop bodies, statements inside
 * nested blocks (`if`, `switch`, `try`, `finally`), closures and incomplete code are left alone.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION,
  PHP_UNNECESSARY_STOP_STATEMENT_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INTENTION_ID = "php.removeUnnecessaryStopStatement";
const INSPECT_DELAY = 300;

export type StopScope = "function" | "method" | "loop";

export interface UnnecessaryStopStatement {
  /** The whole `return;` or `continue;`. */
  from: number;
  to: number;
  scope: StopScope;
  /** The PhpStorm message for the scope. */
  message: string;
  /** The edit that removes the statement, with its line when it is alone on it. */
  change: { from: number; to: number; insert: string };
  /** Where the caret goes after `change`. */
  caret: number;
}

const LOOP_END: Record<string, string> = {
  WhileStatement: "endwhile",
  ForStatement: "endfor",
  ForeachStatement: "endforeach",
};

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION]?.enabled ??
  enabledByDefault(PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION);

function messageOf(scope: StopScope): string {
  if (scope === "loop") return tx("'continue' is unnecessary because it is the last statement in the loop");
  if (scope === "method") return tx("'return' is unnecessary because it is the last statement in the method");
  return tx("'return' is unnecessary because it is the last statement in the function");
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

const isComment = (node: SyntaxNode) => node.name.endsWith("Comment");

function hasError(node: SyntaxNode): boolean {
  if (node.type.isError) return true;
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

/** A bare `return;` or `continue;`, without an expression or a comment inside it. */
function isBareStop(statement: SyntaxNode, doc: Text, keyword: "return" | "continue"): boolean {
  const [word, semicolon, ...rest] = childrenOf(statement);
  if (word?.name !== keyword || semicolon?.name !== ";" || rest.length) return false;
  return doc.sliceString(word.to, semicolon.from).trim() === "";
}

function isCompleteBlock(body: SyntaxNode): boolean {
  return body.name === "Block" && body.firstChild?.name === "{" && body.lastChild?.name === "}";
}

/** The last direct statement of a body, ignoring its delimiters and comments after the statement. */
function lastStatement(body: SyntaxNode): SyntaxNode | null {
  for (let child = body.lastChild; child; child = child.prevSibling) {
    if (child.name === "{" || child.name === "}" || child.name === ":" || isComment(child)) continue;
    return child;
  }
  return null;
}

/** Whether only comments follow `node` among its siblings (so nothing unread comes after the body). */
function onlyCommentsAfter(node: SyntaxNode): boolean {
  for (let next = node.nextSibling; next; next = next.nextSibling) if (!isComment(next)) return false;
  return true;
}

/** `do { … } while (…);`: the `while`, its condition and the closing semicolon follow the body. */
function hasDoTail(body: SyntaxNode): boolean {
  let sawWhile = false;
  let sawCondition = false;
  for (let child = body.nextSibling; child; child = child.nextSibling) {
    if (isComment(child)) continue;
    if (!sawWhile) {
      if (child.name !== "while") return false;
      sawWhile = true;
    } else if (!sawCondition) {
      if (child.name !== "ParenthesizedExpression") return false;
      sawCondition = true;
    } else {
      if (child.name !== ";") return false;
      for (let rest = child.nextSibling; rest; rest = rest.nextSibling) if (!isComment(rest)) return false;
      return true;
    }
  }
  return false;
}

/** `while ($x): … endwhile;` (or `for`/`foreach`): the closing keyword and semicolon follow the body. */
function hasColonTail(body: SyntaxNode, end: string): boolean {
  let sawEnd = false;
  let sawSemicolon = false;
  for (let child = body.nextSibling; child; child = child.nextSibling) {
    if (isComment(child)) continue;
    if (sawSemicolon) return false;
    if (!sawEnd) {
      if (child.name !== end) return false;
      sawEnd = true;
    } else {
      if (child.name !== ";") return false;
      sawSemicolon = true;
    }
  }
  return sawEnd && sawSemicolon;
}

/** Whether `statement` is the last statement of a function, method or loop; null otherwise. */
function scopeOf(statement: SyntaxNode, parsed: number, docLength: number): StopScope | null {
  const body = statement.parent;
  if (!body) return null;
  if (body.name === "Block") {
    if (!isCompleteBlock(body)) return null;
  } else if (body.name === "ColonBlock") {
    if (body.firstChild?.name !== ":") return null;
  } else {
    return null;
  }
  const owner = body.parent;
  if (!owner) return null;
  // The rest of a long file may not be parsed yet.
  if (parsed < docLength && owner.to >= parsed) return null;
  if (hasError(owner)) return null;
  const last = lastStatement(body);
  if (!last || last.from !== statement.from || last.to !== statement.to) return null;

  if (statement.name === "ReturnStatement") {
    if (body.name !== "Block") return null;
    if (owner.name === "FunctionDefinition" && onlyCommentsAfter(body)) return "function";
    if (owner.name === "MethodDeclaration" && onlyCommentsAfter(body)) return "method";
    // Closures (`FunctionExpression`) and property hooks have other node shapes and stay alone.
    return null;
  }
  if (statement.name === "ContinueStatement") {
    if (body.name === "Block") {
      if (owner.name === "DoStatement") return hasDoTail(body) ? "loop" : null;
      if (LOOP_END[owner.name] && onlyCommentsAfter(body)) return "loop";
      return null;
    }
    const end = LOOP_END[owner.name];
    return end && hasColonTail(body, end) ? "loop" : null;
  }
  return null;
}

/** The edit that removes `statement`, keeping comments and other code on the same line. */
function changeFor(
  statement: SyntaxNode,
  doc: Text,
): { change: { from: number; to: number; insert: string }; caret: number } {
  const { from, to } = statement;
  const startLine = doc.lineAt(from);
  const endLine = doc.lineAt(to);
  const before = startLine.text.slice(0, from - startLine.from);
  const after = endLine.text.slice(to - endLine.from);
  const blank = (text: string) => /^[ \t]*$/.test(text);
  if (startLine.number !== endLine.number) {
    if (blank(before) && blank(after)) {
      const end = endLine.number < doc.lines ? doc.line(endLine.number + 1).from : doc.length;
      return { change: { from: startLine.from, to: end, insert: "" }, caret: startLine.from };
    }
    return { change: { from, to, insert: "" }, caret: from };
  }
  // The statement stands alone on its line: remove the line and its line break.
  if (blank(before) && blank(after)) {
    const end = startLine.number < doc.lines ? doc.line(startLine.number + 1).from : doc.length;
    return { change: { from: startLine.from, to: end, insert: "" }, caret: startLine.from };
  }
  const isHorizontal = (index: number) => startLine.text[index] === " " || startLine.text[index] === "\t";
  let changeFrom = from;
  let changeTo = to;
  if (after.trim() !== "") {
    // Keep a comment or code after the statement: remove the following horizontal whitespace.
    while (changeTo < startLine.to && isHorizontal(changeTo - startLine.from)) changeTo++;
  } else if (before.trim() !== "") {
    // The statement ends the line after code: remove the whitespace before it.
    while (changeFrom > startLine.from && isHorizontal(changeFrom - startLine.from - 1)) changeFrom--;
  }
  return { change: { from: changeFrom, to: changeTo, insert: "" }, caret: changeFrom };
}

function findingOf(statement: SyntaxNode, doc: Text, scope: StopScope): UnnecessaryStopStatement {
  const { change, caret } = changeFor(statement, doc);
  return {
    from: statement.from,
    to: statement.to,
    scope,
    message: messageOf(scope),
    change,
    caret,
  };
}

/** Every unnecessary stop statement in `state`, in document order. */
export function unnecessaryStopStatements(
  state: EditorState,
  tree: Tree = syntaxTree(state),
): UnnecessaryStopStatement[] {
  const { doc } = state;
  const parsed = tree.length;
  const out: UnnecessaryStopStatement[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "ReturnStatement" && ref.name !== "ContinueStatement") return;
      const keyword = ref.name === "ReturnStatement" ? "return" : "continue";
      if (!isBareStop(ref.node, doc, keyword)) return;
      // The rest of a long file may not be parsed yet.
      if (parsed < doc.length && ref.to >= parsed) return;
      const scope = scopeOf(ref.node, parsed, doc.length);
      if (scope) out.push(findingOf(ref.node, doc, scope));
    },
  });
  return out.sort((a, b) => a.from - b.from);
}

/** The unnecessary stop statement whose range contains `pos`, if any. */
export function unnecessaryStopStatementAt(state: EditorState, pos: number): UnnecessaryStopStatement | null {
  return unnecessaryStopStatements(state).find((found) => pos >= found.from && pos <= found.to) ?? null;
}

function apply(view: EditorView, found: UnnecessaryStopStatement) {
  view.dispatch({
    changes: found.change,
    selection: { anchor: found.caret },
    userEvent: "input",
    scrollIntoView: true,
  });
}

function fixOf(view: EditorView, found: UnnecessaryStopStatement, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Remove"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const still = unnecessaryStopStatementAt(view.state, found.from);
      if (!still || still.from !== found.from || still.to !== found.to || still.scope !== found.scope) return;
      apply(view, still);
    },
  };
}

/** The "Remove" action at the caret: delete the unnecessary stop statement. */
export function phpUnnecessaryStopStatementIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = unnecessaryStopStatementAt(state, state.selection.main.head);
  if (!found) return [];
  return [
    {
      id: INTENTION_ID,
      label: tx("Remove"),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup waited for the language server.
        if (view.state.readOnly || docOf(view)?.readOnly) return;
        const now = unnecessaryStopStatementAt(view.state, view.state.selection.main.head);
        if (!now) return;
        apply(view, now);
      },
    },
  ];
}

/** The fix for each unnecessary stop statement of the diagnostic range `from..to`. */
export function phpUnnecessaryStopStatementFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  const all = unnecessaryStopStatements(state);
  const exact = all.filter((found) => found.from === from && found.to === to);
  const inside = all.filter((found) => found.from >= from && found.to <= to);
  const matches = exact.length
    ? exact
    : inside.length
      ? inside
      : all.filter((found) => found.from <= to && found.to >= from);
  return matches.map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: UnnecessaryStopStatement): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "info",
    message: found.message,
    source: "PHP",
    code: PHP_UNNECESSARY_STOP_STATEMENT_INSPECTION,
  };
}

class UnnecessaryStopStatementPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, PHP_UNNECESSARY_STOP_STATEMENT_PRODUCER);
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
    setFileDiagnostics(this.path, PHP_UNNECESSARY_STOP_STATEMENT_PRODUCER, items);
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
    const diagnostics = unnecessaryStopStatements(state, tree).map((found) => diagnosticOf(state.doc, found));
    const now = inspectionProfile();
    this.publish([...applyProfile(now, PHP_UNNECESSARY_STOP_STATEMENT_PRODUCER, diagnostics)]);
  }
}

/** Reports unnecessary final `return;` and `continue;` statements in PHP files. */
export function phpUnnecessaryStopStatementExtension(): Extension {
  return ViewPlugin.fromClass(UnnecessaryStopStatementPlugin);
}
