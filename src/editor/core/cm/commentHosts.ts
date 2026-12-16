/**
 * `language=` comments (`languageComments.ts`) in Python (`# language=sql`), Go and Rust, the hosts
 * whose grammars come from CodeMirror as they are.
 */
import { LRLanguage, LanguageSupport } from "@codemirror/language";
import { parseMixed, type Input, type SyntaxNode } from "@lezer/common";
import {
  commentInjection,
  languageIdCompletion,
  LANGUAGE_IDS,
  quotedContent,
  type CommentHost,
  type LanguageResolver,
} from "./languageComments";

type Range = { from: number; to: number };

const ESCAPE = /\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[0-7]{1,3}|[\s\S])/g;
const PYTHON_PREFIX = /^[a-zA-Z]*/;

/** `from`..`to` without the escape sequences in it. */
function withoutEscapes(input: Input, from: number, to: number): Range[] {
  const out: Range[] = [];
  let start = from;
  for (const m of input.read(from, to).matchAll(ESCAPE)) {
    const at = from + m.index;
    if (at > start) out.push({ from: start, to: at });
    start = at + m[0].length;
  }
  if (to > start) out.push({ from: start, to });
  return out;
}

/** `ranges` minus the children of `node` named `hole` (an f-string's `{…}`). */
function minusChildren(ranges: Range[], node: SyntaxNode, hole: string): Range[] {
  let out = ranges;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== hole) continue;
    const { from, to } = child;
    out = out.flatMap((r) =>
      r.to <= from || r.from >= to
        ? [r]
        : [...(r.from < from ? [{ from: r.from, to: from }] : []), ...(r.to > to ? [{ from: to, to: r.to }] : [])],
    );
  }
  return out;
}

/** The text of a Python string between its quotes (`'`, `"`, `'''`, `"""`), after the `r`/`b`/`f` prefix. */
function pythonContent(literal: SyntaxNode, input: Input): Range[] {
  const raw = input.read(literal.from, literal.to);
  const prefix = PYTHON_PREFIX.exec(raw)![0];
  const quote = raw[prefix.length];
  if (quote !== '"' && quote !== "'") return [];
  const length = raw.startsWith(quote.repeat(3), prefix.length) && raw.length >= prefix.length + 6 ? 3 : 1;
  const from = literal.from + prefix.length + length;
  const closed = raw.endsWith(quote.repeat(length)) && raw.length >= prefix.length + 2 * length;
  const to = closed ? literal.to - length : literal.to;
  if (to <= from) return [];
  const verbatim = /r/i.test(prefix);
  const text = verbatim ? [{ from, to }] : withoutEscapes(input, from, to);
  return minusChildren(text, literal, "FormatReplacement");
}

const PYTHON: CommentHost = {
  targets: new Set([
    "AssignStatement",
    "UpdateStatement",
    "ExpressionStatement",
    "ReturnStatement",
    "String",
    "FormatString",
    "ContinuedString",
  ]),
  literals: new Set(["String", "FormatString"]),
  joins: new Set(["ContinuedString", "BinaryExpression", "ParenthesizedExpression"]),
  opaque: new Set(["Body", "LambdaExpression"]),
  content: pythonContent,
};

/** A Go interpreted `"…"` string without its escapes, or a raw `` `…` `` string as it is. */
function goContent(literal: SyntaxNode, input: Input): Range[] {
  if (input.read(literal.from, literal.from + 1) !== "`") return quotedContent(literal, input);
  const closed = literal.to - literal.from >= 2 && input.read(literal.to - 1, literal.to) === "`";
  const to = closed ? literal.to - 1 : literal.to;
  return to > literal.from + 1 ? [{ from: literal.from + 1, to }] : [];
}

const GO: CommentHost = {
  targets: new Set([
    "ConstDecl",
    "VarDecl",
    "ConstSpec",
    "VarSpec",
    "Assignment",
    "ExprStatement",
    "ReturnStatement",
    "GoStatement",
    "DeferStatement",
    "String",
  ]),
  literals: new Set(["String"]),
  joins: new Set(["BinaryExpression", "ParenthesizedExpr"]),
  opaque: new Set(["Block", "FunctionLiteral", "StructBody"]),
  content: goContent,
};

const RAW_STRING = /^r(#*)"/;

/** A Rust `"…"` string without its escapes, or the text of an `r#"…"#` raw string. */
function rustContent(literal: SyntaxNode, input: Input): Range[] {
  if (literal.name === "String") return quotedContent(literal, input);
  const raw = input.read(literal.from, literal.to);
  const open = RAW_STRING.exec(raw);
  if (!open) return [];
  const close = `"${open[1]}`;
  const from = literal.from + open[0].length;
  const to =
    raw.length >= open[0].length + close.length && raw.endsWith(close) ? literal.to - close.length : literal.to;
  return to > from ? [{ from, to }] : [];
}

const RUST: CommentHost = {
  targets: new Set(["ConstItem", "StaticItem", "LetDeclaration", "ExpressionStatement", "String", "RawString"]),
  literals: new Set(["String", "RawString"]),
  joins: new Set(["BinaryExpression", "ParenthesizedExpression"]),
  opaque: new Set(["Block", "DeclarationList", "ClosureExpression"]),
  content: rustContent,
};

/** The hosts, by the name of the mode that parses them. */
export const COMMENT_HOSTS: Readonly<Record<string, CommentHost>> = { Python: PYTHON, Go: GO, Rust: RUST };

/** `support` that also parses the strings named by a `language=` comment, and completes their language id. */
export function withCommentInjections(support: LanguageSupport, host: CommentHost, resolve: LanguageResolver) {
  const language = (support.language as LRLanguage).configure({
    wrap: parseMixed(commentInjection(host, resolve)),
  });
  return new LanguageSupport(language, [
    support.support,
    language.data.of({ openideaCompletion: languageIdCompletion(LANGUAGE_IDS) }),
  ]);
}
