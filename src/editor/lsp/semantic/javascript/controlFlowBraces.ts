/**
 * WebStorm's Add braces and Remove braces intentions for the bodies of `if`, `else`, `for`,
 * `while` and `do` statements.
 */
import { indentUnit, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { parsedTo, rewriteIntention, type Rewrite } from "./conditional";
import { COMMENTS, endsStatement, indentAt, insideString, reindented, type Source } from "./flipIf";

type Name = "if" | "else" | "for" | "while" | "do";

/** The branch of a control-flow statement the caret is on, with its body. */
interface Branch {
  statement: SyntaxNode;
  name: Name;
  /** The keyword whose line indentation the braces follow: `if`, `else`, `for`, `while` or `do`. */
  keyword: SyntaxNode;
  /** The end of the header in front of the body. */
  headerEnd: number;
  body: SyntaxNode;
}

interface Found {
  name: Name;
  edit: Rewrite;
}

interface MapRange {
  origFrom: number;
  origTo: number;
  newFrom: number;
}

const CONTROL_FLOW = new Set(["IfStatement", "ForStatement", "WhileStatement", "DoStatement"]);
const CHAINING = new Set(["ForStatement", "WhileStatement", "LabeledStatement", "WithStatement"]);
const ENDING_BLOCK = new Set(["Block", "SwitchStatement", "TryStatement", "FunctionDeclaration", "ClassDeclaration"]);

function nextNonComment(node: SyntaxNode | null): SyntaxNode | null {
  let next = node?.nextSibling ?? null;
  while (next && COMMENTS.includes(next.name)) next = next.nextSibling;
  return next;
}

function previousNonComment(node: SyntaxNode | null): SyntaxNode | null {
  let previous = node?.prevSibling ?? null;
  while (previous && COMMENTS.includes(previous.name)) previous = previous.prevSibling;
  return previous;
}

function lastNonComment(node: SyntaxNode): SyntaxNode | null {
  let last = node.lastChild;
  while (last && COMMENTS.includes(last.name)) last = last.prevSibling;
  return last;
}

function commentsBetween(node: SyntaxNode, from: number, to: number): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling)
    if (COMMENTS.includes(child.name) && child.from >= from && child.to <= to) out.push(child);
  return out;
}

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

/** Whether `pos` is in a comment, which doesn't belong to the statement it sits in. */
function inComment(state: EditorState, pos: number): boolean {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent)
      if (COMMENTS.includes(node.name) && node.from <= pos && pos <= node.to) return true;
  }
  return false;
}

/** The innermost control-flow statement containing `pos`. */
function controlFlowAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  const found: SyntaxNode[] = [];
  const seen = new Set<string>();
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (!CONTROL_FLOW.has(node.name) || pos < node.from || pos > node.to) continue;
      const key = `${node.from}:${node.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(node);
    }
  }
  found.sort((a, b) => {
    // At the boundary between two statements the caret belongs to the one starting there.
    const startA = a.from === pos ? 0 : 1;
    const startB = b.from === pos ? 0 : 1;
    if (startA !== startB) return startA - startB;
    return a.to - a.from - (b.to - b.from);
  });
  return found[0] ?? null;
}

function branchAt(state: EditorState, pos: number): Branch | null {
  if (inComment(state, pos)) return null;
  const node = controlFlowAt(state, pos);
  if (!node) return null;
  if (node.name === "IfStatement") {
    const keyword = node.getChild("if");
    const condition = node.getChild("ParenthesizedExpression");
    if (!keyword || !condition) return null;
    const elseKeyword = node.getChild("else");
    if (elseKeyword && pos >= elseKeyword.from) {
      const body = nextNonComment(elseKeyword);
      if (!body || body.from < elseKeyword.to) return null;
      return { statement: node, name: "else", keyword: elseKeyword, headerEnd: elseKeyword.to, body };
    }
    const body = nextNonComment(condition);
    if (!body || body.from < condition.to) return null;
    return { statement: node, name: "if", keyword, headerEnd: condition.to, body };
  }
  if (node.name === "ForStatement") {
    const keyword = node.getChild("for");
    const spec = node.getChild("ForSpec") ?? node.getChild("ForInSpec") ?? node.getChild("ForOfSpec");
    const body = lastNonComment(node);
    if (!keyword || !spec || !body || body.from < spec.to) return null;
    return { statement: node, name: "for", keyword, headerEnd: spec.to, body };
  }
  if (node.name === "WhileStatement") {
    const keyword = node.getChild("while");
    const condition = node.getChild("ParenthesizedExpression");
    const body = lastNonComment(node);
    if (!keyword || !condition || !body || body.from < condition.to) return null;
    return { statement: node, name: "while", keyword, headerEnd: condition.to, body };
  }
  if (node.name === "DoStatement") {
    const keyword = node.getChild("do");
    const whileKeyword = node.getChild("while");
    const body = previousNonComment(whileKeyword);
    if (!keyword || !whileKeyword || !body || body.from < keyword.to) return null;
    return { statement: node, name: "do", keyword, headerEnd: keyword.to, body };
  }
  return null;
}

function isDeclaration(node: SyntaxNode): boolean {
  if (node.name.endsWith("Declaration")) return true;
  if (node.name === "LabeledStatement") {
    const body = lastNonComment(node);
    return !!body && isDeclaration(body);
  }
  return false;
}

/** Whether a following `else` would bind to an `if` that ends `node`. */
function absorbsElse(node: SyntaxNode): boolean {
  if (node.name === "IfStatement") {
    const elseKeyword = node.getChild("else");
    if (!elseKeyword) return true;
    const alternative = nextNonComment(elseKeyword);
    return !!alternative && alternative.name === "IfStatement" && absorbsElse(alternative);
  }
  if (CHAINING.has(node.name)) {
    const body = lastNonComment(node);
    return !!body && absorbsElse(body);
  }
  return false;
}

/** Whether unwrapping `block` would let an `else` outside it bind to `single`. */
function wouldRebindElse(block: SyntaxNode, single: SyntaxNode): boolean {
  if (!absorbsElse(single)) return false;
  let child = block;
  let parent = child.parent;
  while (parent) {
    if (parent.name === "IfStatement") {
      const elseKeyword = parent.getChild("else");
      if (elseKeyword && child.from < elseKeyword.from) return true;
    } else if (!CHAINING.has(parent.name)) {
      return false;
    }
    child = parent;
    parent = parent.parent;
  }
  return false;
}

/** The last statement reached from `statement` by following `if`/loop bodies. */
function tailStatement(statement: SyntaxNode): SyntaxNode {
  let last = statement;
  for (;;) {
    if (last.name === "IfStatement") {
      const elseKeyword = last.getChild("else");
      const next = elseKeyword ? nextNonComment(elseKeyword) : lastNonComment(last);
      if (!next) return last;
      last = next;
    } else if (CHAINING.has(last.name)) {
      const body = lastNonComment(last);
      if (!body) return last;
      last = body;
    } else {
      return last;
    }
  }
}

function endsSafely(statement: SyntaxNode, source: Source): boolean {
  const end = source(statement.to - 1, statement.to);
  if (end === ";") return true;
  return end === "}" && ENDING_BLOCK.has(statement.name);
}

/** Whether a removed statement needs a `;` to keep its end and `after` separate. */
function needsSemicolon(statement: SyntaxNode, source: Source, after: string): boolean {
  return !endsSafely(tailStatement(statement), source) && !endsStatement(after);
}

function mappedCaret(pos: number, from: number, to: number, insert: string, map?: MapRange): number {
  if (map && pos >= map.origFrom && pos <= map.origTo) return map.newFrom + (pos - map.origFrom);
  if (pos <= from) return pos;
  if (pos >= to) return pos + insert.length - (to - from);
  return map ? map.newFrom : from;
}

function addBracesAt(state: EditorState, pos: number): Found | null {
  const branch = branchAt(state, pos);
  if (!branch) return null;
  const { statement, name, keyword, headerEnd, body } = branch;
  if (body.name === "Block" || (name === "else" && body.name === "IfStatement")) return null;
  if (!parsedTo(state, statement.to) || hasError(statement)) return null;
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const comments = commentsBetween(statement, headerEnd, body.from);
  const gap = source(headerEnd, body.from);
  const bodyText = source(body.from, body.to);
  const inline = !gap.includes("\n") && !bodyText.includes("\n");
  if (inline) {
    const commentText = comments.map((comment) => source(comment.from, comment.to)).join(" ");
    const content = commentText ? `${commentText} ${bodyText}` : bodyText;
    const insert = ` { ${content} }`;
    const bodyOffset = 3 + (commentText ? commentText.length + 1 : 0);
    const caret = mappedCaret(pos, headerEnd, body.to, insert, {
      origFrom: body.from,
      origTo: body.to,
      newFrom: headerEnd + bodyOffset,
    });
    return { name, edit: { from: headerEnd, to: body.to, insert, caret } };
  }
  const unit = state.facet(indentUnit);
  const outer = indentAt(state, keyword.from);
  const headerLine = state.doc.lineAt(headerEnd);
  const bodyLine = state.doc.lineAt(body.from);
  const bodyOnHeaderLine = bodyLine.number === headerLine.number;
  const existing = indentAt(state, body.from);
  const inner =
    !bodyOnHeaderLine && existing.length > outer.length && existing.startsWith(outer) ? existing : outer + unit;
  if (bodyOnHeaderLine) {
    const commentText = comments.map((comment) => source(comment.from, comment.to)).join(" ");
    const headerPart = commentText ? ` ${commentText}` : "";
    const text = reindented(state, body, existing, inner);
    const insert = ` {${headerPart} ${text}\n${outer}}`;
    const bodyOffset = 2 + headerPart.length + 1;
    const caret = mappedCaret(pos, headerEnd, body.to, insert, {
      origFrom: body.from,
      origTo: Math.min(body.to, bodyLine.to),
      newFrom: headerEnd + bodyOffset,
    });
    return { name, edit: { from: headerEnd, to: body.to, insert, caret } };
  }
  const tail = source(headerEnd, headerLine.to).trimEnd();
  const headerPart = tail.trim() ? (tail.startsWith(" ") ? tail : ` ${tail.trimStart()}`) : "";
  const inString = insideString(body);
  const bodyStart = bodyLine.number;
  const last = state.doc.lineAt(body.to).number;
  let lines = "";
  let bodyOffset = -1;
  for (let n = headerLine.number + 1; n <= last; n++) {
    const line = state.doc.line(n);
    const part = state.sliceDoc(line.from, Math.min(line.to, body.to));
    let out = part;
    let column = -1;
    if (!part.trim() || (n > bodyStart && inString(line.from))) {
      out = part;
    } else if (part.startsWith(existing)) {
      out = inner + part.slice(existing.length);
      if (n === bodyStart) column = inner.length + (body.from - line.from - existing.length);
    } else if (n <= bodyStart) {
      out = inner + part.trimStart();
      if (n === bodyStart) {
        const leading = part.length - part.trimStart().length;
        column = inner.length + (body.from - line.from - leading);
      }
    }
    if (n === bodyStart && column >= 0) bodyOffset = 2 + headerPart.length + lines.length + 1 + column;
    lines += `\n${out}`;
  }
  const insert = ` {${headerPart}${lines}\n${outer}}`;
  const caret = mappedCaret(pos, headerEnd, body.to, insert, {
    origFrom: body.from,
    origTo: Math.min(body.to, bodyLine.to),
    newFrom: headerEnd + (bodyOffset >= 0 ? bodyOffset : 2 + headerPart.length),
  });
  return { name, edit: { from: headerEnd, to: body.to, insert, caret } };
}

function removeBracesAt(state: EditorState, pos: number): Found | null {
  const branch = branchAt(state, pos);
  if (!branch) return null;
  const { statement, name, keyword, headerEnd, body } = branch;
  if (body.name !== "Block") return null;
  if (!parsedTo(state, statement.to) || hasError(statement)) return null;
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const statements: SyntaxNode[] = [];
  for (let child = body.firstChild; child; child = child.nextSibling) {
    if (child.name === "{" || child.name === "}") continue;
    if (COMMENTS.includes(child.name)) return null;
    statements.push(child);
  }
  if (statements.length !== 1) return null;
  const single = statements[0]!;
  if (isDeclaration(single)) return null;
  if (name === "else" && single.name === "IfStatement") return null;
  if (commentsBetween(statement, headerEnd, body.from).length) return null;
  if (wouldRebindElse(body, single)) return null;
  const unit = state.facet(indentUnit);
  const outer = indentAt(state, keyword.from);
  const text = source(single.from, single.to);
  const multiline = source(body.from, body.to).includes("\n");
  let next: SyntaxNode | null = null;
  if (name === "if") next = statement.getChild("else");
  else if (name === "do") next = statement.getChild("while");
  if (!multiline) {
    const gap = source(headerEnd, body.from);
    const prefix = gap ? "" : " ";
    const after = source(body.to, Math.min(state.doc.length, body.to + 200));
    const semicolon = needsSemicolon(single, source, after) ? ";" : "";
    const insert = prefix + text + semicolon;
    const caret = mappedCaret(pos, body.from, body.to, insert, {
      origFrom: single.from,
      origTo: single.to,
      newFrom: body.from + prefix.length,
    });
    return { name, edit: { from: body.from, to: body.to, insert, caret } };
  }
  const existing = indentAt(state, single.from);
  const inner = existing.length > outer.length && existing.startsWith(outer) ? existing : outer + unit;
  const bodyText = reindented(state, single, existing, inner);
  const gapToNext = next ? source(body.to, next.from) : "";
  const commentsToNext = next ? commentsBetween(statement, body.to, next.from).length > 0 : false;
  const jumps = next && !gapToNext.includes("\n") && !commentsToNext ? next : null;
  const afterFrom = jumps ? jumps.from : body.to;
  const after = source(afterFrom, Math.min(state.doc.length, afterFrom + 200));
  const semicolon = needsSemicolon(single, source, jumps ? `\n${after}` : after) ? ";" : "";
  const to = jumps ? jumps.from : body.to;
  const insert = jumps ? `\n${inner}${bodyText}${semicolon}\n${outer}` : `\n${inner}${bodyText}${semicolon}`;
  const caret = mappedCaret(pos, headerEnd, to, insert, {
    origFrom: single.from,
    origTo: Math.min(single.to, state.doc.lineAt(single.from).to),
    newFrom: headerEnd + 1 + inner.length,
  });
  return { name, edit: { from: headerEnd, to, insert, caret } };
}

type Kind = "add" | "remove";

function bracesAt(state: EditorState, pos: number, kind: Kind): Found | null {
  return kind === "add" ? addBracesAt(state, pos) : removeBracesAt(state, pos);
}

function bracesIntentions(view: EditorView, kind: Kind): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = bracesAt(state, state.selection.main.head, kind);
  if (!found) return [];
  const name = found.name;
  const label = kind === "add" ? tx`Add braces to '${name}' statement` : tx`Remove braces from '${name}' statement`;
  const id = `javascript.${kind}Braces`;
  return rewriteIntention(view, id, label, (s, p) => bracesAt(s, p, kind)?.edit ?? null);
}

export function controlFlowBracesIntentions(view: EditorView): ContributedIntention[] {
  return [...bracesIntentions(view, "add"), ...bracesIntentions(view, "remove")];
}
