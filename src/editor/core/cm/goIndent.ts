import { EditorState, Transaction } from "@codemirror/state";
import {
  continuedIndent,
  getIndentation,
  IndentContext,
  indentNodeProp,
  indentString,
  type TreeIndentContext,
} from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";

/** `T{…}`, `&T{…}`, `(T{…})` */
function isLiteral(node: SyntaxNode | null): boolean {
  if (node?.name === "UnaryExp" || node?.name === "ParenthesizedExpr") return isLiteral(node.getChild("Expr"));
  return node?.name === "TypedLiteral";
}

/**
 * The depth of a first line that belongs to `cx.node`. gofmt indents the whole list of a `return` once more
 * if a result starts on a new line or several span lines. Code already laid out keeps its layout:
 * a list being typed has the ordinary depth until gofmt runs.
 */
function expressionBase(cx: TreeIndentContext) {
  const base = cx.baseIndent;
  let stmt = cx.node.parent;
  while (stmt && !stmt.type.is("Statement")) stmt = stmt.parent;
  // Only nodes that still start on the line of the return.
  if (stmt?.name !== "ReturnStatement" || cx.lineIndent(stmt.from) !== base) return base;
  const results = stmt.getChildren("Expr");
  if (results.length < 2) return base;
  const doc = cx.state.doc;
  const split = cx.simulatedBreak ?? -1;
  let end = doc.lineAt(stmt.from).to;
  let layout: number | null = null;
  let separate = false;
  let wrapped = 0;
  // Since Go 1.27 composite literals don't count.
  let counted = 0;
  for (const result of results) {
    if (result.from > end) separate = true;
    const spans = result.to > end;
    if (spans) {
      if (!separate) layout ??= innerDepth(cx, stmt, result);
      end = doc.lineAt(result.to).to;
    }
    if (spans || (result.from < split && split < result.to)) {
      wrapped++;
      if (!isLiteral(result)) counted++;
    }
    if (separate) break;
  }
  if (!separate && wrapped < 2) return base;
  if (layout === cx.unit && (!separate || cx.simulatedBreak != null)) return base;
  return separate || counted > 1 || layout === 2 * cx.unit ? base + cx.unit : base;
}

/** How much deeper than the return the code inside `result` is, as written; null if it has no line of its own. */
function innerDepth(cx: TreeIndentContext, stmt: SyntaxNode, result: SyntaxNode) {
  const columns = (text: string) => cx.countColumn(text, text.search(/\S|$/));
  const { doc } = cx.state;
  for (let n = doc.lineAt(result.from).number + 1; n <= doc.lines; n++) {
    const { from, text } = doc.line(n);
    if (from >= result.to) break;
    if (!text.trim() || result.resolve(from).name === "String") continue;
    // A closing bracket and a label are one level above the code.
    const start = from + text.search(/\S/);
    const above = /[}\])]/.test(text[start - from]!) || result.resolveInner(start, 1).name === "LabelName";
    return columns(text) - columns(doc.lineAt(stmt.from).text) + (above ? cx.unit : 0);
  }
  return null;
}

// Go indents by one unit, even if the opening line already has an element.
// After a comma, Enter before the auto-inserted closer starts the next element.
const list = (close: string) => (cx: TreeIndentContext) => {
  const closing = cx.textAfter.trimStart().startsWith(close);
  const prev = closing && cx.simulatedBreak != null ? cx.node.childBefore(cx.pos) : null;
  const more = prev?.name === "," && prev.from >= cx.state.doc.lineAt(cx.pos).from;
  return expressionBase(cx) + (closing && !more ? 0 : cx.unit);
};

function body(cx: TreeIndentContext) {
  // Until the next result exists, Lezer ends the return at the comma.
  if (cx.simulatedBreak != null) {
    let prev = cx.node.childBefore(cx.pos);
    while (prev?.type.isSkipped) prev = prev.prevSibling;
    if (prev?.name === "ReturnStatement" && prev.lastChild?.name === ",") return cx.baseIndentFor(prev) + cx.unit;
  }
  const next = cx.node.childAfter(cx.pos);
  const label = next?.name === "LabeledStatement" && next.from >= cx.pos && cx.textAfter.trim();
  const base = expressionBase(cx);
  if (label || /^\s*\}/.test(cx.textAfter)) return base;
  // The first case aligns with the switch. Enter in a case stays in its body.
  if (cx.node.name !== "Block") {
    if (cx.simulatedBreak == null && cx.lineIndent(cx.pos) === base) {
      // gofmt leaves a comment right above a case at either level.
      let code = next;
      while (code?.type.isSkipped) code = code.nextSibling;
      if (code !== next && code?.name === "Case") return base;
    }
    const first = cx.node.getChild("Case");
    if (!first || first.from >= cx.pos || /^\s*(case|default)\b/.test(cx.textAfter)) return base;
  }
  return base + cx.unit;
}

const condition = continuedIndent({ except: /^\s*(\{|else\b)/ });

export const goIndent = indentNodeProp.add({
  "Arguments Conversion Parameters SpecList ParenthesizedExpr": list(")"),
  "LiteralValue StructBody InterfaceBody": list("}"),
  "TypeParams TypeArgs": list("]"),
  // In a grouped declaration "a, b T" can wrap between names without another level, values can't.
  "VarSpec ConstSpec": (cx) => {
    const values = cx.node.getChild("=");
    if (!values || cx.pos <= values.from || /^\s*[}\])]/.test(cx.textAfter)) return cx.continue();
    // A comment after = keeps the first value at the depth of the declaration.
    const first = cx.node.getChild("Expr", "=");
    const comment = /Comment$/.test(values.nextSibling?.name ?? "") && (!first || cx.pos <= first.from);
    return cx.baseIndent + (comment ? 0 : cx.unit);
  },
  IfStatement: (cx) => ((cx.node.getChild("else")?.to ?? Infinity) <= cx.pos ? cx.baseIndent : condition(cx)),
  "BinaryExp SelectorExpr TypeElem": (cx) => {
    if (cx.simulatedBreak == null && /^\s*[}\])]/.test(cx.textAfter)) return cx.continue();
    return expressionBase(cx) + cx.unit;
  },
  "Block SwitchBlock SelectBlock": body,
  LabeledStatement: (cx) => cx.continue(),
  // A raw string owns every byte of its continuation lines, including leading tabs.
  String: () => null,
});

/** For each line of `pasted`, whether it starts inside a raw string once the text follows `before`. */
export function linesInRawStrings(before: string, pasted: string): boolean[] {
  const text = before + pasted;
  const lines: boolean[] = [];
  let line = before.length;
  const endLines = (to: number, inside: boolean) => {
    for (; line < to; line = text.indexOf("\n", line) + 1 || Infinity) lines.push(inside);
  };
  const opener = /\/[/*]|["'`]/g;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const from = match.index;
    const quote = match[0];
    let to = from + 1;
    if (quote === '"' || quote === "'") {
      while (to < text.length && text[to] !== quote && text[to] !== "\n")
        to += text[to] === "\\" && text[to + 1] !== "\n" ? 2 : 1;
      to++;
    } else {
      const close = quote === "//" ? "\n" : quote === "/*" ? "*/" : "`";
      const at = text.indexOf(close, from + quote.length);
      to = at < 0 ? Infinity : at + close.length;
    }
    endLines(from + 1, false);
    endLines(to, quote === "`");
    opener.lastIndex = Math.min(to, text.length);
  }
  endLines(Infinity, false);
  return lines;
}

// Enter between {} copies the opener line's whitespace to the closing line.
// On a wrapped header that line is a continuation. Ask the block for its closing indent.
export const goClosingBrace = EditorState.transactionFilter.of((tr) => {
  const state = tr.startState;
  if (tr.annotation(Transaction.userEvent) !== "input" || state.selection.ranges.length !== 1) return tr;
  const { head, empty } = state.selection.main;
  if (!empty || state.sliceDoc(head - 1, head + 1) !== "{}" || tr.newDoc.lines !== state.doc.lines + 2) return tr;
  const middle = tr.newDoc.lineAt(tr.newSelection.main.head);
  if (middle.text.trim() || middle.number >= tr.newDoc.lines) return tr;
  const close = tr.newDoc.line(middle.number + 1);
  const old = /^[ \t]*(?=})/.exec(close.text)?.[0];
  if (old == null) return tr;
  const indent = getIndentation(new IndentContext(state, { simulateBreak: head }), head);
  if (indent == null) return tr;
  const insert = indentString(state, indent);
  if (old === insert) return tr;
  return [tr, { changes: { from: close.from, to: close.from + old.length, insert }, sequential: true }];
});
