/**
 * PhpStorm's Invert 'if' statement, for an `if` or `elseif` with an `else`: swaps the two branches and
 * negates the condition, so the code does the same as before.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { content } from "../javascript/flipIf";

type Source = (node: SyntaxNode) => string;

const OPPOSITE: Record<string, string> = {
  "&&": "||",
  "||": "&&",
  and: "or",
  or: "and",
  "==": "!=",
  "!=": "==",
  "<>": "==",
  "===": "!==",
  "!==": "===",
};

/** How tight the logical operators bind. */
const PRECEDENCE: Record<string, number> = { or: 1, and: 2, "||": 3, "&&": 4 };

/** Two pieces of code one after the other, with a space where they would read as one name. */
const joined = (left: string, right: string) =>
  /[\w\x80-\uffff]$/.test(left) && /^[\w\x80-\uffff$\\]/.test(right) ? `${left} ${right}` : left + right;

/** Expressions that bind at least as tight as a `!` in front of them. */
const TIGHT = new Set([
  "VariableName",
  "DynamicVariable",
  "Name",
  "QualifiedName",
  "MemberExpression",
  "SubscriptExpression",
  "ScopedExpression",
  "CallExpression",
  "CastExpression",
  "ParenthesizedExpression",
]);

/** The operator of a binary expression, in lower case. */
function operatorOf(node: SyntaxNode, source: Source): { node: SyntaxNode; symbol: string } | null {
  if (node.name !== "BinaryExpression") return null;
  const operator = node.getChild("LogicOp") ?? node.getChild("CompareOp");
  return operator && { node: operator, symbol: source(operator).toLowerCase() };
}

/**
 * The source of the opposite of `node`, for a place where only its truthiness counts. Comments and
 * line breaks inside stay. `<` and the like are wrapped in `!(…)`: `>=` differs for NAN.
 */
function negated(state: EditorState, node: SyntaxNode, nested = false): string {
  const source: Source = ({ from, to }) => state.sliceDoc(from, to);
  const text = source(node);
  if (node.name === "Boolean") {
    const opposite = text.toLowerCase() === "true" ? "false" : "true";
    return text === text.toUpperCase() ? opposite.toUpperCase() : opposite;
  }
  if (node.name === "ParenthesizedExpression") {
    const inner = content(node);
    const symbol = operatorOf(inner, source)?.symbol ?? "";
    if (inner.name === "ParenthesizedExpression" || Object.hasOwn(OPPOSITE, symbol))
      return state.sliceDoc(node.from, inner.from) + negated(state, inner, true) + state.sliceDoc(inner.to, node.to);
  }
  // `~` is a LogicOp too.
  if (node.name === "UnaryExpression" && text.startsWith("!")) {
    const operand = node.lastChild!;
    // Without a comment in the parentheses, which may need the closing one on the next line.
    if (!nested && operand.name === "ParenthesizedExpression" && node.firstChild!.nextSibling!.to === operand.to) {
      const inner = operand.firstChild!.nextSibling!;
      if (inner.nextSibling!.to === operand.to) return source(inner);
    }
    return state.sliceDoc(node.firstChild!.to, node.to).trimStart();
  }
  const operator = operatorOf(node, source);
  if (operator && Object.hasOwn(OPPOSITE, operator.symbol)) {
    const [left, right] = [node.firstChild!, node.lastChild!];
    const opposite = OPPOSITE[operator.symbol]!;
    const side = (operand: SyntaxNode) => {
      if (!Object.hasOwn(PRECEDENCE, operator.symbol)) return source(operand);
      const result = negated(state, operand, true);
      // `$a && $b || $c` → `(!$a || !$b) && !$c`
      const inner = PRECEDENCE[OPPOSITE[operatorOf(operand, source)?.symbol ?? ""] ?? ""];
      return inner && inner < PRECEDENCE[opposite]! ? `(${result})` : result;
    };
    const written = source(operator.node);
    const before = side(left) + state.sliceDoc(left.to, operator.node.from);
    // `$a and!f()` → `!$a or f()`
    return joined(
      before + (/^[A-Z]/.test(written) ? opposite.toUpperCase() : opposite),
      state.sliceDoc(operator.node.to, right.from) + side(right),
    );
  }
  return TIGHT.has(node.name) || operator?.symbol === "instanceof" ? `!${text}` : `!(${text})`;
}

/**
 * Whether the parser gave up in `condition`, or grouped it differently than PHP does: it reads
 * `@$a && $b` as `@($a && $b)`, the same after `new` and `clone`, `print $a and $b` as
 * `print ($a and $b)` and `yield $k => $a && $b` as `(yield $k => $a) && $b`.
 */
function unclear(state: EditorState, condition: SyntaxNode): boolean {
  let found = false;
  condition.cursor().iterate(({ name, type, from, node }) => {
    if (type.isError) found = true;
    else if (name === "NewExpression" || name === "CloneExpression" || state.sliceDoc(from, from + 1) === "@")
      found ||= ["BinaryExpression", "ConditionalExpression"].some((loose) => node.getChild(loose));
    // Alone in the parentheses, the whole of it is negated.
    else if (name === "PrintIntrinsic" || name === "YieldExpression")
      found ||= node.parent!.name !== "ParenthesizedExpression";
  });
  return found;
}

/** Statements that may stand in either branch without braces. */
const SIMPLE = new Set([
  "ExpressionStatement",
  "EchoStatement",
  "ReturnStatement",
  "BreakStatement",
  "ContinueStatement",
  "UnsetStatement",
]);

/** The form of a branch: `{ … }`, `: …` or a statement ending in `;`; null for one that can't be moved. */
function form(state: EditorState, branch: SyntaxNode | null): string | null {
  if (branch?.name === "Block") return branch.lastChild!.name === "}" ? "Block" : null;
  if (branch?.name === "ColonBlock") return "ColonBlock";
  return branch && SIMPLE.has(branch.name) && state.sliceDoc(branch.to - 1, branch.to) === ";" ? "statement" : null;
}

/** Whether `branch` ends in an `if` that would take an `else` behind it. */
function endsInOpenIf(branch: SyntaxNode): boolean {
  for (let node = branch.lastChild; node && node.name !== "Block"; node = node.lastChild)
    if (node.name === "IfStatement" && !node.getChild("else") && !node.getChild("endif")) return true;
  return false;
}

/** The condition of the `if` or `elseif` whose keyword or condition is at `pos`. */
function conditionAt(state: EditorState, pos: number): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
    // Not from a function inside the condition.
    while (node && !["IfStatement", "Block", "ColonBlock"].includes(node.name)) node = node.parent;
    if (node?.name !== "IfStatement") continue;
    for (const condition of node.getChildren("ParenthesizedExpression"))
      if (pos >= condition.prevSibling!.from && pos <= condition.to) return condition;
  }
  return null;
}

/** The edits that invert the `if` or `elseif` at `pos`, or null when none is there or no `else` follows its branch. */
export function invertIfChanges(
  state: EditorState,
  pos: number,
): { changes: ChangeSpec[]; conditionEnd: number } | null {
  const condition = conditionAt(state, pos);
  // A comment next to a branch is a sibling too: it would end up at the other branch.
  const yes = condition?.nextSibling;
  const keyword = yes?.nextSibling;
  const no = keyword?.nextSibling;
  if (!condition || !yes || keyword?.name !== "else" || !no) return null;
  const branches = form(state, yes);
  if (!branches || branches !== form(state, no) || unclear(state, condition)) return null;
  if (branches === "ColonBlock" && endsInOpenIf(no)) return null;
  // The rest of a long file may not be parsed yet.
  const parsed = syntaxTree(state).length;
  if (no.to >= parsed && parsed < state.doc.length) return null;
  // A comment behind `else { … }` can stay: it is about the whole statement or the code below.
  const after = state.sliceDoc(no.to, state.doc.lineAt(no.to).to);
  if (
    branches === "ColonBlock"
      ? no.nextSibling?.name !== "endif"
      : branches !== "Block" && /^\s*(?:\/[/*]|#)/.test(after)
  )
    return null;

  const inner = content(condition);
  const opposite =
    state.sliceDoc(condition.from, inner.from) + negated(state, inner) + state.sliceDoc(inner.to, condition.to);
  /** Puts `branch` where `old` is, apart from the keywords around it. */
  const move = (branch: SyntaxNode, old: SyntaxNode): ChangeSpec => {
    const text = state.sliceDoc(branch.from, branch.to);
    const before = state.sliceDoc(old.from - 1, old.from);
    const after = state.sliceDoc(old.to, old.to + 1);
    const code = joined(joined(before, text), after);
    return { from: old.from, to: old.to, insert: code.slice(before.length, code.length - after.length) };
  };
  return {
    changes: [{ from: condition.from, to: condition.to, insert: opposite }, move(no, yes), move(yes, no)],
    conditionEnd: condition.from + opposite.length,
  };
}

export function phpInvertIfIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  if (!invertIfChanges(state, state.selection.main.head)) return [];
  return [
    {
      id: "php.invertIf",
      label: tx("Invert if statement"),
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const caret = view.state.selection.main.head;
        const invert = invertIfChanges(view.state, caret);
        if (!invert) return;
        view.dispatch({
          changes: invert.changes,
          selection: { anchor: Math.min(caret, invert.conditionEnd) },
          userEvent: "input",
          scrollIntoView: true,
        });
      },
    },
  ];
}
