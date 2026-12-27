/**
 * WebStorm's Join subsequent variable declarations: `var a = 5; var b = 7;` becomes
 * `var a = 5, b = 7;`, merging the plain declarations that immediately follow the one at the caret.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { holdsStatements, parsedTo, rewriteIntention, type Rewrite } from "./conditional";
import { COMMENTS, type Source } from "./flipIf";

/**
 * Nodes that hold a list of statements. Exported, ambient, labelled and `for` header declarations
 * have another parent and are left alone.
 */
const LISTS = new Set(["Script", "Block", "SwitchBody"]);

const KEYWORDS = new Set(["var", "let", "const"]);

/** Targets that can't join a plain comma-separated list of names. */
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

interface Part {
  keyword: string;
  declarators: string;
  semicolon: boolean;
}

/**
 * The keyword and declarator list of a plain declaration, or null when it can't be merged: a
 * different kind of declaration, an error, destructuring, or a comment that would get lost.
 */
function partOf(statement: SyntaxNode, source: Source): Part | null {
  const keyword = statement.firstChild;
  if (!keyword || !KEYWORDS.has(keyword.name) || statement.getChild("declare")) return null;
  if (hasError(statement)) return null;

  // The declarators with the commas between them, and an optional `;`.
  const children: SyntaxNode[] = [];
  for (let child = keyword.nextSibling; child; child = child.nextSibling) children.push(child);
  const last = children.at(-1);
  const semicolon = last !== undefined && last.name === ";" && last.from < last.to;
  if (semicolon) children.pop();
  if (children.length === 0) return null;
  // A comment between the keyword and the first declarator would be lost.
  if (COMMENTS.includes(children[0]!.name)) return null;

  let initializer = false;
  for (const child of children) {
    if (child.name === ",") initializer = false;
    else if (child.name === "Equals") initializer = true;
    else if (!initializer && PATTERNS.has(child.name)) return null;
  }
  return {
    keyword: source(keyword.from, keyword.to),
    declarators: source(children[0]!.from, children.at(-1)!.to).trim(),
    semicolon,
  };
}

/** The edit that joins the declaration at `pos` with the plain declarations right after it. */
export function joinDeclarations(state: EditorState, pos: number): Rewrite | null {
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const first = declarationAt(state, pos);
  if (!first) return null;
  const parent = first.parent;
  if (!parent || !LISTS.has(parent.name) || !holdsStatements(first, source)) return null;
  const head = partOf(first, source);
  if (!head || !parsedTo(state, first.to)) return null;

  const parts: Part[] = [head];
  let last = first;
  let next = first.nextSibling;
  while (next && next.name === "VariableDeclaration") {
    const part = partOf(next, source);
    if (!part || part.keyword !== head.keyword) break;
    // A comment between two statements is a sibling of its own; only whitespace may separate them.
    if (!/^\s*$/.test(source(last.to, next.from))) break;
    parts.push(part);
    last = next;
    next = next.nextSibling;
  }
  if (parts.length < 2 || !parsedTo(state, last.to)) return null;

  // The last statement's semicolon style wins, so a missing semicolon stays missing and a present
  // one stays present even when the statements mix styles.
  const semi = parts.at(-1)!.semicolon ? ";" : "";
  const insert = `${head.keyword} ${parts.map((part) => part.declarators).join(", ")}${semi}`;
  const end = first.from + insert.length;
  const caret = pos <= first.to ? Math.min(pos, end) : end;
  return { from: first.from, to: last.to, insert, caret };
}

export function joinDeclarationsIntentions(view: EditorView): ContributedIntention[] {
  return rewriteIntention(
    view,
    "javascript.joinDeclarations",
    tx`Join subsequent variable declarations`,
    joinDeclarations,
  );
}
