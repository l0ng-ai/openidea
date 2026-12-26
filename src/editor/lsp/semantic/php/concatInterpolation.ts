/**
 * PhpStorm's two string interpolation intentions:
 *
 * - "Convert concatenation to string interpolation" turns a `.` chain of string literals
 *   and simple variables (`'Hello ' . $name`) into a double-quoted interpolated string,
 *   escaping its literal parts and bracing variables where simple syntax would change the
 *   value (before identifier characters, `[`, `->`, `?->`, or after `{`). All-literal
 *   chains are joined too. Only top-level, single-line, comment-free chains are converted;
 *   calls, numbers, constants, property or array accesses, interpolated string operands,
 *   other operators, parentheses and heredoc/nowdoc are left alone.
 * - "Convert string interpolation to concatenation" turns a double-quoted string with simple
 *   interpolations (`"Hello $name"`, `"a{$b}c"`, `"${a}b"`) into a `.` chain of single-quoted
 *   literals and `$variable`s. Complex interpolation, property/array interpolation, heredoc
 *   and nowdoc, strings without interpolation, a lone interpolation (`"$a"`, whose result
 *   type would change), literal parts with escapes other than `\\`, `\"` and `\$`, and
 *   contexts where a lower-precedence `.` would regroup are left alone. Literal parts are
 *   single-quoted and re-escaped so the runtime string value stays the same.
 */
import { language, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { type Char, quotedString, singleQuotedChars, spelled, startsEscape, startsVariable } from "./replaceQuotes";

const MAX_OPERANDS = 100;

const SAFE_CONCAT_PARENTS = new Set([
  "ParenthesizedExpression",
  "ExpressionStatement",
  "ReturnStatement",
  "EchoStatement",
  "ThrowExpression",
  "IncludeExpression",
  "RequireExpression",
  "PrintIntrinsic",
  "YieldExpression",
  "ConditionalExpression",
  "AssignmentExpression",
  "ArgList",
  "NamedArgument",
  "ArrayExpression",
  "ValueList",
  "Pair",
  "MatchArm",
  "ForSpec",
  "SequenceExpression",
  "CaseStatement",
  "UnsetStatement",
  "PropertyHook",
  "ArrowFunction",
  "DynamicVariable",
  "DynamicMemberName",
  "VariableDeclarator",
  "Parameter",
  "PropertyParameter",
]);

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function hasCommentOrError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name, type }) => {
    if (type.isError || name.endsWith("Comment")) found = true;
  });
  return found;
}

/** Strings nested in an interpolation are already inside another string's quotes. */
function insideInterpolation(node: SyntaxNode): boolean {
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.name === "Interpolation") return true;
  }
  return false;
}

function nameStart(c: string | undefined): boolean {
  if (!c) return false;
  return (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_" || c.charCodeAt(0) >= 0x80;
}

function nameContinue(c: string | undefined): boolean {
  return nameStart(c) || (!!c && c >= "0" && c <= "9");
}

function isVariableName(text: string): boolean {
  if (text[0] !== "$" || !nameStart(text[1])) return false;
  for (let i = 2; i < text.length; i++) if (!nameContinue(text[i])) return false;
  return true;
}

type Piece = { kind: "text"; value: string } | { kind: "var"; value: string };

type LiteralPiece = { kind: "text"; chars: Char[] } | { kind: "var"; value: string };

/** A `BinaryExpression` that is a direct `.` concatenation with exactly its three operands. */
function concatParts(node: SyntaxNode): [SyntaxNode, SyntaxNode, SyntaxNode] | null {
  if (node.name !== "BinaryExpression") return null;
  const parts = childrenOf(node);
  if (parts.length !== 3 || parts[1]!.name !== "ConcatOp") return null;
  return [parts[0]!, parts[1]!, parts[2]!];
}

function isConcatExpression(node: SyntaxNode): boolean {
  if (node.name !== "BinaryExpression") return false;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "ConcatOp") return true;
  }
  return false;
}

/** The outermost `.` chain around `pos`, provided it is a plain binary chain. */
function concatChainAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  const php = state.facet(language);
  for (const side of [1, -1] as const) {
    if (!php?.isActiveAt(state, pos, side)) continue;
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    while (node && !isConcatExpression(node)) node = node.parent;
    if (!node) continue;
    while (node.parent && isConcatExpression(node.parent)) node = node.parent;
    if (pos >= node.from && pos <= node.to) return node;
  }
  return null;
}

/** Left-associative `.` chain flattened to its operands, outermost left first. */
function flattenConcat(state: EditorState, chain: SyntaxNode): SyntaxNode[] | null {
  const operands: SyntaxNode[] = [];
  let current = chain;
  for (;;) {
    const parts = concatParts(current);
    if (!parts) return null;
    const [left, op, right] = parts;
    const gapBefore = state.sliceDoc(left.to, op.from);
    const gapAfter = state.sliceDoc(op.to, right.from);
    if (!/^\s*$/.test(gapBefore) || !/^\s*$/.test(gapAfter)) return null;
    operands.push(right);
    if (operands.length > MAX_OPERANDS) return null;
    if (left.name === "BinaryExpression" && isConcatExpression(left)) {
      current = left;
      continue;
    }
    operands.push(left);
    break;
  }
  operands.reverse();
  return operands.length >= 2 && operands.length <= MAX_OPERANDS ? operands : null;
}

/** The literal text of a quoted string operand rewritten for a double-quoted string. */
function literalText(quote: "'" | '"', body: string): string | null {
  if (quote === "'") {
    const chars = singleQuotedChars(body);
    if (!chars) return null;
    return chars.map((_, k) => spelled(chars, k, '"')).join("");
  }
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    const next = body[i + 1];
    if (c === "\\") {
      if (next === undefined) return null;
      out += c + next;
      i++;
      continue;
    }
    if ((c === "$" && startsVariable(next)) || (c === "{" && next === "$")) return null;
    if (c === '"') out += '\\"';
    else if (c === "$") out += "\\$";
    else out += c;
  }
  return out;
}

/** Text ending in an octal, hexadecimal or Unicode escape that more characters would continue. */
const OPEN_ESCAPE = /(?:^|[^\\])(?:\\\\)*\\(?:[0-7]{1,2}|x[0-9A-Fa-f]?|u(?:\{[0-9A-Fa-f]*)?)$/;

/**
 * A double-quoted interpolated string for the pieces, bracing variables where simple syntax would
 * misread, or null when joining two literals would make a longer escape (`"\1" . '2'`).
 */
function renderInterpolation(pieces: readonly Piece[]): string | null {
  const merged: Piece[] = [];
  for (const piece of pieces) {
    const last = merged[merged.length - 1];
    if (piece.kind === "text" && last && last.kind === "text") {
      if (OPEN_ESCAPE.test(last.value) && /^[0-9A-Fa-f{}]/.test(piece.value)) return null;
      last.value += piece.value;
    } else merged.push(piece.kind === "text" ? { kind: "text", value: piece.value } : piece);
  }
  let out = '"';
  for (let i = 0; i < merged.length; i++) {
    const piece = merged[i]!;
    if (piece.kind === "text") {
      out += piece.value;
      continue;
    }
    const next = merged[i + 1];
    const previous = out[out.length - 1];
    let simple = previous !== "{";
    if (next?.kind === "text") {
      const first = next.value[0];
      if (nameContinue(first) || first === "[" || next.value.startsWith("->") || next.value.startsWith("?->"))
        simple = false;
    }
    out += simple ? piece.value : `{${piece.value}}`;
  }
  return `${out}"`;
}

/** Edits turning the `.` concatenation chain at `pos` into a double-quoted string, or null. */
export function concatenationToInterpolationChanges(state: EditorState, pos: number): ChangeSpec[] | null {
  const chain = concatChainAt(state, pos);
  if (!chain || chain.parent?.name === "ParenthesizedExpression" || insideInterpolation(chain)) return null;
  if (state.doc.lineAt(chain.from).number !== state.doc.lineAt(chain.to).number) return null;
  if (hasCommentOrError(chain)) return null;
  const operands = flattenConcat(state, chain);
  if (!operands) return null;
  const pieces: Piece[] = [];
  for (const operand of operands) {
    if (operand.name === "VariableName") {
      const value = state.sliceDoc(operand.from, operand.to);
      if (!isVariableName(value)) return null;
      pieces.push({ kind: "var", value });
      continue;
    }
    if (operand.name !== "String") return null;
    const literal = quotedString(state.sliceDoc(operand.from, operand.to));
    if (!literal) return null;
    const value = literalText(literal.quote, literal.body);
    if (value === null) return null;
    if (value) pieces.push({ kind: "text", value });
  }
  const insert = renderInterpolation(pieces);
  if (insert === null) return null;
  return [{ from: chain.from, to: chain.to, insert }];
}

function stringAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  const php = state.facet(language);
  for (const side of [1, -1] as const) {
    if (!php?.isActiveAt(state, pos, side)) continue;
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    while (node && node.name !== "String") node = node.parent;
    if (node && pos >= node.from && pos <= node.to) return node;
  }
  return null;
}

/** The pieces of a double-quoted string body with simple interpolation, or null when it isn't simple. */
function interpolationPieces(body: string): LiteralPiece[] | null {
  const pieces: LiteralPiece[] = [];
  let text: Char[] = [];
  const flush = () => {
    if (text.length) {
      pieces.push({ kind: "text", chars: text });
      text = [];
    }
  };
  for (let i = 0; i < body.length;) {
    const c = body[i]!;
    const next = body[i + 1];
    if (c === "\\") {
      if (next === undefined) return null;
      if (next === "\\" || next === '"' || next === "$") {
        text.push({ value: next, from: i, to: i + 2 });
        i += 2;
        continue;
      }
      if (next === "{" || next === "\n" || next === "\r" || startsEscape(next, body[i + 2])) return null;
      text.push({ value: "\\", from: i, to: i + 1 });
      i++;
      continue;
    }
    if (c === "$") {
      if (next === "{") {
        const end = readName(body, i + 2);
        if (end < 0 || body[end] !== "}") return null;
        flush();
        pieces.push({ kind: "var", value: `$${body.slice(i + 2, end)}` });
        i = end + 1;
        continue;
      }
      if (nameStart(next)) {
        const end = readName(body, i + 1);
        if (body.startsWith("->", end) || body.startsWith("?->", end) || body[end] === "[") return null;
        flush();
        pieces.push({ kind: "var", value: body.slice(i, end) });
        i = end;
        continue;
      }
      text.push({ value: "$", from: i, to: i + 1 });
      i++;
      continue;
    }
    if (c === "{" && next === "$") {
      const end = readName(body, i + 2);
      if (end < 0 || body[end] !== "}") return null;
      flush();
      pieces.push({ kind: "var", value: `$${body.slice(i + 2, end)}` });
      i = end + 1;
      continue;
    }
    text.push({ value: c, from: i, to: i + 1 });
    i++;
  }
  flush();
  return pieces;
}

function readName(body: string, start: number): number {
  if (!nameStart(body[start])) return -1;
  let i = start + 1;
  while (i < body.length && nameContinue(body[i])) i++;
  return i;
}

function renderConcatenation(pieces: readonly LiteralPiece[]): string {
  return pieces
    .map((piece) => {
      if (piece.kind === "var") return piece.value;
      return `'${piece.chars.map((_, k) => spelled(piece.chars, k, "'")).join("")}'`;
    })
    .join(" . ");
}

function concatSafeUnderBinary(parent: SyntaxNode, state: EditorState): boolean {
  let op: SyntaxNode | null = null;
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (["ConcatOp", "CompareOp", "LogicOp", "BitOp", "ArithOp"].includes(child.name)) {
      op = child;
      break;
    }
  }
  if (!op) return false;
  if (op.name === "ConcatOp" || op.name === "CompareOp") return true;
  const text = state.sliceDoc(op.from, op.to);
  if (op.name === "LogicOp") return text !== "instanceof";
  if (op.name === "BitOp") return text === "&" || text === "^" || text === "|";
  return false;
}

/** Whether replacing `node` with a lower-precedence `.` chain keeps the same grouping. */
function canReplaceWithConcat(node: SyntaxNode, state: EditorState): boolean {
  if (insideInterpolation(node)) return false;
  const parent = node.parent;
  if (!parent) return false;
  if (SAFE_CONCAT_PARENTS.has(parent.name)) return true;
  switch (parent.name) {
    case "UpdateExpression": {
      const op = parent.getChild("UpdateOp");
      return !!op && node.from >= op.to;
    }
    case "BinaryExpression":
      return concatSafeUnderBinary(parent, state);
    case "SubscriptExpression":
    case "MemberExpression":
      return parent.firstChild?.from !== node.from;
    default:
      return false;
  }
}

/** Edits turning the simply interpolated double-quoted string at `pos` into a `.` chain, or null. */
export function interpolationToConcatenationChanges(state: EditorState, pos: number): ChangeSpec[] | null {
  const node = stringAt(state, pos);
  if (!node) return null;
  const literal = quotedString(state.sliceDoc(node.from, node.to));
  if (!literal || literal.quote !== '"') return null;
  if (hasCommentOrError(node) || !canReplaceWithConcat(node, state)) return null;
  const pieces = interpolationPieces(literal.body);
  if (!pieces || pieces.length < 2 || !pieces.some((piece) => piece.kind === "var")) return null;
  return [{ from: node.from, to: node.to, insert: renderConcatenation(pieces) }];
}

/** The conversion offered at `pos`, in whichever direction applies. */
export function concatInterpolationChanges(
  state: EditorState,
  pos: number,
): { to: "interpolation" | "concatenation"; changes: ChangeSpec[] } | null {
  const interpolation = concatenationToInterpolationChanges(state, pos);
  if (interpolation) return { to: "interpolation", changes: interpolation };
  const concatenation = interpolationToConcatenationChanges(state, pos);
  if (concatenation) return { to: "concatenation", changes: concatenation };
  return null;
}

export function phpConcatInterpolationIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = concatInterpolationChanges(state, state.selection.main.head);
  if (!found) return [];
  const interpolation = found.to === "interpolation";
  return [
    {
      id: interpolation ? "php.concatenationToInterpolation" : "php.interpolationToConcatenation",
      label: interpolation
        ? tx("Convert concatenation to string interpolation")
        : tx("Convert string interpolation to concatenation"),
      icon: "bulb",
      // The document may have changed while the popup waited for the language server.
      run: () => {
        const next = concatInterpolationChanges(view.state, view.state.selection.main.head);
        if (!next || next.to !== found.to) return;
        view.dispatch({ changes: next.changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
