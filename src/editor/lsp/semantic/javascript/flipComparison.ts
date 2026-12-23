/** WebStorm's flip of a comparison: swaps the operands of the `a < b` at the caret, which becomes `b > a`. */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { COMMENTS, unclear, type Source } from "./flipIf";

const FLIPPED: Record<string, string> = {
  "==": "==",
  "!=": "!=",
  "===": "===",
  "!==": "!==",
  "<": ">",
  ">": "<",
  "<=": ">=",
  ">=": "<=",
};

/** Code of its own inside an operand: a caret there is not on the comparison around it. */
const BODIES = new Set(["Block", "ArrowFunction", "ClassBody", "JSXEscape"]);

/** What matters between the `<` and `>` of type arguments; the last alternative can't be a part of them. */
const TYPE_TOKENS = /=>|&&|\|\||[<>()[\]{}]|[^\w\P{ASCII}$\s.,:"'`&|!-]/gu;

/** What type arguments that start in one of its operands can reach across. */
const OPERATIONS = new Set([
  "BinaryExpression",
  "ConditionalExpression",
  "SequenceExpression",
  "AssignmentExpression",
  "ArrowFunction",
]);

/** Can't start a statement or the body of an arrow function. */
const NOT_AN_EXPRESSION = /^(?:\{|(?:function|class|let|async\s+function)\b)/;

const WORD_END = /[\p{L}\w$]$/u;
const WORD_START = /^[\p{L}\w$]/u;

interface Flip {
  changes: ChangeSpec[];
  operator: string;
  flipped: string;
}

/** The innermost comparison around `node`. */
function comparisonAround(node: SyntaxNode | null): SyntaxNode | null {
  for (; node && !BODIES.has(node.name); node = node.parent)
    if (node.name === "BinaryExpression" && node.getChild("CompareOp")) return node;
  return null;
}

const VARIABLES = new Set(["VariableName", "VariableDefinition", "PropertyDefinition", "this", "super"]);

/** The variables in `node`, with the names in `{ a }` and `[a] = b`. */
function variablesIn(node: SyntaxNode, source: Source): Set<string> {
  const names = new Set<string>();
  node.cursor().iterate(({ name, from, to }) => {
    if (VARIABLES.has(name)) names.add(source(from, to));
  });
  return names;
}

/** Whether `user` has a variable that `setter` changes, as in `(n = f()) > n / 2`. */
function usesVariableSetIn(setter: SyntaxNode, user: SyntaxNode, source: Source): boolean {
  const used = variablesIn(user, source);
  let found = false;
  setter.cursor().iterate(({ name, from, to, node }) => {
    const sets =
      name === "AssignmentExpression" ||
      ((name === "UnaryExpression" || name === "PostfixExpression") &&
        /^(\+\+|--|delete\b)|(\+\+|--)$/.test(source(from, to)));
    if (!sets) return;
    const target = name === "UnaryExpression" ? node.lastChild! : node.firstChild!;
    for (const variable of variablesIn(target, source)) found ||= used.has(variable);
  });
  return found;
}

/**
 * Whether `left` needs parentheses to the right of `operator`: `a == b == c` is `(a == b) == c`, and
 * the type of a cast may continue in what follows.
 */
function needsParentheses(left: SyntaxNode, operator: string, source: Source): boolean {
  if (left.name !== "BinaryExpression") return false;
  if (left.getChild("as") ?? left.getChild("satisfies")) return true;
  const isEquality = (symbol: string) => /^[!=]/.test(symbol);
  const inner = left.getChild("CompareOp") ?? left.getChild("in") ?? left.getChild("instanceof");
  return !!inner && isEquality(source(inner.from, inner.to)) === isEquality(operator);
}

/** Whether the parser may have grouped `node` or read what is next to it differently than the language does. */
function misread(node: SyntaxNode, source: Source): boolean {
  if (unclear(node, node, source) || node.nextSibling?.type.isError || node.prevSibling?.type.isError) return true;
  // `<T>a ? b : c` is read as `<T>(a ? b : c)`.
  for (const operand of [node.firstChild!, node.lastChild!])
    if (operand.name === "PrefixCast" && operand.lastChild!.name === "ConditionalExpression") return true;
  let parent = node.parent!;
  while (parent.name === "BinaryExpression" || parent.name === "ConditionalExpression") parent = parent.parent!;
  // `new A > b` is read as `new (A > b)`, `<T>a > b` as `<T>(a > b)`.
  return parent.name === "NewExpression" || parent.name === "PrefixCast";
}

/** Whether `insert` in place of `node` could be read as a part of the line above, which has no `;`. */
function continuesLine(node: SyntaxNode, insert: string, source: Source): boolean {
  let statement: SyntaxNode | null = node;
  while (statement?.from === node.from && statement.name !== "ExpressionStatement") statement = statement.parent;
  let before = statement?.from === node.from ? statement.prevSibling : null;
  while (before && COMMENTS.includes(before.name)) before = before.prevSibling;
  if (!before) return false;
  const end = source(before.to - 1, before.to);
  // A `!` that starts the line is taken for the end of the one above.
  return end === "!" || (/^[([`+\-/<.]/.test(insert) && !/[;{]/.test(end));
}

/** Whether `code`, which follows a `<`, starts with type arguments and a call: `a < b, c > (d)` calls `a`. */
function areTypeArguments(code: string): boolean {
  let angles = 1;
  let brackets = 0;
  for (const { 0: token, index } of code.matchAll(TYPE_TOKENS)) {
    if (/^[([{]$/.test(token)) brackets++;
    else if (/^[)\]}]$/.test(token)) {
      if (--brackets < 0) return false;
    } else if (token === "<") angles += brackets ? 0 : 1;
    else if (token === ">") {
      if (!brackets && !--angles) return /^(?:\s*[(`]|[^\S\n]*\n)/.test(code.slice(index + 1));
    } else if (token !== "=>") return false;
  }
  return false;
}

/** Which `<` in the code made of `parts` could start type arguments, as the part and the offset in it. */
function typeArgumentStarts(parts: string[]): Set<string> {
  const starts = new Set<string>();
  const code = parts.map((part) => part.replace(/\/\*[^]*?\*\/|\/\/.*/g, " "));
  code.forEach((part, i) => {
    const after = code.slice(i + 1).join("");
    for (let at = part.indexOf("<"); at >= 0; at = part.indexOf("<", at + 1))
      if (areTypeArguments(part.slice(at + 1) + after)) starts.add(`${i}:${at}`);
  });
  return starts;
}

/** Whether the code may have more type arguments when the operands of `node` trade places around `middle`. */
function addsTypeArguments(node: SyntaxNode, middle: string, source: Source): boolean {
  let outer = node.parent!;
  while (OPERATIONS.has(outer.name)) outer = outer.parent!;
  const before = source(Math.max(outer.from, node.from - 500), node.from);
  const after = source(node.to, Math.min(outer.to, node.to + 500));
  const [left, right] = [node.firstChild!, node.lastChild!];
  const [first, last] = [source(right.from, right.to), source(left.from, left.to)];
  const had = typeArgumentStarts([before, last, source(left.to, right.from), first, after]);
  const moved: Record<string, string> = { 1: "3", 3: "1" };
  return [...typeArgumentStarts([before, first, middle, last, after])].some(
    (start) => !had.has(start.replace(/^[13]/, (part) => moved[part]!)),
  );
}

/** The changes that flip the comparison at `pos`, or null when there is none to flip. */
function flipAt(state: EditorState, pos: number): Flip | null {
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const tree = syntaxTree(state);
  const node = comparisonAround(tree.resolveInner(pos, 1)) ?? comparisonAround(tree.resolveInner(pos, -1));
  // The rest of a long file may not be parsed yet.
  if (!node || (node.to >= tree.length && tree.length < state.doc.length) || misread(node, source)) return null;
  const [left, right] = [node.firstChild!, node.lastChild!];
  if (usesVariableSetIn(left, right, source) || usesVariableSetIn(right, left, source)) return null;

  const { from, to } = node.getChild("CompareOp")!;
  const operator = source(from, to);
  const flipped = FLIPPED[operator];
  if (!flipped) return null;
  let first = source(right.from, right.to);
  const parenthesized = needsParentheses(left, operator, source);
  let last = source(left.from, left.to);
  if (parenthesized) last = `(${last})`;
  if (NOT_AN_EXPRESSION.test(first)) first = `(${first})`;
  const middle = source(left.to, from) + flipped + source(to, right.from) + (parenthesized ? "(" : "");
  if (continuesLine(node, first, source) || addsTypeArguments(node, middle, source)) return null;
  // `return(a)===b`, and `a!` in front of `==`.
  if (WORD_END.test(source(Math.max(0, node.from - 1), node.from)) && WORD_START.test(first)) first = ` ${first}`;
  if (first.endsWith("!") && left.to === from) first += " ";
  if (WORD_START.test(source(node.to, node.to + 1))) last += " ";
  return {
    changes: [
      { from: left.from, to: left.to, insert: first },
      { from, to, insert: flipped },
      { from: right.from, to: right.to, insert: last },
    ],
    operator,
    flipped,
  };
}

export function flipComparisonIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const flip = flipAt(state, state.selection.main.head);
  if (!flip) return [];
  const { operator, flipped } = flip;
  return [
    {
      id: "javascript.flipComparison",
      label: operator === flipped ? tx`Flip '${operator}'` : tx`Flip '${operator}' to '${flipped}'`,
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const changes = flipAt(view.state, view.state.selection.main.head)?.changes;
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
