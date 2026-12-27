/**
 * WebStorm's Split into multiple declarations: `var a, b = 3;` becomes `var a;\nvar b = 3;`, one
 * statement per declarator, keeping the keyword, types, initializers and semicolon style.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { holdsStatements, parsedTo, rewriteIntention, type Rewrite } from "./conditional";
import { COMMENTS, indentAt, type Source } from "./flipIf";

/**
 * Nodes that hold a list of statements. Exported, ambient, labelled and `for` header declarations
 * have another parent and are left alone.
 */
const LISTS = new Set(["Script", "Block", "SwitchBody"]);

const KEYWORDS = new Set(["var", "let", "const"]);

/** Targets that can't stand on their own without the rest of their declaration. */
const PATTERNS = new Set(["ObjectPattern", "ArrayPattern", "Spread"]);

/** Whether `statement` holds an error of the parser. */
function hasError(statement: SyntaxNode): boolean {
  let found = false;
  statement.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

/** The `VariableDeclaration` whose statement holds `pos`, unless the caret is in a comment. */
function declarationAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    let comment = false;
    for (; node && node.name !== "VariableDeclaration"; node = node.parent)
      if (COMMENTS.includes(node.name)) comment = true;
    if (comment) return null;
    if (node && node.from <= pos && pos <= node.to) return node;
  }
  return null;
}

/** The edit that splits the declaration at `pos` into one statement per declarator. */
export function splitDeclaration(state: EditorState, pos: number): Rewrite | null {
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const statement = declarationAt(state, pos);
  const keyword = statement?.firstChild;
  if (!statement || !keyword || !KEYWORDS.has(keyword.name) || statement.getChild("declare")) return null;
  const parent = statement.parent;
  if (!parent || !LISTS.has(parent.name) || !holdsStatements(statement, source)) return null;
  if (!parsedTo(state, statement.to) || hasError(statement)) return null;

  // The keyword, the declarators with the commas between them, and an optional `;`.
  const children: SyntaxNode[] = [];
  for (let child = keyword.nextSibling; child; child = child.nextSibling) children.push(child);
  const last = children.at(-1);
  const semicolon = last !== undefined && last.name === ";" && last.from < last.to;
  if (semicolon) children.pop();
  const segments: SyntaxNode[][] = [[]];
  for (const child of children) {
    if (child.name === ",") segments.push([]);
    else segments.at(-1)!.push(child);
  }
  if (segments.length < 2 || segments.some((segment) => segment.length === 0)) return null;

  for (const segment of segments) {
    // Comments inside an initializer (`let a = /* c */ 1`) are direct children of the declaration
    // too and stay in the segment's text; one at the start of a segment would sit in front of the
    // keyword of the next declaration, or between the keyword and the first name.
    if (COMMENTS.includes(segment[0]!.name)) return null;
    for (const child of segment) {
      if (child.name === "Equals") break;
      if (PATTERNS.has(child.name)) return null;
    }
  }
  // Without a `;`, a bare last declarator at the end of the file is likely still being typed.
  if (!semicolon && !segments.at(-1)!.some((child) => child.name === "Equals") && !state.sliceDoc(statement.to).trim())
    return null;

  const text = segments.map((segment) => source(segment[0]!.from, segment.at(-1)!.to).trimEnd());
  const semi = semicolon ? ";" : "";
  const indent = indentAt(state, statement.from);
  const keywordText = source(keyword.from, keyword.to);
  const firstLine = `${keywordText} ${text[0]}${semi}`;
  const rest = text.slice(1).map((segment) => `\n${indent}${keywordText} ${segment}${semi}`);
  return {
    from: statement.from,
    to: statement.to,
    insert: firstLine + rest.join(""),
    caret: statement.from + firstLine.length + 1 + indent.length,
  };
}

export function splitDeclarationIntentions(view: EditorView): ContributedIntention[] {
  return rewriteIntention(view, "javascript.splitDeclaration", tx`Split into multiple declarations`, splitDeclaration);
}
