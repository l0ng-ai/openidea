/**
 * Where the declaration of an outline symbol starts. Servers report less than the statement: tsserver
 * starts a variable at its name, clangd a template after its header, and clangd starts every name of
 * `int a, b;` at the shared type.
 */
import { ensureSyntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { maskCode } from "@/editor/lsp/semantic/cpp/scan";

const C_FAMILY = new Set(["c", "cpp", "objective-c", "objective-cpp"]);

export interface DeclaredSymbol {
  /** Extent the server reported. */
  from: number;
  to: number;
  /** Start of the name. */
  name: number;
}

/** Null when the declaration can't go without breaking another name it declares. */
export function declarationStart(state: EditorState, language: string, symbol: DeclaredSymbol): number | null {
  return C_FAMILY.has(language) ? cStart(maskCode(state.doc.toString()), symbol) : scriptStart(state, symbol);
}

// ---------------------------------------------------------------------------
// JavaScript / TypeScript (also in Vue, Svelte…)

const STATEMENT_LISTS = new Set(["Script", "Block", "SwitchBody"]);

function scriptStart(state: EditorState, { from, to }: DeclaredSymbol): number | null {
  const name = ensureSyntaxTree(state, to, 200)?.resolveInner(from, 1);
  if (name?.name !== "VariableDefinition" || name.from !== from) return from;
  // Without its element, the names after it would take other values.
  if (name.parent?.name === "ArrayPattern") return null;
  if (name.parent?.name !== "VariableDeclaration") return from;
  let node: SyntaxNode = name.parent;
  if (node.getChildren(",").length) {
    // The comma after it goes with the line; the last of several names would leave the one before it.
    const comma = commaAfter(name);
    return comma && state.doc.lineAt(comma.from).from === state.doc.lineAt(to).from ? from : null;
  }
  while (node.parent?.name === "ExportDeclaration" || node.parent?.name === "AmbientDeclaration") node = node.parent;
  // The body of an `if` without braces, a loop header…
  return STATEMENT_LISTS.has(node.parent?.name ?? "") ? node.from : null;
}

function commaAfter(name: SyntaxNode): SyntaxNode | null {
  let node = name.nextSibling;
  while (node && node.name !== ",") node = node.nextSibling;
  return node;
}

// ---------------------------------------------------------------------------
// C / C++

/** `template <class T = X{}>`, `requires requires(T t) {}`: these braces belong to the header, they end no declaration. */
const INSIDE_EXPRESSION = /^\s*[>,)&|]/;
const REQUIRES_EXPRESSION = /(?:\brequires|&&|\|\||[(!])\s*requires\s*(?:\([^{}]*\)\s*)?$/;
const HEADER = /\btemplate\b|\bextern\s*"|\b_?[aA]lignas\b|\[\[/;
const ENUM_BODY = /\benum\b[^;{}]*\{$/;
/** After `BODY` replaced the braces. */
const BODY = "\0";
const NAMED_TYPE_BODY = /\b(?:struct|class|union|enum)\s+([^\s;:\0][^;\0]*)\0/;

function cStart(masked: string, { from, to, name }: DeclaredSymbol): number | null {
  // A constructor or enum constant starts at its name, anything else at a type it may share.
  if (from < name && sharesType(masked, { from, to, name })) return null;
  let start = from;
  for (;;) {
    while (start > 0 && !";{}".includes(masked[start - 1]!)) start--;
    if (masked[start - 1] !== "}") break;
    const open = openingBrace(masked, start - 1);
    if (!INSIDE_EXPRESSION.test(masked.slice(start, from)) && !REQUIRES_EXPRESSION.test(masked.slice(0, open))) break;
    start = open;
  }
  // An attribute here is an earlier constant's.
  if (ENUM_BODY.test(masked.slice(0, start))) return from;
  const header = HEADER.exec(masked.slice(start, from));
  return header ? start + header.index : from;
}

/** `int a, b;` declares both; `struct P { … } p;` declares P as well. */
function sharesType(masked: string, { from, to, name }: DeclaredSymbol): boolean {
  if (/^\s*,/.test(masked.slice(to))) return true;
  let head = stripped(masked.slice(from, name), /\([^()]*\)|\[[^[\]]*\]/g).replace(
    /\b(?:__attribute__|__declspec|_?[aA]lignas)\b/g,
    "",
  );
  head = stripped(head, /\{[^{}]*\}/g, BODY);
  const type = NAMED_TYPE_BODY.exec(head)?.[1]!.trim();
  // `typedef struct Node { … } Node;` is one name to its users.
  if (type && !(/^\s*typedef\b/.test(head) && type === /^\w*/.exec(masked.slice(name))![0])) return true;
  // Shifts and arrows are no brackets; an open parenthesis is a macro's, `DEFINE(int, name)`.
  return stripped(head.replace(/<<|<=|->/g, ""), /<[^<>]*>/g)
    .split("(")[0]!
    .includes(",");
}

function stripped(text: string, group: RegExp, by = ""): string {
  for (let before = ""; before !== text;) {
    before = text;
    text = text.replace(group, by);
  }
  return text;
}

function openingBrace(masked: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (masked[i] === "}") depth++;
    else if (masked[i] === "{" && --depth === 0) return i;
  }
  return 0;
}
