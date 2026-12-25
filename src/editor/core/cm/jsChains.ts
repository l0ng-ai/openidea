import { indentService, syntaxTree, type IndentContext } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

const LONE_DOT = /^\s*\??\.$/;

/** The `.` / `?.` that `node` itself accesses a member (or calls) with. */
const accessDot = (node: SyntaxNode) => node.getChild(".") ?? node.getChild("?.");

/** Whether only whitespace precedes `pos` on its line. */
function startsLine(state: EditorState, pos: number): boolean {
  return !/\S/.test(state.sliceDoc(state.doc.lineAt(pos).from, pos));
}

/**
 * The column of a line starting with the `.` at `dot`: that of the chain's previous line that
 * starts with a dot, else one level past the line the chain starts on. Undefined when the dot
 * continues no expression (a spread, a CSS class, a number).
 */
function chainIndent(cx: IndentContext, dot: number): number | undefined {
  const tree = syntaxTree(cx.state);
  if (tree.length <= dot) return undefined;
  const token = tree.resolveInner(dot, 1);
  const access = token.parent;
  if (token.from !== dot || (token.name !== "." && token.name !== "?.")) return undefined;
  if (access?.name !== "MemberExpression" && access?.name !== "CallExpression") return undefined;
  for (let node = access.firstChild; node; node = node.firstChild) {
    const previous = accessDot(node);
    if (previous && startsLine(cx.state, previous.from)) return cx.lineIndent(previous.from, 1);
  }
  return cx.lineIndent(access.from, 1) + cx.unit;
}

/**
 * JavaScript and TypeScript method chains: a line starting with `.` or `?.` is indented past the
 * expression it continues, and moves there as the dot is typed. The stock grammar re-indents on
 * other characters only, and doesn't indent chains in arguments, arrays and class fields.
 */
export const jsChainIndent: Extension = [
  indentService.of((cx, pos) => {
    const text = cx.textAfterPos(pos);
    const at = /^\s*(?=\??\.(?![.\d]))/.exec(text);
    if (!at) return undefined;
    const indent = chainIndent(cx, pos + at[0].length);
    if (indent !== undefined) return indent;
    // A lone dot that continues nothing starts a spread or a CSS class: leave its line where it is.
    return cx.simulatedBreak == null && LONE_DOT.test(text) ? null : undefined;
  }),
  EditorState.languageData.of(() => [{ indentOnInput: LONE_DOT }]),
];
