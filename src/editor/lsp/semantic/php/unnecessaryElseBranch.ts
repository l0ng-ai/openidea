/**
 * PhpStorm's PhpUnnecessaryElseBranchInspection and "Remove else" fix.
 *
 * Reports the final `else` of an `if` statement when every preceding branch (the `if` and any
 * `elseif` branches) always ends with a terminating statement, since the `else` keyword can be
 * dropped and its body left after the `if` without changing which code runs. As in PhpStorm the
 * inspection is INFORMATION level: `defaultLevel: "none"` highlights nothing until a profile
 * raises it, while Alt+Enter still offers the fix at the caret.
 *
 * Only direct terminating statements count: a branch body must be a complete block whose last
 * direct statement is a `return` with an expression or a `throw` statement, or the branch must be
 * a single such statement. `exit`/`die`, `goto`, loops, nested control flow, `try`/`catch`, a bare
 * `return;`, alternative syntax (`else:` / `endif`) and incomplete code are left alone. An
 * `if`/`elseif`/`else` chain is reported only when every preceding branch terminates. A comment
 * between the preceding branch and `else`, or between `else` and its body, is treated as attached
 * to the `else` keyword and the `if` is left alone; an `else` body containing comments is reported
 * but gets no fix. An `else` that declares a function or class outside of any function is needed: PHP may
 * declare those before it runs the file, unless a statement holds them. The fix removes `else`, unwraps
 * an `else` block to follow the `if` at the `else` line's indentation, or moves a single-statement body
 * the same way, keeping surrounding comments and line endings. Lines inside a string, heredoc or HTML
 * stay as they are: there the indentation is part of the text.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION,
  PHP_UNNECESSARY_ELSE_BRANCH_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { elseFollows, endsInOpenIf } from "./danglingElse";

const INTENTION_ID = "php.removeElse";
/** Parents whose children are a statement list, so the `else` body can follow the `if` as a statement of its own. */
const STATEMENT_LISTS = new Set(["Template", "Block", "ColonBlock", "CaseStatement", "DefaultStatement"]);
/** Declarations that PHP may make before it runs the file. */
const HOISTED = new Set(["FunctionDefinition", "ClassDeclaration", "InterfaceDeclaration", "TraitDeclaration"]);
/** Nodes whose text may go over several lines, where blanks count. */
const LITERALS = new Set(["String", "HeredocString", "ShellExpression", "TextInterpolation"]);
const INSPECT_DELAY = 300;

/** An `else` branch that is redundant because every preceding branch terminates; offsets are in the document. */
export interface UnnecessaryElseBranch {
  /** Start of the `else` keyword (the diagnostic range). */
  from: number;
  /** End of the `else` keyword. */
  to: number;
  /** The PhpStorm message. */
  message: string;
  /** The edit that removes `else` and unwraps its body; absent when a comment or shape makes it unsafe. */
  change?: { from: number; to: number; insert: string };
  /** Where the caret goes after `change`. */
  caret?: number;
}

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION]?.enabled ??
  enabledByDefault(PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION);

function messageOf(): string {
  return tx("Unnecessary 'else'");
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

const isComment = (node: SyntaxNode) => node.name.endsWith("Comment");

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

function hasComment(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name }) => {
    if (name.endsWith("Comment")) found = true;
  });
  return found;
}

function leadingWhitespace(text: string): string {
  return /^[ \t]*/.exec(text)?.[0] ?? "";
}

/** The indentation of the line containing `pos`. */
function lineIndentAt(doc: Text, pos: number): string {
  return leadingWhitespace(doc.lineAt(pos).text);
}

function isCompleteBlock(block: SyntaxNode, state: EditorState): boolean {
  return (
    block.name === "Block" &&
    block.firstChild?.name === "{" &&
    block.lastChild?.name === "}" &&
    state.sliceDoc(block.from, block.from + 1) === "{" &&
    state.sliceDoc(block.to - 1, block.to) === "}"
  );
}

/** The last direct statement of a block, ignoring its delimiters and comments after the statement. */
function lastDirectStatement(block: SyntaxNode): SyntaxNode | null {
  for (let child = block.lastChild; child; child = child.prevSibling) {
    if (child.name === "{" || child.name === "}" || child.name === ":" || isComment(child)) continue;
    return child;
  }
  return null;
}

/** A `return <expression>;` statement (a bare `return;` is left alone). */
function isReturnWithExpression(statement: SyntaxNode, state: EditorState): boolean {
  if (statement.name !== "ReturnStatement") return false;
  const parts = childrenOf(statement).filter((part) => !isComment(part));
  if (parts.length < 3) return false;
  const keyword = parts[0]!;
  const semicolon = parts.at(-1)!;
  return (
    state.sliceDoc(keyword.from, keyword.to).toLowerCase() === "return" &&
    semicolon.name === ";" &&
    semicolon.to === statement.to
  );
}

/** A whole `throw <expression>;` expression statement. */
function isThrowStatement(statement: SyntaxNode, state: EditorState): boolean {
  if (statement.name !== "ExpressionStatement") return false;
  const parts = childrenOf(statement).filter((part) => !isComment(part));
  if (parts.length !== 2) return false;
  const expression = parts[0]!;
  const semicolon = parts[1]!;
  if (expression.name !== "ThrowExpression" || semicolon.name !== ";" || semicolon.to !== statement.to) return false;
  const inner = childrenOf(expression).filter((part) => !isComment(part));
  if (inner.length < 2) return false;
  const keyword = inner[0]!;
  return state.sliceDoc(keyword.from, keyword.to).toLowerCase() === "throw";
}

function isTerminatingStatement(statement: SyntaxNode, state: EditorState): boolean {
  return isReturnWithExpression(statement, state) || isThrowStatement(statement, state);
}

/** Whether a branch body ends directly with a terminating `return` or `throw`. */
function branchTerminates(body: SyntaxNode, state: EditorState): boolean {
  if (body.name === "Block") {
    if (!isCompleteBlock(body, state)) return false;
    const last = lastDirectStatement(body);
    return !!last && isTerminatingStatement(last, state);
  }
  if (body.name === "ColonBlock") return false;
  return isTerminatingStatement(body, state);
}

interface IfParts {
  /** Bodies of the `if` and every `elseif` branch before the final `else`. */
  branches: SyntaxNode[];
  elseKeyword: SyntaxNode;
  elseBody: SyntaxNode;
}

/** The branches and final `else` of an `if` statement with no alternative syntax or comment on `else`. */
function partsOf(ifNode: SyntaxNode): IfParts | null {
  const kids = childrenOf(ifNode);
  if (kids.some((kid) => kid.name === "endif")) return null;
  const elseIndex = kids.findIndex((kid) => kid.name === "else");
  if (elseIndex < 0) return null;

  // Comments directly before `else` belong to the branch or the keyword; removing it would move them.
  let lastBeforeElse = elseIndex - 1;
  while (lastBeforeElse >= 0 && isComment(kids[lastBeforeElse]!)) lastBeforeElse--;
  if (lastBeforeElse + 1 !== elseIndex) return null;

  const before = kids.slice(0, elseIndex).filter((kid) => !isComment(kid));
  if (before.length < 3 || before[0]!.name !== "if" || before[1]!.name !== "ParenthesizedExpression") return null;
  const branches: SyntaxNode[] = [];
  let i = 1;
  while (i < before.length) {
    if (before[i]!.name !== "ParenthesizedExpression") return null;
    const body = before[i + 1];
    if (!body || body.name === "ColonBlock") return null;
    branches.push(body);
    i += 2;
    if (i < before.length) {
      if (before[i]!.name !== "elseif") return null;
      i++;
      if (i >= before.length) return null;
    }
  }
  if (!branches.length) return null;

  // A comment between `else` and its body is attached to `else` too.
  let bodyIndex = elseIndex + 1;
  while (bodyIndex < kids.length && isComment(kids[bodyIndex]!)) bodyIndex++;
  if (bodyIndex !== elseIndex + 1 || bodyIndex >= kids.length) return null;
  const elseBody = kids[bodyIndex]!;
  if (elseBody.name === "ColonBlock" || elseBody.type.isError) return null;
  for (let next = bodyIndex + 1; next < kids.length; next++) if (!isComment(kids[next]!)) return null;
  return { branches, elseKeyword: kids[elseIndex]!, elseBody };
}

/** Tells whether a line starts or ends (at the given position) inside a string, heredoc or HTML in `node`. */
function insideLiteral(node: SyntaxNode, doc: Text): (pos: number) => boolean {
  const literals: Array<{ from: number; to: number }> = [];
  node.cursor().iterate(({ name, from, to }) => {
    if (LITERALS.has(name) && doc.lineAt(from).to < to) literals.push({ from, to });
  });
  return (pos) => literals.some(({ from, to }) => from < pos && pos < to);
}

/** The statements of an `else` block unwrapped at `base` indentation, first line without indentation. */
function unwrapBlock(state: EditorState, block: SyntaxNode, base: string): string | null {
  if (!isCompleteBlock(block, state) || hasComment(block)) return null;
  const { doc } = state;
  const inLiteral = insideLiteral(block, doc);
  const [from, to] = [block.from + 1, block.to - 1];
  const first = doc.lineAt(from);
  if (to <= first.to) return doc.sliceString(from, to).trim();
  const trimmedEnd = (text: string, end: number) => (inLiteral(end) ? text : text.trimEnd());
  const opening = trimmedEnd(doc.sliceString(from, first.to).trimStart(), first.to);
  const lines: Array<{ text: string; literal: boolean }> = [];
  for (let n = first.number + 1; n <= doc.lineAt(to).number; n++) {
    const line = doc.line(n);
    const end = Math.min(line.to, to);
    lines.push({ text: trimmedEnd(doc.sliceString(line.from, end), end), literal: inLiteral(line.from) });
  }
  const indents = lines
    .filter(({ text, literal }) => text && !literal)
    .map(({ text }) => leadingWhitespace(text).length);
  const indent = indents.length ? Math.min(...indents) : 0;
  const out = lines.map(({ text, literal }) => (literal || !text ? text : base + text.slice(indent)));
  if (opening) out.unshift(opening);
  while (out[0] === "") out.shift();
  while (out.at(-1) === "") out.pop();
  if (!opening && out.length) out[0] = out[0]!.slice(base.length);
  return out.join(state.lineBreak);
}

/** The source of `statement` with its later lines moved from `from` indentation to `to`. */
function reindent(state: EditorState, statement: SyntaxNode, from: string, to: string): string {
  const inLiteral = insideLiteral(statement, state.doc);
  let pos = statement.from;
  return state
    .sliceDoc(statement.from, statement.to)
    .split(state.lineBreak)
    .map((line, i) => {
      const start = pos;
      pos += line.length + 1;
      return i && line.trim() && !inLiteral(start) && line.startsWith(from) ? to + line.slice(from.length) : line;
    })
    .join(state.lineBreak);
}

function changeOf(
  state: EditorState,
  parts: IfParts,
): { change: { from: number; to: number; insert: string }; caret: number } | null {
  const { doc } = state;
  const { branches, elseKeyword, elseBody } = parts;
  const prevEnd = branches.at(-1)!.to;
  const elseFrom = elseKeyword.from;
  const bodyFrom = elseBody.from;
  const bodyTo = elseBody.to;
  // The blank that `<?php` needs after it went with the `}`.
  const spaced = (text: string) =>
    /<\?php$/i.test(text) && /\S/.test(doc.sliceString(bodyTo, bodyTo + 1)) ? `${text} ` : text;
  const eol = state.lineBreak;
  const base = lineIndentAt(doc, elseFrom);
  const sameLineAsPrev = doc.lineAt(prevEnd).number === doc.lineAt(elseFrom).number;
  const bodyOnElseLine = doc.lineAt(bodyFrom).number === doc.lineAt(elseFrom).number;
  const gapBeforeElse = state.sliceDoc(prevEnd, elseFrom);

  if (elseBody.name === "Block") {
    const unwrapped = unwrapBlock(state, elseBody, base);
    if (unwrapped === null) return null;
    if (unwrapped === "") {
      const change = { from: prevEnd, to: bodyTo, insert: "" };
      return { change, caret: change.from };
    }
    const multiline = state.sliceDoc(elseBody.from + 1, elseBody.to - 1).includes(eol);
    const separator = !sameLineAsPrev ? gapBeforeElse : multiline ? eol + base : " ";
    const change = { from: prevEnd, to: bodyTo, insert: separator + spaced(unwrapped) };
    return { change, caret: prevEnd + separator.length };
  }

  if (hasComment(elseBody)) return null;
  const bodyText = state.sliceDoc(bodyFrom, bodyTo);
  const formatted = bodyOnElseLine ? bodyText : reindent(state, elseBody, lineIndentAt(doc, bodyFrom), base);
  const separator = !sameLineAsPrev ? gapBeforeElse : bodyOnElseLine ? " " : eol + base;
  if (formatted === bodyText) {
    const change = { from: prevEnd, to: bodyFrom, insert: separator };
    return { change, caret: change.from + separator.length };
  }
  const change = { from: prevEnd, to: bodyTo, insert: separator + formatted };
  return { change, caret: prevEnd + separator.length };
}

function endsWithSemicolon(node: SyntaxNode, state: EditorState): boolean {
  return state.sliceDoc(node.from, node.to).trimEnd().endsWith(";");
}

/** Whether `node` is only in blocks of their own, so declarations next to it may apply before the file runs. */
function atTopLevel(node: SyntaxNode): boolean {
  let parent = node.parent;
  while (parent?.name === "Block") parent = parent.parent;
  return parent?.name === "Template" || parent?.name === "NamespaceDefinition";
}

/** Whether `node` is such a declaration, or a block with one that no other statement holds. */
const declares = (node: SyntaxNode): boolean =>
  HOISTED.has(node.name) || (node.name === "Block" && childrenOf(node).some(declares));

function findingOf(ifNode: SyntaxNode, state: EditorState): UnnecessaryElseBranch | null {
  if (hasError(ifNode)) return null;
  // In `if ($a) { … } else if ($b) return 1; else f();` or `while ($a) if ($b) return 1; else f();` the
  // `else` body would leave the outer statement and run in cases where it doesn't now.
  if (!STATEMENT_LISTS.has(ifNode.parent?.name ?? "")) return null;
  const parts = partsOf(ifNode);
  if (!parts) return null;
  if (!parts.branches.every((body) => branchTerminates(body, state))) return null;
  const { elseBody } = parts;
  // `if (function_exists("f")) return 1; else { function f() {} }`: `f` would exist from the start.
  if (declares(elseBody) && atTopLevel(ifNode)) return null;
  if (elseBody.name === "Block") {
    if (!isCompleteBlock(elseBody, state)) return null;
  } else if (
    (elseBody.name === "ExpressionStatement" || elseBody.name === "ReturnStatement") &&
    !endsWithSemicolon(elseBody, state)
  ) {
    return null;
  }
  const message = messageOf();
  const base = { from: parts.elseKeyword.from, to: parts.elseKeyword.to, message };
  if (hasComment(elseBody)) return base;
  if (elseBody.name === "Block" && elseFollows(ifNode)) {
    // `if ($a): if ($b) return 1; else { if ($c) f(); } else: …`: the `else:` would belong to the last `if`.
    const last = lastDirectStatement(elseBody);
    if (!last || endsInOpenIf(last)) return base;
  }
  const computed = changeOf(state, parts);
  return computed ? { ...base, ...computed } : base;
}

/** Every unnecessary `else` branch in `state`, in document order. */
export function unnecessaryElseBranches(state: EditorState, tree: Tree = syntaxTree(state)): UnnecessaryElseBranch[] {
  const { doc } = state;
  const parsed = tree.length;
  const out: UnnecessaryElseBranch[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "IfStatement") return;
      // The rest of a long file may not be parsed yet.
      if (parsed < doc.length && ref.to >= parsed) return;
      const found = findingOf(ref.node, state);
      if (found) out.push(found);
    },
  });
  return out.sort((a, b) => a.from - b.from);
}

/** The unnecessary `else` branch whose `else` keyword contains `pos`, if any. */
export function unnecessaryElseBranchAt(state: EditorState, pos: number): UnnecessaryElseBranch | null {
  return unnecessaryElseBranches(state).find((found) => pos >= found.from && pos <= found.to) ?? null;
}

function apply(view: EditorView, found: UnnecessaryElseBranch) {
  if (!found.change) return;
  view.dispatch({
    changes: found.change,
    selection: { anchor: found.caret ?? found.change.from },
    userEvent: "input",
    scrollIntoView: true,
  });
}

function fixOf(view: EditorView, found: UnnecessaryElseBranch, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Remove else"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const still = unnecessaryElseBranches(view.state).find(
        (candidate) => candidate.from === found.from && candidate.to === found.to,
      );
      if (!still?.change) return;
      apply(view, still);
    },
  };
}

/** The "Remove else" action at the caret on an `else` keyword. */
export function phpUnnecessaryElseBranchIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = unnecessaryElseBranchAt(state, state.selection.main.head);
  if (!found?.change) return [];
  return [
    {
      id: INTENTION_ID,
      label: tx("Remove else"),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup waited for the language server.
        if (view.state.readOnly || docOf(view)?.readOnly) return;
        const now = unnecessaryElseBranchAt(view.state, view.state.selection.main.head);
        if (!now?.change) return;
        apply(view, now);
      },
    },
  ];
}

/** The fix for each unnecessary `else` branch overlapping the diagnostic range `from..to`. */
export function phpUnnecessaryElseBranchFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  const all = unnecessaryElseBranches(state);
  const exact = all.filter((found) => found.from === from && found.to === to);
  const inside = all.filter((found) => found.from >= from && found.to <= to);
  const matches = exact.length
    ? exact
    : inside.length
      ? inside
      : all.filter((found) => found.from <= to && found.to >= from);
  return matches.filter((found) => found.change).map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: UnnecessaryElseBranch): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    // As for other INFORMATION inspections, the `none` profile level maps this "info" to a hint.
    severity: "info",
    message: found.message,
    source: "PHP",
    code: PHP_UNNECESSARY_ELSE_BRANCH_INSPECTION,
  };
}

class UnnecessaryElseBranchPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, PHP_UNNECESSARY_ELSE_BRANCH_PRODUCER);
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
    setFileDiagnostics(this.path, PHP_UNNECESSARY_ELSE_BRANCH_PRODUCER, items);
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
    const diagnostics = unnecessaryElseBranches(state, tree).map((found) => diagnosticOf(state.doc, found));
    const now = inspectionProfile();
    this.publish([...applyProfile(now, PHP_UNNECESSARY_ELSE_BRANCH_PRODUCER, diagnostics)]);
  }
}

/** Reports unnecessary `else` branches in PHP files. */
export function phpUnnecessaryElseBranchExtension(): Extension {
  return ViewPlugin.fromClass(UnnecessaryElseBranchPlugin);
}
