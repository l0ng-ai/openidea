/** PyCharm's "Insert documentation string stub" intention on a Python function name. */
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { pythonDocstringLines } from "@/editor/core/cm/docComment";
import { editorPrefs } from "@/platform/editorSettings";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { pythonSyntax } from "./syntax";

interface FunctionTarget {
  owner: SyntaxNode;
  body: SyntaxNode;
  firstStatement: SyntaxNode | null;
}

/** The first statement in a function body, with leading comments skipped. */
function firstBodyStatement(body: SyntaxNode): SyntaxNode | null {
  for (let node = body.firstChild?.nextSibling; node; node = node.nextSibling) if (node.name !== "Comment") return node;
  return null;
}

/** Whether an expression is a string literal (including parentheses and implicit concatenation). */
export function stringExpression(node: SyntaxNode, text: Text): boolean {
  if (node.name === "String") {
    const prefix = /^[A-Za-z]*(?=["'])/.exec(text.sliceString(node.from, node.to))?.[0] ?? "";
    // Bytes and template strings are expressions, but not Python docstrings.
    return /^(?:r|u|ru|ur)?$/i.test(prefix);
  }
  const parts: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) if (child.name !== "Comment") parts.push(child);
  if (node.name === "ContinuedString") return parts.length > 0 && parts.every((part) => stringExpression(part, text));
  if (node.name === "ParenthesizedExpression") {
    const expressions = parts.filter((child) => child.name !== "(" && child.name !== ")");
    return expressions.length === 1 && stringExpression(expressions[0]!, text);
  }
  return false;
}

/** The `FunctionDefinition` whose `VariableName` contains `head`, if any. */
function functionNamedAt(node: SyntaxNode | null, head: number): SyntaxNode | null {
  for (; node; node = node.parent) {
    if (node.name !== "FunctionDefinition") continue;
    const name = node.getChild("VariableName");
    return name && head >= name.from && head <= name.to ? node : null;
  }
  return null;
}

/** The function whose name contains `head`, unless its first statement is already a docstring. */
function functionAt(view: EditorView, head: number): FunctionTarget | null {
  const state = view.state;
  const doc = docOf(view);
  if (doc?.uiMode !== "Python" || doc.readOnly || state.readOnly) return null;
  // Most lookups aren't on a function name, so check around it before parsing the rest.
  const nearby = ensureSyntaxTree(state, Math.min(state.doc.length, head + 1), 50) ?? syntaxTree(state);
  if (!functionNamedAt(nearby.resolveInner(head, -1), head)) return null;
  const tree = pythonSyntax(state);
  for (let node: SyntaxNode | null = tree.resolveInner(head, -1); node; node = node.parent) {
    if (node.name !== "FunctionDefinition") continue;
    const name = node.getChild("VariableName");
    const body = node.getChild("Body");
    if (!name || !body || head < name.from || head > name.to) return null;
    const firstStatement = firstBodyStatement(body);
    if (
      firstStatement?.name === "ExpressionStatement" &&
      firstStatement.firstChild &&
      stringExpression(firstStatement.firstChild, state.doc)
    )
      return null;
    return { owner: node, body, firstStatement };
  }
  return null;
}

/** Keep the body's existing indentation, or add one editor indent unit to the definition's own. */
function docstringIndent(view: EditorView, target: FunctionTarget): string {
  const state = view.state;
  const definitionLine = state.doc.lineAt(target.owner.from);
  const base = /^[ \t]*/.exec(definitionLine.text)![0];
  const first = target.firstStatement;
  if (first) {
    const line = state.doc.lineAt(first.from);
    if (line.number > state.doc.lineAt(target.body.from).number) {
      const existing = /^[ \t]*/.exec(line.text)![0];
      if (existing.length > base.length && existing.startsWith(base)) return existing;
    }
  }
  return base + (state.facet(indentUnit) || "    ");
}

/** Inserts a docstring stub into the function whose name contains `head`. */
export function insertPythonDocstring(view: EditorView, head: number): void {
  // Re-resolve after the popup was opened: a stale action must not edit a different function.
  const target = functionAt(view, head);
  if (!target) return;
  const state = view.state;
  const indent = docstringIndent(view, target);
  const lines = [
    indent + '"""',
    ...pythonDocstringLines(
      state.doc.toString(),
      target.owner,
      editorPrefs().docstringFormat,
      indent,
      '"""',
      editorPrefs().docstringTypePlaceholders,
    ),
  ];
  const stub = lines.join(state.lineBreak);
  const headerLine = state.doc.lineAt(target.body.from);
  const first = target.firstStatement;
  const inline = first && state.doc.lineAt(first.from).number === headerLine.number;
  const br = state.lineBreak;
  const from = inline ? headerLine.from + target.body.from - headerLine.from + 1 : headerLine.to;
  const tail = inline ? headerLine.text.slice(target.body.from - headerLine.from + 1).trimStart() : "";
  const insert = `${br}${stub}${inline ? `${br}${indent}${tail}` : ""}`;
  view.dispatch({
    changes: { from, to: inline ? headerLine.to : from, insert },
    selection: { anchor: from + br.length + lines[0]!.length + br.length + lines[1]!.length },
    userEvent: "input",
    scrollIntoView: true,
  });
}

/** The local intention, available with the caret on a function name and no language server required. */
export function pythonDocstringIntentions(view: EditorView): ContributedIntention[] {
  const { empty, head } = view.state.selection.main;
  if (!empty || !functionAt(view, head)) return [];
  return [
    {
      id: "python.insertDocstring",
      label: tx`Insert a documentation string stub`,
      icon: "bulb",
      run: () => {
        const selection = view.state.selection.main;
        if (selection.empty) insertPythonDocstring(view, selection.head);
      },
    },
  ];
}
