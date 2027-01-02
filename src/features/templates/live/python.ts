/**
 * Python live-template contexts (`python-statement` / `python-expression`) at a
 * caret. The syntax tree tells comments, strings and enclosing expression
 * containers apart; the line text is checked as well so an abbreviation being
 * typed still has a context while the parser reports an error.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { inCommentOrString } from "../editorContext";
import { PYTHON_EXPRESSION_CONTEXT, PYTHON_STATEMENT_CONTEXT } from "./contexts";

/** Nodes whose contents are an expression even at the start of a continued line. */
const EXPRESSION_CONTAINER =
  /^(?:ArgList|ParamList|ParenthesizedExpression|TupleExpression|ArrayExpression|ArrayComprehensionExpression|DictionaryExpression|DictionaryComprehensionExpression|SetExpression|SetComprehensionExpression|ComprehensionExpression|TypeDef|TypeParamList|Decorator|PatternArgList|ClassPattern|SequencePattern|MappingPattern)$/;

/** A statement header whose colon starts a suite or a simple statement body. */
const STATEMENT_HEADER = /^(?:async\s+)?(?:if|elif|else|for|while|try|except|finally|with|def|class|match|case)\b/;

const TRAILING_WORD = /[\p{L}\p{N}_$]+$/u;

function expressionContainer(state: EditorState, pos: number, lineFrom: number): boolean {
  const tree = syntaxTree(state);
  if (!tree.length) return false;
  let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(pos, -1);
  for (; node; node = node.parent) {
    // Without a node at the caret `resolveInner` can land on the previous token.
    if (node.to < pos) continue;
    if (node.type.isError) {
      if (node.from < lineFrom) return true;
      continue;
    }
    if (EXPRESSION_CONTAINER.test(node.name)) return true;
    // A backslash continuation keeps the previous line's expression around the caret.
    if (node.from < lineFrom && /(?:Expression|VariableName|Number|String|Boolean|None|Ellipsis)$/.test(node.name))
      return true;
  }
  return false;
}

function continuedLine(state: EditorState, lineNumber: number): boolean {
  if (lineNumber <= 1) return false;
  const previous = state.doc.line(lineNumber - 1);
  return /\\$/.test(previous.text) && !inCommentOrString(state, previous.to);
}

/** `python-statement` at a statement position, `python-expression` where an expression belongs. */
export function pythonTemplateContexts(state: EditorState, pos: number, inComment?: boolean): string[] {
  if (inComment ?? inCommentOrString(state, pos)) return [];
  const line = state.doc.lineAt(pos);
  const before = state.sliceDoc(line.from, pos);
  const word = TRAILING_WORD.exec(before)?.[0] ?? "";
  const wordStart = pos - word.length;
  const prefix = state.sliceDoc(line.from, wordStart).trimEnd();
  const expression = PYTHON_EXPRESSION_CONTEXT;
  const statement = PYTHON_STATEMENT_CONTEXT;

  if (continuedLine(state, line.number) || expressionContainer(state, pos, line.from)) return [expression];

  const trimmed = prefix.trimStart();
  // `if x: abbr`, `def f(): abbr` and `x = 1; abbr` start a statement on the same line.
  if (trimmed.endsWith(";") || (trimmed.endsWith(":") && STATEMENT_HEADER.test(trimmed))) return [statement];
  // A line with only indentation before the abbreviation is a statement position.
  if (trimmed === "") return [statement];
  return [expression];
}
