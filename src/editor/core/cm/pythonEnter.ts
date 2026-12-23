/** Smart Keys › Python › Use parentheses instead of backslashes for breaking lines. */
import { ensureSyntaxTree, getIndentUnit, indentString } from "@codemirror/language";
import { countColumn, type EditorState, type Line, type StateCommand } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";

interface Range {
  from: number;
  to: number;
}

const EXPRESSION = /(?:Expression|String)$|^(?:VariableName|Number|Boolean|None|Ellipsis)$/;
/** What a backslash can continue: a statement, or the header of a compound one. */
const STATEMENT = /Statement$|^(?:FunctionDefinition|ClassDefinition|TypeDefinition|Decorator|MatchClause)$/;
/** Between the statements in these, a line break is only that. */
const BLOCK = /^(?:Script|Body|MatchBody|StatementGroup|DecoratedStatement)$/;
/** Statements whose comma-separated values are one tuple, which parentheses do not change. */
const TUPLE_STATEMENT = /^(?:Assign|Update|Return|Yield|For|Delete|Expression)Statement$/;

/** Whether `pos` sits inside a pair of brackets that belongs to `node` itself. */
function insideBrackets(node: SyntaxNode, pos: number): boolean {
  let depth = 0;
  for (let c = node.firstChild; c && c.to <= pos; c = c.nextSibling) {
    if (/^[([{]$/.test(c.name)) depth++;
    else if (/^[)\]}]$/.test(c.name)) depth--;
  }
  return depth > 0;
}

/**
 * Whether the parser read the statement as a whole. It ends one at syntax it does not know (`@a[0].b`,
 * `t"…"`) and starts another in the middle of the line, which is no place for a parenthesis.
 */
function isWhole(state: EditorState, statement: SyntaxNode): boolean {
  const before = state.sliceDoc(state.doc.lineAt(statement.from).from, statement.from);
  // A decorator and a block take in the line break after them.
  const end = state.sliceDoc(statement.to - 1, statement.to) === "\n" ? statement.to - 1 : statement.to;
  const after = state.sliceDoc(end, state.doc.lineAt(end).to);
  return /(?:^|[;:])\s*$/.test(before) && /^\s*(?:$|[;#])/.test(after) && !hasError(statement);
}

/** Whether a backslash in code, not one in a string or a comment, joins lines of `range`. */
function hasBackslashBreak(state: EditorState, tree: Tree, { from, to }: Range): boolean {
  for (const { index } of state.sliceDoc(from, to).matchAll(/\\\n/g))
    if (!/String$|^(?:Comment|Escape)$/.test(tree.resolveInner(from + index, 1).name)) return true;
  return false;
}

/** Whether the statement has a syntax error outside the block it introduces. */
function hasError(node: SyntaxNode): boolean {
  if (node.type.isError) return true;
  for (let c = node.firstChild; c; c = c.nextSibling) if (!/Body$/.test(c.name) && hasError(c)) return true;
  return false;
}

const inList = (node: SyntaxNode) => EXPRESSION.test(node.name) || node.name === "," || node.name === "*";

/** The comma-separated list around the gap `from`–`to` that parentheses can enclose: a tuple, or imported names. */
function listAround(statement: SyntaxNode, from: number, to: number): Range | null {
  const imported = statement.name === "ImportStatement" && statement.firstChild?.name === "from";
  if (!imported && !TUPLE_STATEMENT.test(statement.name)) return null;
  let start = -1;
  let names = false;
  for (let c = statement.firstChild; c; c = c.nextSibling) {
    if (!(imported ? names : inList(c))) start = -1;
    else if (start < 0) start = c.from;
    if (start >= 0 && start < from && c.to > to) {
      // The gap is inside this list, which runs to the next keyword, operator or block.
      let last = c;
      for (let n = c.nextSibling; n && (imported || inList(n)); n = n.nextSibling) last = n;
      return { from: start, to: last.to };
    }
    if (c.name === "import") names = true;
  }
  return null;
}

/**
 * The statement a line break between `from` and `to` would cut in two, with the expression to
 * parenthesize around it (null where parentheses cannot go), or null when a plain line break will do.
 */
function brokenStatement(
  state: EditorState,
  from: number,
  to: number,
): { statement: SyntaxNode; range: Range | null } | null {
  const tree = ensureSyntaxTree(state, state.doc.lineAt(to).to, 50);
  if (!tree) return null;
  let expression: Range | null = null;
  for (let n: SyntaxNode | null = tree.resolveInner(from, -1); n; n = n.parent) {
    if (n.from >= from || n.to <= to) continue;
    // Inside a word, a string or a comment, or where Python joins the lines itself.
    if (!n.firstChild || n.name === "String" || n.name === "FormatString" || insideBrackets(n, from)) return null;
    if (BLOCK.test(n.name)) return null;
    if (EXPRESSION.test(n.name)) expression = { from: n.from, to: n.to };
    if (!STATEMENT.test(n.name)) continue;
    if (!isWhole(state, n)) return null;
    const range = expression ?? listAround(n, from, to);
    // An expression already continued with backslashes goes on with them.
    const continued = range && hasBackslashBreak(state, tree, range);
    return { statement: n, range: continued ? null : range };
  }
  return null;
}

const indentOf = (state: EditorState, line: Line) => countColumn(line.text, state.tabSize, line.text.search(/\S|$/));

/** The column of a line that follows a backslash: a level in, two under the header of a block, to set it off. */
function continuationColumn(state: EditorState, line: Line, statement: SyntaxNode): number {
  if (line.number > 1 && state.doc.line(line.number - 1).text.endsWith("\\")) return indentOf(state, line);
  const levels = /Body$/.test(statement.lastChild?.name ?? "") ? 2 : 1;
  return indentOf(state, state.doc.lineAt(statement.from)) + levels * getIndentUnit(state);
}

/**
 * Enter in the middle of a Python statement keeps it one statement: the expression around the caret
 * goes in parentheses, or, without `parentheses` or where they cannot go, the line ends with a backslash.
 */
export function enterInPythonStatement(parentheses: boolean, smartIndent: boolean): StateCommand {
  return ({ state, dispatch }) => {
    const { main, ranges } = state.selection;
    if (state.readOnly || ranges.length > 1 || !main.empty) return false;
    const line = state.doc.lineAt(main.head);
    const before = line.text.slice(0, main.head - line.from).trimEnd();
    const after = line.text.slice(main.head - line.from).trimStart();
    if (!before || !after || after.startsWith("#")) return false;
    const from = line.from + before.length;
    const to = line.to - after.length;
    const broken = brokenStatement(state, from, to);
    if (!broken) return false;

    const range = parentheses ? broken.range : null;
    let column = indentOf(state, line);
    if (smartIndent && range) {
      const first = state.doc.lineAt(range.from);
      column = countColumn(first.text, state.tabSize, range.from - first.from) + 1;
    } else if (smartIndent) column = continuationColumn(state, line, broken.statement);
    const lineBreak = { from, to, insert: (range ? "" : " \\") + state.lineBreak + indentString(state, column) };
    const changes = state.changes(
      range ? [{ from: range.from, insert: "(" }, lineBreak, { from: range.to, insert: ")" }] : lineBreak,
    );
    dispatch(
      state.update({
        changes,
        selection: { anchor: changes.mapPos(to, 1) },
        scrollIntoView: true,
        userEvent: "input",
      }),
    );
    return true;
  };
}
