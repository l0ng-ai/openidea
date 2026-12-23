/**
 * WebStorm's Flip 'if-else': swaps the branches of the `if` statement at the caret and negates its
 * condition, so the code does the same as before.
 */
import { indentUnit, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";

export type Source = (from: number, to: number) => string;

export const COMMENTS = ["LineComment", "BlockComment"];
export const NEGATED_OPERATOR: Record<string, string> = {
  "&&": "||",
  "||": "&&",
  "==": "!=",
  "!=": "==",
  "===": "!==",
  "!==": "===",
};

/** Expressions that bind tighter than a `!` in front of them. */
const TIGHT = new Set([
  "VariableName",
  "MemberExpression",
  "CallExpression",
  "ParenthesizedExpression",
  "AwaitExpression",
  "this",
]);

/** The operator of `a && b`, `a || b` and (in)equality; the only binary expressions negated from within. */
function negatableOperator(node: SyntaxNode, source: Source): SyntaxNode | null {
  if (node.name !== "BinaryExpression") return null;
  const operator = node.getChild("LogicOp") ?? node.getChild("CompareOp");
  return operator && Object.hasOwn(NEGATED_OPERATOR, source(operator.from, operator.to)) ? operator : null;
}

/** The expression in `parentheses`, after any comments. */
export function content(parentheses: SyntaxNode): SyntaxNode {
  let node = parentheses.firstChild!.nextSibling!;
  while (COMMENTS.includes(node.name)) node = node.nextSibling!;
  return node;
}

/**
 * The source of the opposite of `node`, for a place where only its truthiness counts. Comments and
 * line breaks inside stay. `<` and the like are wrapped in `!(…)`: `>=` differs for NaN and undefined.
 */
export function negated(node: SyntaxNode, source: Source, nested = false): string {
  const text = source(node.from, node.to);
  if (node.name === "BooleanLiteral") return text === "true" ? "false" : "true";
  if (node.name === "ParenthesizedExpression") {
    const inner = content(node);
    if (inner.name === "ParenthesizedExpression" || negatableOperator(inner, source))
      return source(node.from, inner.from) + negated(inner, source, true) + source(inner.to, node.to);
  }
  if (node.name === "UnaryExpression" && text.startsWith("!")) {
    const operand = node.lastChild!;
    if (!nested && operand.name === "ParenthesizedExpression") {
      const inner = content(operand);
      // A comment inside may need the closing parenthesis on the next line.
      if (source(node.from, operand.to).replace(/\s/g, "") === `!(${source(inner.from, inner.to).replace(/\s/g, "")})`)
        return source(inner.from, inner.to);
    }
    return source(node.firstChild!.to, node.to).trimStart();
  }
  const operator = negatableOperator(node, source);
  if (operator) {
    const [left, right] = [node.firstChild!, node.lastChild!];
    const symbol = source(operator.from, operator.to);
    const logical = operator.name === "LogicOp";
    const side = (operand: SyntaxNode) => {
      if (!logical) return source(operand.from, operand.to);
      const result = negated(operand, source, true);
      // `a && b || c` → `(!a || !b) && !c`
      const inner = negatableOperator(operand, source);
      return symbol === "||" && inner && source(inner.from, inner.to) === "&&" ? `(${result})` : result;
    };
    return (
      side(left) +
      source(left.to, operator.from) +
      NEGATED_OPERATOR[symbol]! +
      source(operator.to, right.from) +
      side(right)
    );
  }
  return TIGHT.has(node.name) ? `!${text}` : `!(${text})`;
}

/** The `if` (or, with `name`, `switch`) statement whose keyword or condition is at `pos`. */
export function ifStatementAt(state: EditorState, pos: number, name = "IfStatement"): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
    // Not from a function inside the condition.
    while (node && node.name !== name && node.name !== "Block") node = node.parent;
    const condition = node?.getChild("ParenthesizedExpression");
    if (condition && pos >= node!.from && pos <= condition.to) return node;
  }
  return null;
}

/**
 * Whether the parser gave up in `node`, or grouped its condition differently than the language does:
 * it reads `new A && b` as `new (A && b)`, `<T>a && b` as `<T>(a && b)`, `yield a && b` as
 * `(yield a) && b` and `a < b && c > (d)` as a call of `a` with type arguments.
 */
export function unclear(node: SyntaxNode, condition: SyntaxNode, source: Source): boolean {
  let found = false;
  node.cursor().iterate(({ name, type, from, to, node: at }) => {
    if (type.isError) found = true;
    if (found || from >= condition.to) return;
    if (name === "NewExpression") found = !at.getChild("ArgList");
    else if (name === "PrefixCast") found = at.lastChild!.name === "BinaryExpression";
    else if (name === "YieldExpression") found = at.parent!.name === "BinaryExpression";
    // `a` and `!(b)` on the next line are two statements.
    else if (name === "PostfixExpression") found = /\n\s*!$/.test(source(at.firstChild!.to, to));
    // Only types have these as a LogicOp (`&&` is two); in an expression they are a BitOp.
    else if (name === "LogicOp") found = /^[&|]$/.test(source(from, to));
  });
  return found;
}

/** Statements that may stand in either branch without braces. */
export const SIMPLE = new Set([
  "ExpressionStatement",
  "ReturnStatement",
  "ThrowStatement",
  "BreakStatement",
  "ContinueStatement",
  "DebuggerStatement",
  ";",
]);

const STRINGS = new Set(["TemplateString", "String", "JSXAttributeValue"]);

/** Whether the line that starts at a position begins inside a multi-line string of `node`. */
export function insideString(node: SyntaxNode): (lineStart: number) => boolean {
  const strings: Array<{ from: number; to: number }> = [];
  node.cursor().iterate((n) => {
    if (STRINGS.has(n.name)) strings.push({ from: n.from, to: n.to });
  });
  return (lineStart) => strings.some((s) => s.from < lineStart && lineStart <= s.to);
}

/** The source of `node` with its later lines moved from the indentation `outer` to `inner`, except in multi-line strings. */
export function reindented(state: EditorState, node: SyntaxNode, outer: string, inner: string): string {
  const inString = insideString(node);
  let text = "";
  for (let pos = node.from; pos <= node.to;) {
    const line = state.doc.lineAt(pos);
    const rest = state.sliceDoc(pos, Math.min(line.to, node.to));
    if (pos === node.from) text = rest;
    else
      text += `\n${rest.trim() && !inString(pos) && rest.startsWith(outer) ? inner + rest.slice(outer.length) : rest}`;
    pos = line.to + 1;
  }
  return text;
}

/** The indentation of the line at `pos`. */
export const indentAt = (state: EditorState, pos: number) => /^\s*/.exec(state.doc.lineAt(pos).text)![0];

/** `statement` in braces, one level deeper than `indent`. */
export function inBraces(state: EditorState, statement: SyntaxNode, indent: string): string {
  const inner = indent + state.facet(indentUnit);
  return `{\n${inner}${reindented(state, statement, indentAt(state, statement.from), inner)}\n${indent}}`;
}

/** Whether a statement without a `;` ends where `after` starts, and not on a line that starts with `(` or `[`. */
export const endsStatement = (after: string) => /^\s*(?:$|\})|^[^\S\n]*\n\s*[\w$@"'{]/.test(after);

/** The edits that flip the `if` statement at `pos`, or null when none is there or it has no `else`. */
export function flipIfChanges(state: EditorState, pos: number): { changes: ChangeSpec[]; conditionEnd: number } | null {
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const node = ifStatementAt(state, pos);
  const condition = node?.getChild("ParenthesizedExpression");
  const elseKeyword = node?.getChild("else");
  if (!node || !condition || !elseKeyword || unclear(node, condition, source)) return null;
  // The rest of a long file may not be parsed yet.
  const parsed = syntaxTree(state).length;
  if (node.to >= parsed && parsed < state.doc.length) return null;
  const yes = elseKeyword.prevSibling!;
  const no = elseKeyword.nextSibling!;
  const after = source(no.to, Math.min(state.doc.length, no.to + 200));
  // A comment next to a branch would end up at the other one.
  if (COMMENTS.some((name) => node.getChild(name)) || /^[^\S\n]*\/[/*]/.test(after)) return null;

  const inner = content(condition);
  const opposite = source(condition.from, inner.from) + negated(inner, source) + source(inner.to, condition.to);

  const indent = indentAt(state, node.from);
  /** Puts `statement` where `old` is; `keyword` ends what comes before it. */
  const move = (statement: SyntaxNode, old: SyntaxNode, keyword: number, endsLine: boolean): ChangeSpec => {
    if (SIMPLE.has(statement.name)) {
      const text = source(statement.from, statement.to);
      // `else{ … }` has no space to keep.
      const space = old.from === elseKeyword.to ? " " : "";
      return { from: old.from, to: old.to, insert: space + text + (text.endsWith(";") || endsLine ? "" : ";") };
    }
    const insert =
      statement.name === "Block" ? source(statement.from, statement.to) : inBraces(state, statement, indent);
    // An unbraced statement may be on its own line; a brace goes after the condition or `else`.
    const from = old.name !== "Block" && !source(keyword, old.from).trim() ? keyword : old.from;
    return { from, to: old.to, insert: from === old.from ? insert : ` ${insert}` };
  };
  return {
    changes: [
      { from: condition.from, to: condition.to, insert: opposite },
      move(no, yes, condition.to, source(yes.to, elseKeyword.from).includes("\n")),
      // Without a `;`, a line that starts with `(` or `[` would continue the statement.
      move(yes, no, elseKeyword.to, endsStatement(after)),
    ],
    conditionEnd: condition.from + opposite.length,
  };
}

export function flipIfIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  if (!flipIfChanges(state, state.selection.main.head)) return [];
  return [
    {
      id: "javascript.flipIf",
      label: tx("Flip 'if-else'"),
      icon: "bulb",
      run: () => {
        // The document may have changed while the popup waited for the language server.
        const caret = view.state.selection.main.head;
        const flip = flipIfChanges(view.state, caret);
        if (!flip) return;
        view.dispatch({
          changes: flip.changes,
          selection: { anchor: Math.min(caret, flip.conditionEnd) },
          userEvent: "input",
          scrollIntoView: true,
        });
      },
    },
  ];
}
