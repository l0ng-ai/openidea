/**
 * Introduce Variable (⌥⌘V) / Introduce Constant (⌥⌘C) without the language
 * server, from the tree-sitter structure service (IDEA's dumb mode). Called by
 * the LSP actions only when the server is not usable, or answered nothing over
 * code with syntax errors. Does only what is syntactically certain: refuses
 * with a hint otherwise, asks when there is a choice (which expression, which
 * occurrences), then lets the user pick the name. One undo step.
 */
import type { EditorView } from "@codemirror/view";
import type { ChangeSet, ChangeSpec, EditorState, Text } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import type { NodeAt, Range, SyntaxNode } from "@/bindings";
import { structure, type ExpressionAt } from "@/editor/structure";
import { whenSynced, type EditorDocContext } from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { offsetsToRange, rangeToOffsets } from "@/editor/lsp/positions";
import { showHint } from "@/editor/lsp/hint";
import { caretAnchor, openPopup } from "@/editor/lsp/popupStore";
import { clearTemporaryHighlight, highlightRanges } from "@/editor/lsp/tempHighlight";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { expressionWords, findTextOccurrences, normalizeExpression } from "./occurrences";
import { isIdentifier, isKeyword, suggestNames, uniqueNames } from "./names";
import { cIsC23, javaLanguageLevel } from "./projectLevel";
import {
  constantDeclaration,
  fieldDeclaration,
  isLiteral,
  isTsJs,
  javaConstructedType,
  javaTypeFromHover,
  literalType,
  namesParameters,
  replacesBareStatement,
  trailingName,
  typedByUse,
  variableDeclaration,
  type DeclContext,
  type DeclResult,
  type Declaration,
} from "./templates";
import { tx } from "@/platform/i18n";
import { showExpressionChooser } from "./expressionChooser";
import { implicitReturn } from "./swiftImplicitReturn";
import { pythonFieldPlan } from "./pythonField";
import { wholeTree } from "./wholeTree";

/** Why the language server could not do it (see `withFallback`). */
/** `otherKind`: the server offers another extraction there (gopls: only Extract constant), not this one. */
export type FallbackReason = "notReady" | "error" | "empty" | "otherKind";
export type IntroduceKind = "variable" | "constant" | "field";

const NOTES: Record<FallbackReason, string> = {
  notReady: "Based on syntax (language server not ready)",
  error: "Based on syntax (language server failed)",
  empty: "Based on syntax (the code has errors)",
  otherKind: "Based on syntax",
};

/** At most this many other occurrences are checked and offered. */
const MAX_OCCURRENCES = 30;

const FUNCTION_LIKE = /lambda|arrow_function|closure|function|func_literal|method|anonymous|class_body|object_creation/;
/** Ruby blocks are closures. */
const RUBY_BLOCK = /^(block|do_block)$/;

function functionLike(language: string, kind: string): boolean {
  return FUNCTION_LIKE.test(kind) || (language === "ruby" && RUBY_BLOCK.test(kind));
}
/** Fields of a sub-expression that is evaluated conditionally or repeatedly by its parent. */
const CONDITIONAL_FIELDS = new Set(["consequence", "alternative", "body", "update", "increment"]);
const LOOP = /while|for|loop|do_statement|repeat|until/;
const BLOCKISH =
  /^(block|chunk|statement_list|program|module|source_file|compound_statement|statement_block|body|do_block|statements|declaration_list|class_body|template_body)$/;

interface Prepared {
  view: EditorView;
  ctx: EditorDocContext;
  kind: IntroduceKind;
  reason: FallbackReason;
  /** Document the structure answers refer to. */
  doc: Text;
  at: ExpressionAt;
}

function nodeText(doc: Text, node: { range: Range }): string {
  const { from, to } = rangeToOffsets(doc, node.range);
  return doc.sliceString(from, to);
}

function sameRange(a: Range, b: Range): boolean {
  return (
    a.start.line === b.start.line && a.start.col === b.start.col && a.end.line === b.end.line && a.end.col === b.end.col
  );
}

/**
 * `[node, ...ancestors]` from `nodeAt`, and the index of the outermost node
 * spanning exactly `range` and of `kind` (wrappers such as Kotlin's
 * `value_argument` share the expression's range).
 */
function chainOf(n: NodeAt | null, range: Range, kind: string): { chain: SyntaxNode[]; self: number } | null {
  if (!n) return null;
  const chain = [n.node, ...n.ancestors];
  let self = -1;
  chain.forEach((c, i) => {
    if (sameRange(c.range, range) && c.kind === kind) self = i;
  });
  return self < 0 ? null : { chain, self };
}

/** Assignment target / increment operand: replacing it by a variable changes meaning. */
function isWritten(chain: SyntaxNode[], self: number): boolean {
  for (let i = self; i <= self + 1 && i + 1 < chain.length; i++) {
    const node = chain[i]!;
    const parent = chain[i + 1]!;
    if (node.field === "left" && /assign/.test(parent.kind)) return true;
    if (
      /update_expression|increment|decrement|postfix_unary|prefix_unary/.test(parent.kind) &&
      /\+\+|--/.test(parent.kind + node.kind)
    )
      return true;
    if (/update_expression|inc_statement|dec_statement/.test(parent.kind)) return true;
    if (node.kind !== "expression_list") break;
  }
  return false;
}

/** The expression is a statement of its own (`foo();`, a Python docstring). */
function isBareStatement(chain: SyntaxNode[], self: number, doc: Text): boolean {
  const parent = chain[self + 1];
  if (!parent) return false;
  if (BLOCKISH.test(parent.kind)) return true;
  if (parent.kind !== "expression_statement") return false;
  const node = chain[self]!;
  const { to } = rangeToOffsets(doc, node.range);
  const end = rangeToOffsets(doc, parent.range).to;
  return /^\s*;?\s*$/.test(doc.sliceString(to, end));
}

/** Lines above `pos`'s line that belong to the declaration there (comments, annotations). */
function declarationStart(doc: Text, pos: number): number {
  let line = doc.lineAt(pos);
  while (line.number > 1) {
    const prev = doc.line(line.number - 1);
    const t = prev.text.trim();
    if (!t || !/^(\/\/|\/\*|\*|#(?!include|define|if|!)|@)/.test(t)) break;
    line = prev;
  }
  return line.from;
}

function indentOf(doc: Text, pos: number): string {
  return /^[ \t]*/.exec(doc.lineAt(pos).text)![0];
}

/** `o.get` in `o.get()`: a function reference, not a value worth extracting. */
function isCallee(doc: Text, node: SyntaxNode, outer: SyntaxNode | undefined): boolean {
  if (!outer || !/call|invocation/.test(outer.kind) || outer.range.start.line !== node.range.start.line) return false;
  if (outer.range.start.col !== node.range.start.col) return false;
  const end = rangeToOffsets(doc, node.range).to;
  return /^\s*(\(|<|::<)/.test(doc.sliceString(end, end + 4));
}

/**
 * Entry point from the action: true when it handled the request (refactored,
 * asked, or explained why not); false to let the caller report the server's
 * own answer.
 */
export async function introduceFallback(
  view: EditorView,
  kind: IntroduceKind,
  reason: FallbackReason,
): Promise<boolean> {
  const before = view.state.doc;
  try {
    return await introduce(view, kind, reason);
  } catch (e) {
    if (!isCancelled(e)) console.debug("[refactor]", e);
    return view.state.doc !== before;
  }
}

async function introduce(view: EditorView, kind: IntroduceKind, reason: FallbackReason): Promise<boolean> {
  const ctx = docOf(view);
  if (!ctx) return false;
  const support = await structure.support(ctx.language).catch(() => null);
  if (!support?.tree) return false;
  if (ctx.readOnly || (kind === "field" && view.state.readOnly)) {
    showHint(view, "The file is read-only");
    return true;
  }
  await whenSynced(view);
  const doc = view.state.doc;
  const sel = view.state.selection.main;
  const at = await structure.expressionAt(ctx.doc, offsetsToRange(doc, sel.from, sel.to));
  // A server that is up and answered nothing is respected unless the code there is broken.
  // Introduce Field is client-side for Python even when a server answered nothing.
  if (reason === "empty" && kind !== "field" && !(await brokenAround(ctx, doc, sel.from, sel.to, at))) return false;
  if (view.state.doc !== doc) return true;

  const p: Prepared = { view, ctx, kind, reason, doc, at };
  let candidates: SyntaxNode[];
  if (sel.empty) {
    candidates = expressionCandidates(doc, at);
    if (!candidates.length) return refuse(p, "no expression at the caret");
  } else {
    if (!at.expression || !at.exact) return refuse(p, "selected block should represent an expression");
    candidates = [at.expression];
  }
  if (candidates.length === 1) {
    await perform(p, candidates[0]!);
    return true;
  }
  showExpressionChooser(view, doc, sel.head, candidates, (candidate) => perform(p, candidate));
  return true;
}

/** The expressions at an empty selection, innermost first, that are worth extracting (no callee names). */
export function expressionCandidates(doc: Text, at: ExpressionAt): SyntaxNode[] {
  return at.candidates.filter((c, i) => !c.error && !c.missing && !isCallee(doc, c, at.candidates[i + 1]));
}

async function brokenAround(
  ctx: EditorDocContext,
  doc: Text,
  from: number,
  to: number,
  at: ExpressionAt,
): Promise<boolean> {
  if (at.hasError) return true;
  const lineFrom = doc.lineAt(from).from;
  const lineTo = doc.lineAt(to).to;
  const { errors } = await structure.syntaxErrors(ctx.doc);
  return errors.some((e) => {
    const r = rangeToOffsets(doc, e.range);
    return r.from <= lineTo && r.to >= lineFrom;
  });
}

function refuse(p: Prepared, why: string): true {
  showHint(p.view, `Cannot perform refactoring: ${why}`);
  return true;
}

async function perform(p: Prepared, expr: SyntaxNode): Promise<void> {
  const { view, doc } = p;
  if (view.state.doc !== doc) {
    showHint(view, "The document changed; invoke the refactoring again");
    return;
  }
  if (expr.error || expr.missing || expr.hasError) {
    refuse(p, "the expression contains syntax errors");
    return;
  }
  const at = chainOf(await structure.nodeAt(p.ctx.doc, expr.range), expr.range, expr.kind);
  if (!at) {
    refuse(p, "the expression could not be located");
    return;
  }
  if (isWritten(at.chain, at.self)) {
    refuse(p, "the expression is assigned to");
    return;
  }
  if (p.kind === "variable") await introduceVariable(p, expr, at.chain, at.self);
  else if (p.kind === "constant") await introduceConstant(p, expr, at.chain, at.self);
  else await introduceField(p, expr, at.chain, at.self);
}

/** `text` with string literals and comments blanked out, so their contents aren't read as code. */
const codeOnly = (text: string) =>
  text.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, " ");

/** `right` is the operand of `a && right` (`||`, `??`, `?:`, `and`, `or`): evaluated only sometimes. */
function shortCircuits(doc: Text, parent: SyntaxNode, right: SyntaxNode): boolean {
  const op = doc.sliceString(rangeToOffsets(doc, parent.range).from, rangeToOffsets(doc, right.range).from);
  return /(&&|\|\||\?\?|\?:|\band|\bor)\s*$/.test(codeOnly(op));
}

const isAssignment = (text: string, i: number) =>
  text[i] === "=" && text[i + 1] !== "=" && !"=!<>".includes(text[i - 1] ?? "");

/**
 * Whether code of the statement before the expression at `from`–`to` may run before it and change
 * what it gives once declared above the statement — a call, `++` / `--`, or an assignment inside
 * parentheses (`sink(i++, i)`, `f(next(), it.value)`) — or, when the expression itself may change
 * something, read a value before it (`sink(counter, bump())`). Cautious: a refusal costs less than
 * reordering.
 */
function runsEarlier(doc: Text, stmtFrom: number, from: number, to: number): boolean {
  const text = codeOnly(doc.sliceString(stmtFrom, from));
  if (/\+\+|--|\)/.test(text)) return true;
  let depth = 0;
  let rhs = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (isAssignment(text, i)) {
      if (depth > 0) return true;
      rhs = i + 1;
    }
  }
  const expr = codeOnly(doc.sliceString(from, to));
  const changes = /\(|\+\+|--/.test(expr) || [...expr].some((_, i) => isAssignment(expr, i));
  // An operand evaluated before it: an earlier argument or the left side of an operator.
  return changes && /[,+\-*/%<>&|^!?:~[]/.test(text.slice(rhs));
}

/** Languages where `x = 1` is an expression; elsewhere `f(x = 1)` names an argument. */
const ASSIGNS_IN_EXPRESSION = /^(java|c|cpp|csharp|dart|groovy|php|(type|java)script(react)?)$/;
/** Languages with `++` / `--` as expressions (`--` is two minus signs, or a comment, elsewhere). */
const INCREMENTS = /^(java|c|cpp|csharp|dart|groovy|php|kotlin|(type|java)script(react)?)$/;
/** Languages where `a, b = f(a), g(b)` is one assignment. */
const SEVERAL_VALUES = /^(go|python|ruby|lua)$/;
/** `x`, `p.x`, `p->x`. */
const PATH = String.raw`([\w$]+(?:(?:\.|->)[\w$]+)*)`;
/** `[i]`, `[a[i]]`. */
const INDEXES = String.raw`(?:\[(?:[^[\]]|\[[^\]]*\])*\])*`;

/** A path can start at `at`: not inside a word or after a member access (`...` is a spread). */
const pathStart = (code: string, at: number) => !/([\w$]|(^|[^.])\.|->|::)$/.test(code.slice(Math.max(0, at - 2), at));

/** A function in `code`, whose body may run later or never (one in braces is skipped by `writesIn`). */
function hasClosure(language: string, code: string): boolean {
  if (language === "php") return /\b(fn|function)\b/.test(code);
  // `->` is a member access in C and C++.
  return (language === "c" || language === "cpp" ? /=>/ : /=>|->|\bfunction\b/).test(code);
}

/** `code`, read from the start of a value, goes past its end. */
function endsValue(code: string): boolean {
  let depth = 0;
  // Type arguments: the comma in `new HashMap<K, V>(m)` ends nothing.
  for (const c of code.replace(/<[\w$.,:|*&\s?<>[\]]*>\s*(?=[([{.]|::)/g, "")) {
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && --depth < 0) return true;
    else if (depth === 0 && (c === "," || c === ";")) return true;
  }
  return false;
}

/**
 * Variables and members that `code` certainly writes, and whether the write is over where `code`
 * ends (the value of `x = <expression>` is computed before x is written). Nothing in braces
 * counts: a function body runs later, and `new P { X = 1 }` (C#) sets a member of a new value.
 */
function writesIn(language: string, code: string): { path: string; done: boolean }[] {
  if (hasClosure(language, code)) return [];
  const out: { path: string; done: boolean }[] = [];
  const collect = (source: string, assigns: boolean) => {
    for (const m of code.matchAll(new RegExp(source, "g"))) {
      const at = m.index + m[0].indexOf(m[1]!);
      const head = code.slice(0, at);
      if (!pathStart(code, at) || head.split("{").length > head.split("}").length) continue;
      out.push({ path: m[1]!, done: !assigns || endsValue(code.slice(m.index + m[0].length)) });
    }
  };
  if (INCREMENTS.test(language)) {
    collect(String.raw`${PATH}${INDEXES}\s*(?:\+\+|--)`, false);
    collect(String.raw`(?:\+\+|--)\s*${PATH}`, false);
  }
  if (ASSIGNS_IN_EXPRESSION.test(language)) {
    // `<a title={x}>` is an attribute; a formatted assignment has the space.
    const space = /script/.test(language) ? String.raw`\s+` : String.raw`\s*`;
    const operator = String.raw`(?:[-+*/%&|^.]|\*\*|<<|>>>?|&&|\|\||\?\?)?=(?![=>~])`;
    collect(`${PATH}${INDEXES}${space}${operator}`, true);
  } else if (language === "python") {
    collect(String.raw`${PATH}\s*:=`, true);
  }
  return out;
}

function mentions(code: string, path: string): boolean {
  for (let at = code.indexOf(path); at >= 0; at = code.indexOf(path, at + 1)) {
    if (pathStart(code, at) && !/^[\w$]/.test(code.slice(at + path.length))) return true;
  }
  return false;
}

/**
 * Why the expression can't move above its statement because of the names in it, or null: the
 * statement writes one of them first (`sink(i++, a[i])`) or declares it (`if v := f(); v > 0`),
 * or the expression writes one that is read before it (`sink(i, i++)`). Only what is certain:
 * unlike for `runsEarlier`, a call before the expression is no reason.
 */
async function nameBlocker(
  p: Prepared,
  resolve: (offset: number) => Promise<string>,
  stmtFrom: number,
  from: number,
  to: number,
): Promise<string | null> {
  const { doc } = p;
  const { language } = p.ctx;
  // A quote left after `codeOnly` opens the string the expression is in (`"n = ${n * 2}"`).
  const code = (a: number, b: number) =>
    codeOnly(doc.sliceString(a, b).replace(/`(?:\\.|[^`\\])*`/g, " ")).replace(/["'`][\s\S]*$/, " ");
  const before = code(stmtFrom, from);
  const expr = code(from, to);
  if (
    writesIn(language, before).some((w) => w.done && mentions(expr, w.path)) ||
    writesIn(language, expr).some((w) => mentions(before, w.path))
  ) {
    return "its statement changes a variable the expression uses";
  }
  if (hasClosure(language, expr)) return null;
  const earlier = new Set(expressionWords(before).map((w) => w.word));
  const shared = expressionWords(doc.sliceString(from, to)).filter((w) => earlier.has(w.word));
  const definitions = await Promise.all(shared.map((w) => resolve(from + w.offset)));
  for (const d of definitions) {
    const at = /^local:(\d+):(\d+)$/.exec(d);
    if (!at) continue;
    const declared = doc.line(Number(at[1]) + 1).from + Number(at[2]);
    if (declared < stmtFrom || declared >= from) continue;
    // In its own initializer (`path, err := abs(clean(path))`) the name is still the outer one.
    const between = code(declared, from);
    const assigned = [...between].findIndex((_, i) => isAssignment(between, i));
    const value = between.slice(assigned + 1);
    if (assigned >= 0 && endsValue(SEVERAL_VALUES.test(language) ? value.replaceAll(",", " ") : value)) {
      return "the expression uses a variable its own statement declares";
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Variable

const IN_LAMBDA = "the expression is in a lambda with an expression body; convert it to a block body first";

/** Whether `expr` is in a lambda without a block; in Scala's `xs.map { x => f(x) }` that lambda is the statement. */
function inLambdaExpression(at: ExpressionAt, expr: SyntaxNode): boolean {
  if (at.functionBoundary) return true;
  return at.statement?.kind === "lambda_expression" && !sameRange(at.statement.range, expr.range);
}

/** The lambda after the parentheses of a Kotlin or Swift call: `list.map { … }`. */
function isTrailingLambda(chain: SyntaxNode[], self: number): boolean {
  return (
    chain[self]!.kind === "lambda_literal" &&
    /^(annotated_lambda|(call|constructor)_suffix)$/.test(chain[self + 1]?.kind ?? "")
  );
}

/** Why declaring the expression before `statement` would change how often / whether it runs, or null. */
function hoistBlocker(doc: Text, chain: SyntaxNode[], self: number, statement: SyntaxNode): string | null {
  for (let i = self; i < chain.length; i++) {
    const node = chain[i]!;
    const parent = chain[i + 1];
    if (!parent || sameRange(node.range, statement.range)) break;
    if (
      CONDITIONAL_FIELDS.has(node.field ?? "") ||
      (node.field === "condition" && LOOP.test(parent.kind)) ||
      (node.field === "right" && shortCircuits(doc, parent, node))
    ) {
      return "the expression is evaluated conditionally or repeatedly by its statement";
    }
    if (i > self && /comprehension|generator_expression/.test(node.kind))
      return "the expression is inside a comprehension";
  }
  return null;
}

/**
 * Why the expression at `from`–`to` can't be declared before its statement, from the syntax
 * (postfix `.var` asks before running Introduce Variable, whose server may not check this).
 */
export async function hoistRefusal(view: EditorView, from: number, to: number): Promise<string | null> {
  const ctx = docOf(view);
  const support = ctx && (await structure.support(ctx.language).catch(() => null));
  if (!ctx || !support?.tree) return null;
  await whenSynced(view);
  const doc = view.state.doc;
  const at = await structure.expressionAt(ctx.doc, offsetsToRange(doc, from, to));
  if (!at.expression) return null;
  // A field initializer has no statement: the server would get an expression it can't hoist.
  if (!at.statement || !at.block) return "no statement to put the declaration before";
  // `assert` evaluates its expressions only when assertions are enabled.
  if (/assert/.test(at.statement.kind))
    return "the expression is evaluated conditionally or repeatedly by its statement";
  if (inLambdaExpression(at, at.expression)) return IN_LAMBDA;
  const c = chainOf(await structure.nodeAt(ctx.doc, at.expression.range), at.expression.range, at.expression.kind);
  const blocked = c && hoistBlocker(doc, c.chain, c.self, at.statement);
  if (blocked) return blocked;
  const expr = rangeToOffsets(doc, at.expression.range);
  return runsEarlier(doc, rangeToOffsets(doc, at.statement.range).from, expr.from, expr.to)
    ? "code before the expression in its statement may run first or change its value"
    : null;
}

/** Kotlin functions whose lambda has no `it`: the `it` in `{ run { it } }` belongs to the lambda around. */
const NO_IT =
  /\b(?:run|apply|with|build[A-Z]\w*|runCatching|synchronized|launch|async|runBlocking|withContext|lazy|remember)\s*(?:\([^{}]*\)\s*)?$/;

/** Whether a Kotlin or Swift lambda reads its `it` / `$0`, not the one of a lambda inside it. */
async function readsImplicitParameter(p: Prepared, lambda: SyntaxNode): Promise<boolean> {
  const { doc, ctx } = p;
  const { from, to } = rangeToOffsets(doc, lambda.range);
  const text = doc.sliceString(from, to);
  if (namesParameters(ctx.language, codeOnly(text))) return false;
  const name = ctx.language === "swift" ? /(^|[^\w.]|\.\.)(\$\d+)/g : /(^|[^\w.]|\.\.)(it)\b/g;
  const textBefore = (node: SyntaxNode) => doc.sliceString(from, rangeToOffsets(doc, node.range).from);
  const owned = await Promise.all(
    [...text.matchAll(name)].map(async (m) => {
      const at = from + m.index + m[1]!.length;
      const found = await structure.nodeAt(ctx.doc, offsetsToRange(doc, at, at + m[2]!.length));
      if (!found) return false;
      // The tree has no node for the name in Kotlin's `"$it"`.
      if (/comment|string|str_text|raw_str/.test(found.node.kind) && m[1] !== "$") return false;
      const owner = found.ancestors.find(
        (n) =>
          n.kind === "lambda_literal" &&
          !namesParameters(ctx.language, codeOnly(nodeText(doc, n))) &&
          (sameRange(n.range, lambda.range) || ctx.language !== "kotlin" || !NO_IT.test(textBefore(n))),
      );
      return !!owner && sameRange(owner.range, lambda.range);
    }),
  );
  return owned.includes(true);
}

/** `typedByUse` of the expression inside any parentheses. */
async function hasNoOwnType(p: Prepared, expr: SyntaxNode): Promise<boolean> {
  const { doc, ctx } = p;
  let node = expr;
  while (node.kind === "parenthesized_expression") {
    const { from, to } = rangeToOffsets(doc, node.range);
    const inner = doc.sliceString(from + 1, to - 1);
    const start = from + 1 + inner.length - inner.trimStart().length;
    // oxlint-disable-next-line no-await-in-loop -- each level is found from the one around it
    const found = await structure.nodeAt(ctx.doc, offsetsToRange(doc, start, start + inner.trim().length));
    // A comment next to the expression makes this the same node again.
    if (!found || sameRange(found.node.range, node.range)) return false;
    node = found.node;
  }
  if (typedByUse(ctx.language, node.kind, codeOnly(nodeText(doc, node)))) return true;
  return node.kind === "lambda_literal" && readsImplicitParameter(p, node);
}

/** What Swift needs before `statement` once a declaration precedes it. */
function swiftReturn(p: Prepared, chain: SyntaxNode[], statement: SyntaxNode) {
  const { doc, ctx } = p;
  return implicitReturn(chain, statement, {
    text(node, until) {
      const { from, to } = rangeToOffsets(doc, node.range);
      return codeOnly(doc.sliceString(from, until ? rangeToOffsets(doc, until.range).from : to));
    },
    async returns(node) {
      const { from, to } = rangeToOffsets(doc, node.range);
      const found = await Promise.all(
        [...doc.sliceString(from, to).matchAll(/\breturn\b/g)].map((m) =>
          structure.nodeAt(ctx.doc, offsetsToRange(doc, from + m.index, from + m.index + m[0].length)),
        ),
      );
      return found.some((at) => {
        if (at?.node.kind !== "control_transfer_statement") return false;
        const inner = at.ancestors.slice(
          0,
          at.ancestors.findIndex((n) => sameRange(n.range, node.range)),
        );
        return !inner.some((n) => /^(lambda_literal|function_body|computed_property)$/.test(n.kind));
      });
    },
  });
}

async function introduceVariable(p: Prepared, expr: SyntaxNode, chain: SyntaxNode[], self: number) {
  const { doc, ctx, at } = p;
  const statement = at.statement;
  if (!statement || !at.block) return void refuse(p, "no statement to put the declaration before");
  if (inLambdaExpression(at, expr)) return void refuse(p, IN_LAMBDA);
  const blocked = hoistBlocker(doc, chain, self, statement);
  if (blocked) return void refuse(p, blocked);
  if (await hasNoOwnType(p, expr)) {
    return void refuse(p, "the expression has no type of its own, only the one its place expects");
  }

  if (isTrailingLambda(chain, self)) {
    return void refuse(p, "a name can't replace a lambda outside the parentheses of its call");
  }

  const exprText = nodeText(doc, expr);
  const { from: exprFrom, to: exprTo } = rangeToOffsets(doc, expr.range);
  const { from: stmtFrom, to: stmtTo } = rangeToOffsets(doc, statement.range);
  const resolution = resolutionOf(p);
  const reordered = await nameBlocker(p, resolution, stmtFrom, exprFrom, exprTo);
  if (reordered) return void refuse(p, reordered);

  // `foo();` / `foo()` alone (a missing `;` may make the parser swallow the next line into the statement).
  const rest = doc.sliceString(exprTo, stmtTo);
  const bare =
    replacesBareStatement(ctx.language, statement.kind) &&
    stmtFrom === exprFrom &&
    (/^\s*;?\s*$/.test(rest) || (statement.hasError && /^[ \t]*;?[ \t]*(\n|$)/.test(rest)));
  const bareTo = /^\s*;?\s*$/.test(rest) ? stmtTo : exprTo + /^[ \t]*;?/.exec(rest)![0].length;

  const returns = ctx.language === "swift" ? await swiftReturn(p, chain.slice(self), statement) : null;
  if (returns === "refuse") {
    return void refuse(p, "a branch of an `if` or `switch` used as a value can't contain a declaration");
  }

  const declCx = await variableContext(p, expr, exprText, statement);
  const probe = variableDeclaration(ctx.language, "x", exprText, declCx);
  if (!probe.ok) return void refuse(p, probe.reason);

  const blockRange = rangeToOffsets(doc, at.block.range);
  const block = at.block;
  const others = await verifiedOccurrences(p, expr, exprText, stmtFrom, blockRange.to, async (o, s) => {
    // In the same block, not inside a nested function / lambda.
    const above = s.chain.slice(s.self + 1);
    const blockAt = above.findIndex((n) => sameRange(n.range, block.range));
    if (blockAt < 0 || above.slice(0, blockAt).some((n) => functionLike(ctx.language, n.kind))) return false;
    if (isWritten(s.chain, s.self) || isBareStatement(s.chain, s.self, doc)) return false;
    if (isTrailingLambda(s.chain, s.self)) return false;
    return sameResolution(p, resolution, { from: exprFrom, to: exprTo }, o);
  });

  const names = await nameSuggestions(p, expr, exprText);
  const firstOnLine = !doc.sliceString(doc.lineAt(stmtFrom).from, stmtFrom).trim();
  const plan = (all: boolean) => (name: string, state: EditorState) => {
    const result = variableDeclaration(ctx.language, name, exprText, declCx);
    if (!result.ok) return null;
    const decl = result.decl;
    const specs: ChangeSpec[] = [];
    const refs: number[] = [];
    if (bare) specs.push({ from: stmtFrom, to: bareTo, insert: decl.text });
    else {
      const sep = firstOnLine ? `\n${indentOf(doc, stmtFrom)}` : decl.terminated ? " " : "; ";
      specs.push({ from: stmtFrom, insert: decl.text + sep + (returns ? "return " : "") });
      specs.push({ from: exprFrom, to: exprTo, insert: decl.reference });
      refs.push(exprFrom);
    }
    if (all) {
      for (const o of others) {
        specs.push({ from: o.from, to: o.to, insert: decl.reference });
        refs.push(o.from);
      }
    }
    return { changes: state.changes(specs), decl, declAt: stmtFrom, refs };
  };
  await chooseOccurrences(p, { from: exprFrom, to: exprTo }, others, (all) => applyAndName(p, plan(all), names));
}

async function introduceField(p: Prepared, expr: SyntaxNode, chain: SyntaxNode[], self: number) {
  const { view, doc, at } = p;
  if (at.functionBoundary) return void refuse(p, IN_LAMBDA);
  const exprRange = rangeToOffsets(doc, expr.range);
  const tree = await wholeTree(view);
  if (!tree || view.state.doc !== doc) {
    showHint(view, "The document changed; invoke the refactoring again");
    return;
  }
  const outcome = pythonFieldPlan(view.state, tree, exprRange.from, exprRange.to);
  if (!outcome.ok) return void refuse(p, outcome.reason);
  const plan = outcome.plan;
  if (plan.exprFrom !== exprRange.from || plan.exprTo !== exprRange.to) {
    return void refuse(p, "the expression could not be located");
  }
  if (plan.mode === "init") {
    if (!at.statement || !at.block) return void refuse(p, "no statement to put the declaration before");
    const blocked = hoistBlocker(doc, chain, self, at.statement);
    if (blocked) return void refuse(p, blocked);
    if (runsEarlier(doc, plan.statementFrom, plan.exprFrom, plan.exprTo)) {
      return void refuse(p, "code before the expression in its statement may run first or change its value");
    }
  }
  const text = plan.exprText;
  const resolution = resolutionOf(p);
  const selfRange = { from: plan.exprFrom, to: plan.exprTo };
  const others = await verifiedOccurrences(p, expr, text, plan.scopeFrom, plan.scopeTo, async (o) => {
    if (!plan.occurrenceAt(o.from, o.to)) return false;
    return sameResolution(p, resolution, selfRange, o);
  });
  const names = await nameSuggestions(p, expr, text, (name) => plan.taken.has(name));
  const planField = (all: boolean) => (name: string, state: EditorState) => {
    const decl = fieldDeclaration(plan.receiver, name, plan.valueText);
    const specs: ChangeSpec[] = [
      { from: plan.insertAt, insert: plan.prefix + decl.text + plan.suffix },
      { from: plan.exprFrom, to: plan.exprTo, insert: decl.reference },
    ];
    const refs = [plan.exprFrom];
    if (all) {
      for (const o of others) {
        specs.push({ from: o.from, to: o.to, insert: decl.reference });
        refs.push(o.from);
      }
    }
    return { changes: state.changes(specs), decl, declAt: plan.insertAt, declIndent: plan.prefix.length, refs };
  };
  await chooseOccurrences(p, selfRange, others, (all) => applyAndName(p, planField(all), names));
}

async function variableContext(
  p: Prepared,
  expr: SyntaxNode,
  text: string,
  statement: SyntaxNode,
): Promise<DeclContext> {
  const { ctx, doc } = p;
  const root = useProject.getState().project?.root ?? null;
  if (ctx.language === "java") {
    const level = await javaLanguageLevel(ctx.path, root).catch(() => null);
    if (level !== null && level >= 10) return { javaVar: true };
    const type =
      literalType("java", expr.kind, text) ?? javaConstructedType(text) ?? (await javaHoverType(p, expr, text));
    return { type };
  }
  if (ctx.language === "c") {
    if (await cIsC23(ctx.path, root).catch(() => false)) return { cAuto: true };
    return { type: literalType("c", expr.kind, text) };
  }
  if (isTsJs(ctx.language)) return { semicolons: usesSemicolons(doc, statement) };
  return {};
}

function usesSemicolons(doc: Text, statement: SyntaxNode): boolean {
  if (nodeText(doc, statement).trimEnd().endsWith(";")) return true;
  return /;[ \t]*$/m.test(doc.toString());
}

/** Return / declared type of a Java call or name from the server's hover, if it answers. */
async function javaHoverType(p: Prepared, expr: SyntaxNode, text: string): Promise<string | null> {
  const last = trailingName(text);
  if (!last || !/method_invocation|identifier|field_access/.test(expr.kind)) return null;
  const { from } = rangeToOffsets(p.doc, expr.range);
  const pos = p.doc.lineAt(from + last.index);
  const at = { line: pos.number - 1, col: from + last.index - pos.from };
  try {
    const hover = await Promise.race([
      call(commands.lspHover(nextRequestId(), p.ctx.doc, at)),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
    return hover ? javaTypeFromHover(hover.contents.value, last.name) : null;
  } catch {
    return null;
  }
}

/** Memoised `locals` lookups: local definition / not-local reason of the identifier at an offset. */
function resolutionOf(p: Prepared): (offset: number) => Promise<string> {
  const memo = new Map<number, Promise<string>>();
  const supported = structure.support(p.ctx.language).then(
    (s) => s.locals,
    () => false,
  );
  return (offset) => {
    let r = memo.get(offset);
    if (!r) {
      r = (async () => {
        if (!(await supported)) return "unknown";
        const line = p.doc.lineAt(offset);
        const l = await structure.locals(p.ctx.doc, { line: line.number - 1, col: offset - line.from });
        if (l.status === "local") return `local:${l.symbol.definition.start.line}:${l.symbol.definition.start.col}`;
        return l.status === "notLocal" ? `not:${l.reason}` : "none";
      })();
      memo.set(offset, r);
    }
    return r;
  };
}

/** Every name in the two (equal up to whitespace) expressions resolves alike: no shadowing in between. */
async function sameResolution(
  p: Prepared,
  resolve: (offset: number) => Promise<string>,
  a: Occurrence,
  b: Occurrence,
): Promise<boolean> {
  const wa = expressionWords(p.doc.sliceString(a.from, a.to));
  const wb = expressionWords(p.doc.sliceString(b.from, b.to));
  if (wa.length !== wb.length) return false;
  for (let i = 0; i < Math.min(wa.length, 8); i++) {
    if (wa[i]!.word !== wb[i]!.word) return false;
    // oxlint-disable-next-line no-await-in-loop -- word checks short-circuit; the two resolves per word are parallel
    const [ra, rb] = await Promise.all([resolve(a.from + wa[i]!.offset), resolve(b.from + wb[i]!.offset)]);
    if (ra !== rb) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Constant

async function introduceConstant(p: Prepared, expr: SyntaxNode, chain: SyntaxNode[], self: number) {
  const { doc, ctx } = p;
  const text = nodeText(doc, expr);
  if (!isLiteral(ctx.language, expr.kind, text)) {
    return void refuse(p, "only literal values can be extracted as constants without the language server");
  }
  if (isBareStatement(chain, self, doc)) return void refuse(p, "the literal is a statement on its own");
  if (!constantPosition(ctx.language, chain, self))
    return void refuse(p, "the literal is not in an expression position");

  const declCx: DeclContext = { type: ctx.language === "java" ? literalType("java", expr.kind, text) : null };
  if (isTsJs(ctx.language)) declCx.semicolons = /;[ \t]*$/m.test(doc.toString());
  const probe = constantDeclaration(ctx.language, "X", text, declCx);
  if (!probe.ok) return void refuse(p, probe.reason);

  const place = await constantPlacement(p, expr, chain);
  if (typeof place === "string") return void refuse(p, place);

  const { from: exprFrom, to: exprTo } = rangeToOffsets(doc, expr.range);
  const others = await verifiedOccurrences(
    p,
    expr,
    text,
    place.insertAt,
    place.scopeTo,
    async (_o, s) => constantPosition(ctx.language, s.chain, s.self) && !isBareStatement(s.chain, s.self, doc),
  );

  const names = await nameSuggestions(p, expr, text);
  const plan = (all: boolean) => (name: string, state: EditorState) => {
    const result: DeclResult = constantDeclaration(ctx.language, name, text, declCx);
    if (!result.ok) return null;
    const decl = result.decl;
    const specs: ChangeSpec[] = [
      { from: place.insertAt, insert: place.indent + decl.text + "\n" + place.after },
      { from: exprFrom, to: exprTo, insert: decl.reference },
    ];
    const refs = [exprFrom];
    if (all) {
      for (const o of others) {
        specs.push({ from: o.from, to: o.to, insert: decl.reference });
        refs.push(o.from);
      }
    }
    return { changes: state.changes(specs), decl, declAt: place.insertAt, declIndent: place.indent.length, refs };
  };
  await chooseOccurrences(p, { from: exprFrom, to: exprTo }, others, (all) => applyAndName(p, plan(all), names));
}

/** Not an object key, type, import source…: a place where a named constant can stand. */
function constantPosition(language: string, chain: SyntaxNode[], self: number): boolean {
  if (
    chain.slice(self + 1).some((n) => /import|literal_type|type_annotation|predefined_type|case_pattern/.test(n.kind))
  )
    return false;
  return !(isTsJs(language) && chain[self]!.field === "key");
}

interface Placement {
  insertAt: number;
  indent: string;
  /** Text after the declaration's line (blank line separator). */
  after: string;
  /** End of the region where the constant is visible (occurrence search). */
  scopeTo: number;
}

async function constantPlacement(p: Prepared, expr: SyntaxNode, chain: SyntaxNode[]): Promise<Placement | string> {
  const { doc, ctx } = p;
  if (ctx.language === "java") {
    const exprFrom = rangeToOffsets(doc, expr.range).from;
    const line = doc.lineAt(exprFrom);
    const ranges = await structure.structuralRanges(ctx.doc, { line: line.number - 1, col: exprFrom - line.from });
    const member = ranges.declaration;
    if (!member) return "no class member contains the expression";
    const i = chain.findIndex((n) => sameRange(n.range, member.range));
    const body = chain[i + 1];
    const owner = chain[i + 2];
    if (i < 0 || !body || body.kind !== "class_body" || !owner || !/^(class|record)_declaration$/.test(owner.kind)) {
      return "constants can only be added to a class or record without the language server";
    }
    const memberFrom = rangeToOffsets(doc, member.range).from;
    return {
      insertAt: declarationStart(doc, memberFrom),
      indent: indentOf(doc, memberFrom),
      after: "\n",
      scopeTo: rangeToOffsets(doc, body.range).to,
    };
  }
  // Module level: before the top-level statement containing the expression.
  const top = chain[chain.length - 2];
  if (!top) return "the expression is not inside a top-level declaration";
  if (
    /import|package|future/.test(top.kind) ||
    (top.kind === "export_statement" && /\bfrom\s*["']/.test(nodeText(doc, top)))
  ) {
    return "the literal is part of an import";
  }
  const topFrom = rangeToOffsets(doc, top.range).from;
  return { insertAt: declarationStart(doc, topFrom), indent: "", after: "\n", scopeTo: doc.length };
}

// ---------------------------------------------------------------------------
// Shared steps

interface Occurrence {
  from: number;
  to: number;
}

/** Other occurrences of `exprText` in `[from, to)` that the tree confirms (`accept`). */
async function verifiedOccurrences(
  p: Prepared,
  expr: SyntaxNode,
  exprText: string,
  from: number,
  to: number,
  accept: (o: Occurrence, s: { chain: SyntaxNode[]; self: number }) => Promise<boolean>,
): Promise<Occurrence[]> {
  const { doc } = p;
  const { from: exprFrom, to: exprTo } = rangeToOffsets(doc, expr.range);
  const literal = isLiteral(p.ctx.language, expr.kind, exprText);
  const found = findTextOccurrences(doc.toString(), from, to, exprText, MAX_OCCURRENCES + 1).filter(
    (o) => o.to <= exprFrom || o.from >= exprTo,
  );
  const candidates = found.slice(0, MAX_OCCURRENCES);
  const nodes = await Promise.all(
    candidates.map((o) => structure.nodeAt(p.ctx.doc, offsetsToRange(doc, o.from, o.to))),
  );
  const accepted: Array<[Occurrence, { chain: SyntaxNode[]; self: number }]> = [];
  candidates.forEach((o, i) => {
    const s = chainOf(nodes[i]!, offsetsToRange(doc, o.from, o.to), expr.kind);
    if (!s || s.chain[s.self]!.hasError) return;
    if (literal && doc.sliceString(o.from, o.to) !== exprText) return;
    if (normalizeExpression(doc.sliceString(o.from, o.to)) !== normalizeExpression(exprText)) return;
    accepted.push([o, s]);
  });
  const answers = await Promise.all(accepted.map(([o, s]) => accept(o, s)));
  const out: Occurrence[] = [];
  accepted.forEach(([o], i) => {
    if (answers[i]) out.push(o);
  });
  return out;
}

/** IDEA's "Multiple occurrences found" choice; runs `apply` directly when there are none. */
async function chooseOccurrences(p: Prepared, self: Occurrence, others: Occurrence[], apply: (all: boolean) => void) {
  if (!others.length) {
    apply(false);
    return;
  }
  const { view } = p;
  const head = view.state.selection.main.head;
  openPopup({
    kind: "list",
    anchor: caretAnchor(view, head),
    title: "Multiple occurrences found",
    items: [
      {
        id: "one",
        label: "Replace this occurrence only",
        onActive: () => highlightRanges(view, [self]),
        run: () => apply(false),
      },
      {
        id: "all",
        label: tx`Replace all ${others.length + 1} occurrences`,
        onActive: () => highlightRanges(view, [self, ...others]),
        run: () => apply(true),
      },
    ],
    onClose: () => clearTemporaryHighlight(view),
  });
}

async function nameSuggestions(
  p: Prepared,
  expr: SyntaxNode,
  text: string,
  extraTaken?: (name: string) => boolean,
): Promise<string[]> {
  const raw = suggestNames({
    kind: expr.kind,
    text,
    language: p.kind === "field" ? "python" : p.ctx.language,
    constant: p.kind === "constant",
  });
  return uniqueNames(raw, async (name) => extraTaken?.(name) || nameTaken(p, name));
}

async function nameTaken(p: Prepared, name: string): Promise<boolean> {
  const found = await structure.identifiers(p.ctx.doc, name);
  return found.some((o) => !o.qualified);
}

type Plan = (
  name: string,
  state: EditorState,
) => { changes: ChangeSet; decl: Declaration; declAt: number; declIndent?: number; refs: number[] } | null;

/** Name ranges (declaration + references) of the variable in the document after `plan`. */
function nameRanges(planned: NonNullable<ReturnType<Plan>>, name: string): { from: number; to: number }[] {
  const { changes, decl, declAt, refs } = planned;
  const declStart = changes.mapPos(declAt, -1) + (planned.declIndent ?? 0) + decl.nameOffset;
  return [
    { from: declStart, to: declStart + name.length },
    ...refs.map((r) => {
      const at = changes.mapPos(r, -1) + decl.referenceNameOffset;
      return { from: at, to: at + name.length };
    }),
  ];
}

/** Caret after the refactoring: after the replaced occurrence, else after the declared name. */
function caretOf(planned: NonNullable<ReturnType<Plan>>, name: string): number {
  const ranges = nameRanges(planned, name);
  return (ranges[1] ?? ranges[0]!).to;
}

function applyAndName(p: Prepared, plan: Plan, names: string[]) {
  const { view } = p;
  if (view.state.doc !== p.doc) {
    showHint(view, "The document changed; invoke the refactoring again");
    return;
  }
  const original = view.state.doc;
  const name = names[0]!;
  const planned = plan(name, view.state);
  if (!planned) return;
  view.dispatch({
    changes: planned.changes,
    selection: { anchor: caretOf(planned, name) },
    scrollIntoView: true,
    userEvent: "refactor.introduce",
  });
  const applied = view.state.doc;
  const ranges = nameRanges(planned, name);
  view.focus();
  openPopup({
    kind: "rename",
    anchor: caretAnchor(view, ranges[0]!.from),
    title:
      p.kind === "variable"
        ? "Name for the new variable"
        : p.kind === "constant"
          ? "Name for the new constant"
          : "Name for the new field",
    initial: name,
    suggestions: names,
    note: p.kind === "field" && p.reason === "empty" ? NOTES.otherKind : NOTES[p.reason],
    hint: tx`↵ Apply · Esc Keep '${name}'`,
    onSubmit: (chosen) => void rename(p, chosen, name, { original, applied, plan, ranges }),
  });
}

async function rename(
  p: Prepared,
  chosen: string,
  current: string,
  st: { original: Text; applied: Text; plan: Plan; ranges: { from: number; to: number }[] },
) {
  const { view } = p;
  const name = chosen.replace(/^\$/, "");
  if (!name || name === current) return;
  if (!isIdentifier(name) || isKeyword(name, p.kind === "field" ? "python" : p.ctx.language)) {
    showHint(view, `'${chosen}' is not a valid name; kept '${current}'`, { tone: "warning" });
    return;
  }
  if (view.state.doc !== st.applied) {
    showHint(view, "The document changed; the name was not applied");
    return;
  }
  // Redo the whole refactoring with the chosen name, so it stays one undo step.
  const planned = undo(view) && view.state.doc.eq(st.original) ? st.plan(name, view.state) : null;
  if (planned) {
    view.dispatch({
      changes: planned.changes,
      selection: { anchor: caretOf(planned, name) },
      scrollIntoView: true,
      userEvent: "refactor.introduce",
    });
  } else {
    if (view.state.doc !== st.applied) redo(view);
    if (view.state.doc !== st.applied) return;
    view.dispatch({
      changes: st.ranges.map((r) => ({ from: r.from, to: r.to, insert: name })),
      userEvent: "refactor.rename",
    });
  }
  await whenSynced(view);
  const found = await structure.identifiers(p.ctx.doc, name).catch(() => []);
  const uses = p.kind === "field" ? found.length : found.filter((o) => !o.qualified).length;
  if (uses > st.ranges.length) showHint(view, `'${name}' is also used elsewhere in this file`, { tone: "warning" });
}
