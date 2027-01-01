/**
 * PhpStorm's intentions for `if` statements and comparisons:
 *
 * - Merge 'else-if': `else { if ($b) … }` → `elseif ($b) …`; Split 'else-if' does the reverse for an
 *   `elseif` or `else if`, moving the branches after it into the new `if`.
 * - Split into 2 'if' statements: `if ($a && $b) …` → `if ($a) { if ($b) … }` at the caret's `&&`;
 *   Join two 'if' statements does the reverse. Only for an `if` without `elseif` or `else`.
 * - Flip comparison: `null === $x` → `$x === null`, `$a < $b` → `$b > $a`.
 *
 * Alternative syntax (`if (…):`), comments in the moved code, multi-line strings and incomplete code are
 * left alone. The intentions read only the syntax tree.
 */
import { getIndentUnit, indentString, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { closedCode, codeEnd, continuesAfterTag, holdsCloseTag, isStatement } from "./closeTag";
import { elseFollows, endsInOpenIf } from "./danglingElse";

interface Rewrite {
  from: number;
  to: number;
  insert: string;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

/** Errors, or what reindenting would change: strings over several lines and `?>⏎<?php else`. */
function unsafe(node: SyntaxNode, state: EditorState): boolean {
  let found = false;
  node.cursor().iterate(({ name, type, from, to, node: inner }) => {
    if (found) return false;
    if (type.isError) found = true;
    else if (name === "TextInterpolation") found = continuesAfterTag(inner);
    else if (name === "String" || name === "HeredocString") {
      if (state.sliceDoc(from, to).includes("\n")) found = true;
      return false;
    }
  });
  return found;
}

function hasComment(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name }) => {
    if (name === "LineComment" || name === "BlockComment") found = true;
  });
  return found;
}

const lineIndent = (state: EditorState, pos: number) => /^[ \t]*/.exec(state.doc.lineAt(pos).text)![0];

/** `text` with each line after the first moved from `from` to `to` indentation. */
function reindent(text: string, from: string, to: string): string {
  return text
    .split("\n")
    .map((line, i) => {
      if (i === 0 || !line.trim()) return i === 0 ? line : "";
      return line.startsWith(from) ? to + line.slice(from.length) : line;
    })
    .join("\n");
}

const isAlternative = (statement: SyntaxNode) => !!statement.getChild("ColonBlock") || !!statement.getChild("endif");

/** The `IfStatement`s around `pos`, innermost first. */
function ifStatementsAt(state: EditorState, pos: number): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent)
    if (node.name === "IfStatement") out.push(node);
  return out;
}

const within = (pos: number, node: SyntaxNode) => pos >= node.from && pos <= node.to;

/** `else { if ($b) … }` with the caret on `else` → `elseif ($b) …`. */
function mergeElseIf(state: EditorState, pos: number): Rewrite | null {
  for (const statement of ifStatementsAt(state, pos)) {
    const elseKeyword = statement.getChild("else");
    const block = elseKeyword?.nextSibling;
    if (!elseKeyword || !within(pos, elseKeyword) || block?.name !== "Block") continue;
    const inside = childrenOf(block).filter((c) => c.name !== "{" && c.name !== "}");
    const inner = inside[0];
    if (inside.length !== 1 || inner!.name !== "IfStatement" || isAlternative(inner!)) return null;
    if (unsafe(block, state) || isAlternative(statement)) return null;
    // `else { if ($b) x(); ?>…<?php }`: the HTML runs in the `else`, not in the `if`.
    if (holdsCloseTag(inner!)) return null;
    // `if ($a) if ($b) …; else { if ($c) …; } else …;`: the last `else` would belong to the new `elseif`.
    if (endsInOpenIf(inner!) && elseFollows(block)) return null;
    const ifKeyword = inner!.firstChild!;
    const text = state.sliceDoc(ifKeyword.to, inner!.to);
    const insert = `elseif${reindent(text, lineIndent(state, inner!.from), lineIndent(state, elseKeyword.from))}`;
    return { from: elseKeyword.from, to: block.to, insert };
  }
  return null;
}

/** `elseif ($b) …` or `else if ($b) …` with the caret on the keyword → `else { if ($b) … }`. */
function splitElseIf(state: EditorState, pos: number): Rewrite | null {
  const unit = indentString(state, getIndentUnit(state));
  for (const statement of ifStatementsAt(state, pos)) {
    if (isAlternative(statement)) continue;
    for (const keyword of childrenOf(statement)) {
      const nested =
        keyword.name === "else" && keyword.nextSibling?.name === "IfStatement" ? keyword.nextSibling : null;
      if (keyword.name === "elseif") {
        if (!within(pos, keyword)) continue;
      } else if (!nested || (!within(pos, keyword) && !within(pos, nested.firstChild!))) continue;
      if (unsafe(statement, state) || continuesAfterTag(statement)) return null;
      // A comment between `else` and `if` would end up before the brace.
      if (nested && state.sliceDoc(keyword.to, nested.from).trim()) return null;
      const indent = lineIndent(state, keyword.from);
      const code = closedCode(state, statement);
      const inner = nested ? code.slice(nested.from - statement.from) : `if${code.slice(keyword.to - statement.from)}`;
      const insert = `else {\n${indent}${unit}${reindent(inner, indent, indent + unit)}\n${indent}}`;
      return { from: keyword.from, to: codeEnd(statement), insert };
    }
  }
  return null;
}

/** Expressions that bind looser than a comparison or `&&`. */
const LOOSE = new Set([
  "AssignmentExpression",
  "ConditionalExpression",
  "ArrowFunction",
  "YieldExpression",
  "PrintIntrinsic",
  "IncludeExpression",
  "RequireExpression",
  "ThrowExpression",
]);

const LOOSER_THAN_AND = /^(?:\|\||\?\?|and|or|xor)$/i;
/** Than `===` and the other comparisons for equality. */
const LOOSER_THAN_EQUALITY = /^(?:&&?|\^|\|\|?|\?\?|and|or|xor)$/i;
/** Than `<` and the like, which PHP applies before `===`. */
const LOOSER_THAN_ORDER = /^(?:&&?|\^|\|\|?|\?\?|and|or|xor|[!=]==?|<>|<=>)$/i;

/** Expressions that begin with an operator or a keyword and end in their operand. */
const PREFIXED = new Set(["UnaryExpression", "CastExpression", "NewExpression", "CloneExpression"]);

function operatorOf(node: SyntaxNode, state: EditorState): string {
  const op = node.getChild("LogicOp") ?? node.getChild("BitOp") ?? node.getChild("CompareOp");
  return op ? state.sliceDoc(op.from, op.to) : "";
}

/**
 * The part of the operand `node` that binds looser than the operator next to it, or null. It can be further in:
 * the assignment of `!$x = f()` takes in what follows, and `@$a || $b` is parsed as `@($a || $b)`, the same
 * after `new` and `clone`, where PHP reads `(@$a) || $b`.
 */
function loosePart(node: SyntaxNode, state: EditorState, looser: RegExp): SyntaxNode | null {
  if (LOOSE.has(node.name)) return node;
  if (node.name === "BinaryExpression" && looser.test(operatorOf(node, state))) return node;
  if (node.name !== "BinaryExpression" && !PREFIXED.has(node.name)) return null;
  for (const child of childrenOf(node)) {
    const part = loosePart(child, state, looser);
    if (part) return part;
  }
  return null;
}

/** Whether PHP ends the operand `node` before a looser operator that the parser put inside it. */
function endsEarlier(node: SyntaxNode, state: EditorState, looser: RegExp): boolean {
  const part = loosePart(node, state, looser);
  return part?.name === "BinaryExpression" || part?.name === "ConditionalExpression";
}

/** The expression inside `if (…)`. */
const conditionOf = (statement: SyntaxNode) => {
  const parens = statement.getChild("ParenthesizedExpression");
  const inner = parens?.firstChild?.nextSibling;
  return parens && inner && inner.nextSibling?.name === ")" ? { parens, inner } : null;
};

/** Not a comment, or the `?>` of `if ($a) ?>…`, which is an empty statement. */
const isBody = (node: SyntaxNode) => node.name === "Block" || isStatement(node);

/** An `if` with just its own branch. */
const single = (statement: SyntaxNode) =>
  !statement.getChild("elseif") && !statement.getChild("else") && !isAlternative(statement);

/** `if ($a && $b) …` with the caret on an `&&` of the condition → `if ($a) { if ($b) … }`. */
function splitIf(state: EditorState, pos: number): Rewrite | null {
  const unit = indentString(state, getIndentUnit(state));
  for (const statement of ifStatementsAt(state, pos)) {
    const condition = conditionOf(statement);
    if (!condition || !within(pos, condition.inner)) continue;
    let op: SyntaxNode | null = null;
    let regrouped = false;
    for (let node = condition.inner; node.name === "BinaryExpression"; node = node.firstChild!) {
      const candidate = node.getChild("LogicOp");
      if (!candidate || state.sliceDoc(candidate.from, candidate.to) !== "&&") break;
      if (within(pos, candidate)) op = candidate;
      regrouped ||= childrenOf(node).some((operand) => endsEarlier(operand, state, LOOSER_THAN_AND));
    }
    // `$a && @$b || $c` is `($a && @$b) || $c`.
    if (!op || regrouped) return null;
    if (!single(statement) || unsafe(statement, state) || hasComment(condition.inner)) return null;
    const body = condition.parens.nextSibling!;
    if (!isBody(body)) return null;
    const indent = lineIndent(state, statement.from);
    const left = state.sliceDoc(condition.inner.from, op.from).trimEnd();
    const right = state.sliceDoc(op.to, condition.inner.to).trimStart();
    const inner = `if (${right}) ${closedCode(state, body)}`;
    const insert = `if (${left}) {\n${indent}${unit}${reindent(inner, indent, indent + unit)}\n${indent}}`;
    return { from: statement.from, to: codeEnd(statement), insert };
  }
  return null;
}

/** `if ($a) { if ($b) … }` with the caret on either `if` → `if ($a && $b) …`. */
function joinIf(state: EditorState, pos: number): Rewrite | null {
  for (const statement of ifStatementsAt(state, pos)) {
    const outer = statement.parent?.name === "Block" ? statement.parent.parent : statement.parent;
    for (const candidate of [statement, outer]) {
      if (candidate?.name !== "IfStatement") continue;
      const body = conditionOf(candidate)?.parens.nextSibling;
      const inside = body?.name === "Block" ? childrenOf(body).filter((c) => c.name !== "{" && c.name !== "}") : [body];
      const inner = inside[0];
      if (inside.length !== 1 || inner?.name !== "IfStatement") continue;
      const keyword = candidate === statement ? candidate.firstChild! : inner.firstChild!;
      if (candidate === outer && inner.from !== statement.from) continue;
      if (!within(pos, keyword)) continue;
      if (!single(candidate) || !single(inner) || unsafe(candidate, state)) return null;
      const a = conditionOf(candidate)!.inner;
      const b = conditionOf(inner);
      if (!b || hasComment(a) || hasComment(b.inner)) return null;
      const operand = (node: SyntaxNode) => {
        const text = state.sliceDoc(node.from, node.to);
        return loosePart(node, state, LOOSER_THAN_AND) ? `(${text})` : text;
      };
      const innerBody = b.parens.nextSibling!;
      if (!isBody(innerBody)) return null;
      if (body?.name === "Block" && holdsCloseTag(inner)) return null;
      const text = reindent(
        state.sliceDoc(innerBody.from, codeEnd(innerBody)),
        lineIndent(state, inner.from),
        lineIndent(state, candidate.from),
      );
      return {
        from: candidate.from,
        to: codeEnd(candidate),
        insert: `if (${operand(a)} && ${operand(b.inner)}) ${text}`,
      };
    }
  }
  return null;
}

const FLIPPED: Record<string, string> = {
  "==": "==",
  "!=": "!=",
  "<>": "<>",
  "===": "===",
  "!==": "!==",
  "<": ">",
  ">": "<",
  "<=": ">=",
  ">=": "<=",
};

const BODIES = new Set(["Block", "ArrowFunction", "FunctionExpression", "DeclarationList"]);
const SIDE_EFFECTS = new Set(["CallExpression", "NewExpression", "UpdateExpression", "AssignmentExpression"]);

function pure(node: SyntaxNode): boolean {
  let ok = true;
  node.cursor().iterate(({ name }) => {
    if (SIDE_EFFECTS.has(name)) ok = false;
  });
  return ok;
}

interface Flip extends Rewrite {
  operator: string;
  flipped: string;
}

/**
 * The operand on the left of the comparison `node` as PHP reads it. The parser takes `@f() === $a` for
 * `@(f() === $a)`, the same after `new` and `clone`. Null for `$a . @$b === $c`, where it begins further left.
 */
function leftOperand(node: SyntaxNode, state: EditorState): { from: number; creates: boolean } | null {
  let { from } = node;
  let creates = false;
  for (let inner = node, outer = node.parent; outer; inner = outer, outer = outer.parent) {
    if (inner.from === outer.from) {
      if (outer.name !== "BinaryExpression" && outer.name !== "ConditionalExpression") break;
      continue;
    }
    const isMisread =
      outer.name === "NewExpression" ||
      outer.name === "CloneExpression" ||
      state.sliceDoc(outer.from, outer.from + 1) === "@";
    if (PREFIXED.has(outer.name) && (isMisread || from < node.from)) {
      from = outer.from;
      creates ||= outer.name === "NewExpression";
    } else {
      if (from < node.from && outer.name === "BinaryExpression")
        return LOOSER_THAN_EQUALITY.test(operatorOf(outer, state)) ? { from, creates } : null;
      break;
    }
  }
  return { from, creates };
}

/** The comparison around `pos` with its operands swapped. */
function flipAt(state: EditorState, pos: number): Flip | null {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1);
  for (; node && !BODIES.has(node.name); node = node.parent)
    if (node.name === "BinaryExpression" && node.getChild("CompareOp")) break;
  if (!node || node.name !== "BinaryExpression" || unsafe(node, state)) return null;
  const [left, op, right, ...rest] = childrenOf(node);
  if (!left || !op || !right || rest.length) return null;
  const operator = state.sliceDoc(op.from, op.to);
  const flipped = FLIPPED[operator];
  const start = leftOperand(node, state);
  // Swapping two operands with side effects swaps the order they run in.
  if (!flipped || !start || ((start.creates || !pure(left)) && !pure(right))) return null;
  const looser = /^[<>]=?$/.test(operator) ? LOOSER_THAN_ORDER : LOOSER_THAN_EQUALITY;
  // `$a === @$b && $c` ends its comparison before the `&&`.
  if (endsEarlier(right, state, looser)) return null;
  const first = state.sliceDoc(right.from, right.to);
  const insert =
    (loosePart(right, state, looser) ? `(${first})` : first) +
    state.sliceDoc(left.to, op.from) +
    flipped +
    state.sliceDoc(op.to, right.from) +
    state.sliceDoc(start.from, left.to);
  return { from: start.from, to: node.to, insert, operator, flipped };
}

type Finder = (state: EditorState, pos: number) => Rewrite | null;

function intention(view: EditorView, id: string, label: string, find: Finder): ContributedIntention[] {
  const { state } = view;
  if (!find(state, state.selection.main.head)) return [];
  return [
    {
      id,
      label,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const caret = view.state.selection.main.head;
        const edit = find(view.state, caret);
        if (!edit) return;
        view.dispatch({
          changes: edit,
          selection: { anchor: Math.min(caret, edit.from + edit.insert.length) },
          userEvent: "input",
          scrollIntoView: true,
        });
      },
    },
  ];
}

export function phpIfStatementIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const flip = flipAt(state, state.selection.main.head);
  return [
    ...intention(view, "php.mergeElseIf", tx("Merge 'else-if'"), mergeElseIf),
    ...intention(view, "php.splitElseIf", tx("Split 'else-if'"), splitElseIf),
    ...intention(view, "php.splitIf", tx`Split into 2 'if' statements`, splitIf),
    ...intention(view, "php.joinIf", tx`Join two 'if' statements`, joinIf),
    ...(flip
      ? intention(
          view,
          "php.flipComparison",
          flip.operator === flip.flipped
            ? tx`Flip '${flip.operator}'`
            : tx`Flip '${flip.operator}' to '${flip.flipped}'`,
          flipAt,
        )
      : []),
  ];
}
