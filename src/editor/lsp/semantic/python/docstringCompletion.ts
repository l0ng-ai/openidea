/**
 * PyCharm-style completion inside Python docstrings: the field tags of the configured
 * reStructuredText / Epytext format and the section headers of the Google / NumPy format
 * (Settings › Python › Docstrings). Only the first string expression of a module, class or
 * function is a docstring; ordinary strings, comments, bytes and f-strings are left alone.
 */
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension, type Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import { editorPrefs } from "@/platform/editorSettings";
import { stringExpression } from "./docstring";
import { pythonSyntax } from "./syntax";

function stringNodeAt(tree: Tree, pos: number): SyntaxNode | null {
  let node: SyntaxNode | null = tree.resolveInner(pos, -1);
  while (node && node.name !== "String") node = node.parent;
  return node;
}

/** Whether the caret at `pos` is inside a docstring's content (not its quotes). */
function inDocstring(state: EditorState, pos: number): boolean {
  const target = Math.min(state.doc.length, state.doc.lineAt(pos).to + 1);
  const current = syntaxTree(state);
  let tree = current.length >= target ? current : (ensureSyntaxTree(state, target, 50) ?? current);
  let node = stringNodeAt(tree, pos);
  if (!node) return false;
  let expression = docstringExpression(node, state.doc);
  if (!expression) return false;
  // A partial tree closes ContinuedString/ParenthesizedExpression at the frontier; only
  // the full tree can tell whether a later part or operator makes this not a docstring.
  if (expression.name !== "String" && tree.length < state.doc.length) {
    tree = pythonSyntax(state);
    node = stringNodeAt(tree, pos);
    if (!node) return false;
    expression = docstringExpression(node, state.doc);
    if (!expression) return false;
  }
  const opening = /^[A-Za-z]{0,2}("""|'''|"|')/.exec(
    state.doc.sliceString(node.from, Math.min(node.to, node.from + 5)),
  );
  if (!opening) return false;
  const quote = opening[1]!;
  const contentStart = node.from + opening[0].length;
  const closed =
    node.to - node.from >= opening[0].length + quote.length &&
    state.doc.sliceString(node.to - quote.length, node.to) === quote;
  const contentEnd = closed ? node.to - quote.length : node.to;
  if (pos < contentStart) return false;
  if (closed) {
    if (pos >= contentEnd) return false;
    const line = state.doc.lineAt(pos);
    // The indentation before the closing quotes is part of the literal, but not a line to complete on.
    if (contentEnd <= line.to && /^[ \t]*$/.test(state.sliceDoc(pos, contentEnd))) return false;
  } else if (pos > contentEnd) {
    return false;
  }
  return true;
}

/** Whether `node` is the first statement of a module, class or function body. */
function isFirstStatement(node: SyntaxNode): boolean {
  const statement = node.parent;
  const body = statement?.parent;
  if (statement?.name !== "ExpressionStatement" || !body) return false;
  const owner =
    body.name === "Script"
      ? body
      : body.name === "Body" && (body.parent?.name === "FunctionDefinition" || body.parent?.name === "ClassDefinition")
        ? body.parent
        : null;
  if (!owner) return false;
  let first = body.firstChild;
  while (first && (first.name === ":" || first.name === "Comment")) first = first.nextSibling;
  return first?.from === statement.from;
}

/** The expression a string literal belongs to when it is a docstring string, or null. */
function docstringExpression(node: SyntaxNode, doc: Text): SyntaxNode | null {
  let expression: SyntaxNode = node;
  while (
    expression.parent &&
    (expression.parent.name === "ContinuedString" || expression.parent.name === "ParenthesizedExpression")
  )
    expression = expression.parent;
  const statement = expression.parent;
  const first = statement?.firstChild;
  if (
    statement?.name !== "ExpressionStatement" ||
    !first ||
    first.from !== expression.from ||
    first.to !== expression.to
  )
    return null;
  if (!stringExpression(expression, doc) || !isFirstStatement(expression)) return null;
  return expression;
}

const REST_TAGS = [
  ":param",
  ":type",
  ":return:",
  ":rtype:",
  ":raises",
  ":var",
  ":ivar",
  ":cvar",
  ":keyword",
  ":meta",
] as const;

const EPYTEXT_TAGS = [
  "@param",
  "@type",
  "@return:",
  "@rtype:",
  "@raise",
  "@ivar",
  "@cvar",
  "@var",
  "@keyword",
] as const;

const GOOGLE_SECTIONS = [
  "Args:",
  "Arguments:",
  "Keyword Args:",
  "Attributes:",
  "Returns:",
  "Yields:",
  "Raises:",
  "Warns:",
  "Examples:",
  "Notes:",
  "See Also:",
] as const;

const NUMPY_SECTIONS = [
  "Parameters",
  "Other Parameters",
  "Attributes",
  "Returns",
  "Yields",
  "Raises",
  "Warns",
  "Notes",
  "See Also",
  "Examples",
  "Warnings",
] as const;

/** The indentation before `from`, when `from` is where a line's section word starts. */
function lineIndent(state: EditorState, from: number): string {
  const line = state.doc.lineAt(from);
  const before = state.sliceDoc(line.from, from);
  return /^[ \t]*$/.test(before) ? before : /^[ \t]*/.exec(line.text)![0];
}

function dispatchCompletion(view: EditorView, from: number, to: number, text: string): void {
  view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor: from + text.length },
    userEvent: "input.complete",
  });
}

/** A completion source for Python docstring tags and sections. */
export function pythonDocstringCompletion(ctx: CompletionContext): CompletionResult | null {
  const format = editorPrefs().docstringFormat;
  if (format === "plain") return null;
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);

  if (format === "rest" || format === "epytext") {
    const marker = format === "rest" ? ":" : "@";
    const match = /^([ \t]*)([:@][\w]*:?)$/.exec(before);
    if (!match || !match[2]!.startsWith(marker)) return null;
    const typed = match[2]!;
    const tags = (format === "rest" ? REST_TAGS : EPYTEXT_TAGS).filter((tag) => tag.startsWith(typed));
    if (!tags.length || !inDocstring(ctx.state, ctx.pos)) return null;
    const from = line.from + match[1]!.length;
    return {
      from,
      validFor: format === "rest" ? /^:[\w]*:?$/ : /^@[\w]*:?$/,
      options: tags.map((tag) => ({
        label: tag,
        type: "keyword",
        apply: (view: EditorView, completion: Completion, start: number, end: number) =>
          dispatchCompletion(view, start, end, `${completion.label} `),
      })),
    };
  }

  const sections: readonly string[] = format === "google" ? GOOGLE_SECTIONS : NUMPY_SECTIONS;
  const indent = /^[ \t]*/.exec(before)?.[0] ?? "";
  const typed = before.slice(indent.length);
  if (typed && !/^[A-Za-z][A-Za-z ]*$/.test(typed)) return null;
  // Typing indentation alone must not open the list; the sections are offered on request.
  if (!typed && !ctx.explicit) return null;
  const lower = typed.toLowerCase();
  const matching = sections.filter((section) => !lower || section.toLowerCase().startsWith(lower));
  if (!matching.length || !inDocstring(ctx.state, ctx.pos)) return null;
  const from = line.from + indent.length;
  return {
    from,
    validFor: /^[A-Za-z ]*$/,
    options: matching.map((section) => ({
      label: section,
      type: "keyword",
      apply: (view: EditorView, completion: Completion, start: number, end: number) => {
        const state = view.state;
        const at = lineIndent(state, start);
        const unit = state.facet(indentUnit) || "    ";
        const text =
          format === "google"
            ? `${completion.label}\n${at}${unit}`
            : `${completion.label}\n${at}${"-".repeat(completion.label.length)}\n${at}`;
        dispatchCompletion(view, start, end, text);
      },
    })),
  };
}

export function pythonDocstringCompletionExtension(): Extension {
  return EditorState.languageData.of(() => [{ openideaCompletion: pythonDocstringCompletion }]);
}
