/**
 * PyCharm's "Convert to f-string literal" and "Replace with str.format() call"
 * on `%`-formatting and `str.format()` calls, and "Convert to f-string literal"
 * on a left-associative `+` chain rooted at a plain string literal whose other
 * operands are string literals, f-strings or `str(...)` calls. "Replace with
 * str.format() call" also takes a `+` chain of string literals and expressions
 * known to be a `str`. A conversion that
 * could change what the code does, or produce code an older Python rejects, is
 * not offered. As in PyCharm, a single `%` operand that is not a tuple literal is
 * taken as one value: a variable holding a tuple would format differently after
 * conversion.
 */
import type { EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { docOf } from "../../lsp";
import { isPrintedAsSource } from "./flipComparison";
import { isKnownStr, unparenthesized } from "./knownStr";
import { pythonSyntax } from "./syntax";

export interface StringConversion {
  kind: "fString" | "format";
  from: number;
  to: number;
  text: string;
}

interface Field {
  /** Auto-numbered (null), positional index or keyword. */
  key: number | string | null;
  /** `.attr` / `[0]` accessors after the field name. */
  tail: string;
  conv: string;
  spec: string;
  /** A `%d`/`%i`/`%u` field: `%` truncates a float with `int()`, a `d` format spec raises. */
  int?: boolean;
}
/** Literal text, already brace-escaped as it appears in the result. */
type Part = string | Field;

interface Arg {
  text: string;
  node: SyntaxNode | null;
}

interface Literal {
  prefix: string;
  raw: boolean;
  quote: string;
  body: string;
}

function literal(text: string): Literal | null {
  const prefix = /^[A-Za-z]*/.exec(text)![0];
  if (/[bBfFtT]/.test(prefix)) return null;
  const rest = text.slice(prefix.length);
  const quote = rest.startsWith('"""') || rest.startsWith("'''") ? rest.slice(0, 3) : rest[0]!;
  return {
    prefix: prefix.replace(/[uU]/, ""),
    raw: /[rR]/.test(prefix),
    quote,
    body: rest.slice(quote.length, rest.length - quote.length),
  };
}

/** Comma-separated groups of `node`'s children, brackets dropped. */
function groups(node: SyntaxNode): SyntaxNode[][] {
  const out: SyntaxNode[][] = [[]];
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (/^[([{]$|^[)\]}]$/.test(c.name)) continue;
    if (c.name === ",") out.push([]);
    else out[out.length - 1]!.push(c);
  }
  return out.filter((g) => g.length);
}

/** Whether a comment sits between `node`'s children, where a conversion would drop it or cut the code after it. */
const hasComment = (node: SyntaxNode) => node.getChild("Comment") !== null;

const argOf = (doc: Text, g: SyntaxNode[]): Arg => ({
  text: doc.sliceString(g[0]!.from, g[g.length - 1]!.to),
  node: g.length === 1 ? g[0]! : null,
});

const escapeBraces = (s: string) => s.replace(/[{}]/g, "$&$&");

/** Length of a `\\` or `\N{NAME}` escape at `i` of a non-raw literal; its braces are not fields. */
export function escapeLength(body: string, i: number): number {
  if (body[i] !== "\\") return 0;
  if (body[i + 1] === "\\") return 2;
  if (body[i + 1] !== "N" || body[i + 2] !== "{") return 0;
  const end = body.indexOf("}", i);
  return end < 0 ? 0 : end + 1 - i;
}

/**
 * The prefix an f-string gets from a plain Python string's prefix: `f`, `fr` or `fR`.
 * A `u` prefix is dropped (Python 3 ignores it and `fu` is invalid); bytes, template
 * and f-string prefixes cannot become an f-string.
 */
export function fStringPrefix(prefix: string): string | null {
  const lower = prefix.toLowerCase();
  if (/[bft]/.test(lower) || /[^ru]/.test(lower)) return null;
  const raw = prefix.match(/[rR]/)?.[0] ?? "";
  return `f${raw}`;
}

/** A brace written as an escape: `str.format()` sees the brace itself and cannot tell it from a field's. */
const ESCAPED_BRACE =
  /(?:^|[^\\])(?:\\\\)*\\(?:x7[bd]|u007[bd]|U0000007[bd]|17[35]|N\{(?:LEFT|RIGHT) CURLY BRACKET\})/i;

/** A percent sign written as an escape: `%` sees the sign itself and may start a field with it. */
const ESCAPED_PERCENT = /(?:^|[^\\])(?:\\\\)*\\(?:x25|u0025|U00000025|0?45|N\{PERCENT SIGN\})/i;

const PERCENT = /%(?:\((\w+)\))?([#0 +-]*)(\d+)?(?:\.(\d+))?[hlL]?([diouxXeEfFgGrsa%])/y;

/** The fields of a `%` format string; null when a conversion has no f-string equivalent. */
export function percentParts(body: string, raw = false): Part[] | null {
  const parts: Part[] = [];
  let text = "";
  for (let i = 0; i < body.length;) {
    const escape = raw ? 0 : escapeLength(body, i);
    if (escape) {
      text += body.slice(i, i + escape);
      i += escape;
      continue;
    }
    if (body[i] !== "%") {
      text += escapeBraces(body[i++]!);
      continue;
    }
    PERCENT.lastIndex = i;
    const m = PERCENT.exec(body);
    if (!m) return null;
    i = PERCENT.lastIndex;
    const [all, key, flags = "", width = "", precision] = m;
    const type = m[5]!;
    if (type === "%") {
      if (all !== "%%") return null;
      text += "%";
      continue;
    }
    const prec = precision === undefined ? "" : `.${precision}`;
    // An integer's `%` precision pads with zeros; a format spec rejects it.
    if (prec && "diuoxX".includes(type)) return null;
    const int = "diu".includes(type);
    let conv = "";
    let spec: string;
    if ("sra".includes(type)) {
      conv = type === "s" && !width && !prec ? "" : `!${type}`;
      spec = (width ? (flags.includes("-") ? "<" : ">") : "") + width + prec;
    } else {
      const align = flags.includes("-") ? "<" : "";
      const sign = flags.includes("+") ? "+" : flags.includes(" ") ? " " : "";
      const zero = flags.includes("0") && !align && width ? "0" : "";
      const rest = align + sign + (flags.includes("#") ? "#" : "") + zero + width + prec;
      spec = int ? rest && `${rest}d` : rest + type;
    }
    parts.push(text, { key: key ?? null, tail: "", conv, spec: spec && `:${spec}`, ...(int && { int }) });
    text = "";
  }
  parts.push(text);
  return parts;
}

const FIELD = /^(\d+|[A-Za-z_]\w*)?((?:\.[A-Za-z_]\w*|\[\d+\])*)(![rsa])?(:[^{}]*)?$/;

/** The fields of a `str.format` string; null for nested or malformed fields. */
export function formatParts(body: string, raw = false): Part[] | null {
  const parts: Part[] = [];
  let text = "";
  for (let i = 0; i < body.length;) {
    const escape = raw ? 0 : escapeLength(body, i);
    if (escape) {
      text += body.slice(i, i + escape);
      i += escape;
      continue;
    }
    const c = body[i]!;
    if ((c === "{" || c === "}") && body[i + 1] === c) {
      text += c + c;
      i += 2;
      continue;
    }
    if (c === "}") return null;
    if (c !== "{") {
      text += c;
      i++;
      continue;
    }
    const end = body.indexOf("}", i);
    const m = end < 0 ? null : FIELD.exec(body.slice(i + 1, end));
    if (!m) return null;
    const [, name, tail = "", conv = "", spec = ""] = m;
    parts.push(text, { key: name === undefined ? null : /^\d/.test(name) ? Number(name) : name, tail, conv, spec });
    text = "";
    i = end + 1;
  }
  parts.push(text);
  return parts;
}

/** An int literal, or `len()` / `int()` / `ord()`: `%d` of it needs no `int()`. */
function isInt(arg: Arg): boolean {
  const node = arg.node;
  if (node?.name === "Number") return /^(?:\d[\d_]*|0[xob][\da-f_]+)$/i.test(arg.text);
  const callee = node?.name === "CallExpression" ? node.firstChild : null;
  return callee?.name === "VariableName" && /^(?:len|int|ord)\($/.test(arg.text.slice(0, callee.to - node!.from + 1));
}

/** The argument as a `%d` value: wrapped in `int()` unless it is one already. */
function asInt(arg: Arg): Arg {
  if (isInt(arg)) return arg;
  // A `yield` keeps its parentheses: `int(yield)` is a syntax error.
  const bare = arg.node?.name === "ParenthesizedExpression" && !arg.node.getChild("YieldExpression");
  const inner = bare ? arg.text.slice(1, -1) : arg.text;
  return { text: "int(" + inner + ")", node: null };
}

const KEYWORDS = new Set(
  "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield".split(
    " ",
  ),
);

const ATOMIC = new Set(["VariableName", "MemberExpression", "CallExpression", "SubscriptExpression"]);

/** Whether `node` ends in a lambda no bracket closes: in a field, its `:` would start the format spec. */
function endsInLambda(node: SyntaxNode): boolean {
  for (let n: SyntaxNode | null = node; n; n = n.lastChild) if (n.name === "LambdaExpression") return true;
  return false;
}

/** `parts` with each field's argument inlined, or null if that is not safe. */
function inline(parts: Part[], positional: Arg[], keyword: Map<string, Arg>, quote: string): string | null {
  const used = new Map<Arg, number>();
  let next = 0;
  let out = "";
  for (const part of parts) {
    if (typeof part === "string") {
      out += part;
      continue;
    }
    if (part.key === null && next < 0) return null;
    if (typeof part.key === "number") {
      if (next > 0) return null;
      next = -1;
    }
    const arg =
      part.key === null
        ? positional[next++]
        : typeof part.key === "number"
          ? positional[part.key]
          : keyword.get(part.key);
    if (!arg) return null;
    used.set(arg, (used.get(arg) ?? 0) + 1);
    const value = part.int ? asInt(arg) : arg;
    const text = value.text;
    // Before Python 3.12 an f-string field cannot hold its quote, a backslash or a comment.
    if (text.includes("\\") || text.includes("#") || text.includes(quote[0]!)) return null;
    if (text.includes("\n") && quote.length === 1) return null;
    const bare = value !== arg || (arg.node && !endsInLambda(arg.node) && !text.includes(":="));
    let expr = bare ? text : `(${text})`;
    if (part.tail) {
      if ([...part.tail.matchAll(/\.(\w+)/g)].some(([, attr]) => KEYWORDS.has(attr!))) return null;
      const accessors = part.tail.replace(/\[0+(?=\d)/g, "[");
      expr = (arg.node && ATOMIC.has(arg.node.name) ? expr : `(${text})`) + accessors;
    }
    if (expr.startsWith("{")) expr = ` ${expr}`;
    out += `{${expr}${part.conv}${part.spec}}`;
  }
  const all = [...positional, ...keyword.values()];
  // Every argument is evaluated once by the call: unused or repeated side effects would change.
  for (const arg of all) {
    const n = used.get(arg) ?? 0;
    if (n === 0 || (n > 1 && arg.node?.name !== "VariableName")) return null;
  }
  // A call or dict evaluates arguments in source order. Inlining follows field order.
  if (all.some((arg) => arg.node?.name !== "VariableName") && [...used.keys()].some((arg, i) => arg !== all[i]))
    return null;
  return out;
}

/** Whether `node` may give a tuple written in it, as `((a,))` and `(a,) if b else c` do: `%` unpacks it. */
function mayBeTupleLiteral(doc: Text, node: SyntaxNode): boolean {
  const inner = unparenthesized(node);
  if (inner.name === "TupleExpression") return true;
  if (inner.name === "BinaryExpression") {
    // A comparison gives a `bool` and a nested `%` a `str`, whatever tuples they hold.
    const op = inner.firstChild!.nextSibling;
    if (!op || !/^(?:and|or|\+|\*)$/.test(doc.sliceString(op.from, op.to))) return false;
  } else if (inner.name !== "ConditionalExpression") return false;
  return mayBeTupleLiteral(doc, inner.firstChild!) || mayBeTupleLiteral(doc, inner.lastChild!);
}

/** The `%` operands: positional arguments, or the entries of a dict literal. */
function percentArgs(doc: Text, rhs: SyntaxNode): { positional: Arg[]; keyword: Map<string, Arg> } | null {
  const keyword = new Map<string, Arg>();
  // One value in parentheses keeps them, and the comment inside.
  if (rhs.name !== "ParenthesizedExpression" && hasComment(rhs)) return null;
  if (rhs.name === "TupleExpression") {
    const items = groups(rhs);
    if (items.some((g) => g[0]!.name === "*")) return null;
    return { positional: items.map((g) => argOf(doc, g)), keyword };
  }
  if (rhs.name === "DictionaryExpression") {
    for (const g of groups(rhs)) {
      const [key, colon, ...value] = g;
      if (key?.name !== "String" || colon?.name !== ":" || !value.length) return null;
      const k = /^["']([A-Za-z_]\w*)["']$/.exec(doc.sliceString(key.from, key.to));
      if (!k || keyword.has(k[1]!)) return null;
      keyword.set(k[1]!, argOf(doc, value));
    }
    return { positional: [], keyword };
  }
  if (mayBeTupleLiteral(doc, rhs)) return null;
  return { positional: [{ text: doc.sliceString(rhs.from, rhs.to), node: rhs }], keyword };
}

function percentConversions(doc: Text, node: SyntaxNode): StringConversion[] {
  const [str, op, rhs] = [node.firstChild, node.firstChild?.nextSibling, node.lastChild];
  if (str?.name !== "String" || op?.name !== "ArithOp" || doc.sliceString(op.from, op.to) !== "%" || !rhs) return [];
  if (hasComment(node) || isPrintedAsSource(node)) return [];
  const lit = literal(doc.sliceString(str.from, str.to));
  if (lit && !lit.raw && ESCAPED_PERCENT.test(lit.body)) return [];
  const parts = lit && percentParts(lit.body, lit.raw);
  const args = rhs && percentArgs(doc, rhs);
  if (!lit || !parts || !args) return [];
  const fields = parts.filter((p): p is Field => typeof p !== "string");
  const named = fields.every((f) => f.key !== null);
  if (named) {
    if (args.positional.length || fields.some((f) => typeof f.key !== "string" || !args.keyword.has(f.key))) return [];
  } else if (args.keyword.size || fields.length !== args.positional.length || fields.some((f) => f.key !== null)) {
    return [];
  }
  const out: StringConversion[] = [];
  const inlined = inline(parts, args.positional, args.keyword, lit.quote);
  if (inlined !== null)
    out.push({
      kind: "fString",
      from: node.from,
      to: node.to,
      text: `${lit.prefix}f${lit.quote}${inlined}${lit.quote}`,
    });
  if (!lit.raw && ESCAPED_BRACE.test(lit.body)) return out;
  const body = parts.map((p) => (typeof p === "string" ? p : `{${p.key ?? ""}${p.conv}${p.spec}}`)).join("");
  // `.format(k=…)` needs keys that are not keywords, and a key used as `%d` and as text cannot be both.
  const intKeys = new Set(fields.filter((f) => f.int).map((f) => f.key));
  const mixed = fields.some((f) => !f.int && intKeys.has(f.key));
  if (named && (mixed || [...args.keyword.keys()].some((k) => KEYWORDS.has(k)))) return out;
  const callArgs = named
    ? [...args.keyword].map(([k, v]) => `${k}=${(intKeys.has(k) ? asInt(v) : v).text}`)
    : args.positional.map((a, i) => (fields[i]!.int ? asInt(a) : a).text);
  out.push({
    kind: "format",
    from: node.from,
    to: node.to,
    text: `${lit.prefix}${lit.quote}${body}${lit.quote}.format(${callArgs.join(", ")})`,
  });
  return out;
}

function formatConversion(doc: Text, call: SyntaxNode): StringConversion[] {
  const member = call.firstChild;
  const str = member?.firstChild;
  const name = member?.lastChild;
  const argList = call.getChild("ArgList");
  if (member?.name !== "MemberExpression" || str?.name !== "String" || name?.name !== "PropertyName" || !argList)
    return [];
  if (doc.sliceString(name.from, name.to) !== "format") return [];
  if (hasComment(call) || hasComment(member) || hasComment(argList) || isPrintedAsSource(call)) return [];
  const lit = literal(doc.sliceString(str.from, str.to));
  if (lit && !lit.raw && ESCAPED_BRACE.test(lit.body)) return [];
  const parts = lit && formatParts(lit.body, lit.raw);
  if (!lit || !parts) return [];
  const positional: Arg[] = [];
  const keyword = new Map<string, Arg>();
  for (const g of groups(argList)) {
    if (g[0]!.name === "*" || g[0]!.name === "**" || g.some((node) => node.type.isError)) return [];
    if (g[1]?.name === "AssignOp") {
      const key = doc.sliceString(g[0]!.from, g[0]!.to);
      if (!g[2] || keyword.has(key)) return [];
      keyword.set(key, argOf(doc, g.slice(2)));
    } else positional.push(argOf(doc, g));
  }
  const inlined = inline(parts, positional, keyword, lit.quote);
  return inlined === null
    ? []
    : [{ kind: "fString", from: call.from, to: call.to, text: `${lit.prefix}f${lit.quote}${inlined}${lit.quote}` }];
}

const MAX_CONCAT_OPERANDS = 50;

/** The parts of a complete quoted literal, before checking its prefix. */
function quoted(text: string): { prefix: string; quote: string; body: string } | null {
  const prefix = /^[A-Za-z]*/.exec(text)![0];
  const rest = text.slice(prefix.length);
  const quote = rest.startsWith('"""') || rest.startsWith("'''") ? rest.slice(0, 3) : rest[0]!;
  if ((quote !== '"' && quote !== "'") || rest.length < quote.length * 2 || !rest.endsWith(quote)) return null;
  return { prefix, quote, body: rest.slice(quote.length, rest.length - quote.length) };
}

function plainLiteral(text: string): Literal | null {
  const q = quoted(text);
  const lit = q ? literal(text) : null;
  if (!q || !lit || lit.prefix.length > 1 || /[^rR]/.test(lit.prefix)) return null;
  return lit;
}

function formatLiteral(text: string): Literal | null {
  const q = quoted(text);
  if (!q || !/^(?:f|fr|rf)$/i.test(q.prefix)) return null;
  return { prefix: q.prefix, raw: /[rR]/.test(q.prefix), quote: q.quote, body: q.body };
}

/** Literal text with braces doubled for an f-string, keeping `\\` and `\N{...}` as written. */
function escapedLiteral(body: string, raw: boolean): string {
  let out = "";
  for (let i = 0; i < body.length;) {
    const escape = raw ? 0 : escapeLength(body, i);
    if (escape) {
      out += body.slice(i, i + escape);
      i += escape;
      continue;
    }
    out += escapeBraces(body[i++]!);
  }
  return out;
}

/** `text` rewritten for a string quoted with `quote`; null when that would change its value or split a line. */
function requote(text: string, from: string, quote: string, raw: boolean): string | null {
  if (from === quote) return text;
  if (raw) {
    // In a raw string the backslash that would escape `quote` is part of the value.
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "\\") {
        i++;
        continue;
      }
      if (text.startsWith(quote, i)) return null;
    }
    return text;
  }
  let out = "";
  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if (ch === "\\") {
      const next = text[i + 1] === "\r" && text[i + 2] === "\n" ? 3 : 2;
      out += text.slice(i, i + next);
      i += next;
      continue;
    }
    if (quote.length === 1 ? ch === quote : text.startsWith(quote, i)) {
      out += quote.length === 1 ? "\\" + ch : [...quote].map((c) => "\\" + c).join("");
      i += quote.length;
      continue;
    }
    if (quote.length === 1 && (ch === "\n" || ch === "\r")) return null;
    out += ch;
    i++;
  }
  return out;
}

function binaryParts(node: SyntaxNode): { left: SyntaxNode; op: SyntaxNode; right: SyntaxNode } | null {
  const parts: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) if (child.name !== "Comment") parts.push(child);
  if (parts.length !== 3 || parts[1]!.name !== "ArithOp") return null;
  return { left: parts[0]!, op: parts[1]!, right: parts[2]! };
}

function plusParts(doc: Text, node: SyntaxNode): { left: SyntaxNode; op: SyntaxNode; right: SyntaxNode } | null {
  if (node.name !== "BinaryExpression") return null;
  const parts = binaryParts(node);
  if (!parts || doc.sliceString(parts.op.from, parts.op.to) !== "+") return null;
  return parts;
}

/** The outermost `+` expression of the left-nested chain around `node`. */
function topPlus(doc: Text, node: SyntaxNode): SyntaxNode {
  let chain = node;
  for (;;) {
    const parent = chain.parent;
    if (!parent) return chain;
    const parts = plusParts(doc, parent);
    if (!parts || parts.left.from !== chain.from || parts.left.to !== chain.to) return chain;
    chain = parent;
  }
}

/** The operands of a left-nested `+` chain, left to right; null when the chain is too large. */
function plusOperands(doc: Text, chain: SyntaxNode): SyntaxNode[] | null {
  const operands: SyntaxNode[] = [];
  let node = chain;
  for (;;) {
    const parts = plusParts(doc, node);
    if (!parts) break;
    if (operands.length >= MAX_CONCAT_OPERANDS) return null;
    operands.push(parts.right);
    node = parts.left;
  }
  operands.push(node);
  return operands.length > MAX_CONCAT_OPERANDS ? null : operands.reverse();
}

/** The argument of a plain `str(x)` call, or null for other calls and argument forms. */
function strArgument(doc: Text, node: SyntaxNode): { text: string; node: SyntaxNode } | null {
  if (node.name !== "CallExpression") return null;
  const callee = node.firstChild;
  const argList = node.getChild("ArgList");
  if (callee?.name !== "VariableName" || !argList || doc.sliceString(callee.from, callee.to) !== "str") return null;
  let children = 0;
  for (let child = node.firstChild; child; child = child.nextSibling) if (child.name !== "Comment") children++;
  if (children !== 2) return null;
  const items = groups(argList);
  if (items.length !== 1 || items[0]!.length !== 1) return null;
  const arg = items[0]![0]!;
  if (arg.type.isError || arg.name === "Comment") return null;
  const text = doc.sliceString(arg.from, arg.to);
  const around = doc.sliceString(node.from, arg.from) + doc.sliceString(arg.to, node.to);
  return around.includes("#") ? null : { text, node: arg };
}

function strField(doc: Text, node: SyntaxNode, quote: string): string | null {
  const arg = strArgument(doc, node);
  if (!arg) return null;
  const text = arg.text;
  // Before Python 3.12 a replacement field cannot hold its quote, a backslash or a comment.
  if (text.includes("\\") || text.includes("#") || text.includes(quote[0]!)) return null;
  if (quote.length === 1 && (text.includes("\n") || text.includes("\r"))) return null;
  const bare = !endsInLambda(arg.node) && !text.includes(":=");
  let expr = bare ? text : `(${text})`;
  if (expr.startsWith("{")) expr = ` ${expr}`;
  return `{${expr}}`;
}

function mergeFormatString(node: SyntaxNode, lit: Literal, quote: string, raw: boolean): string | null {
  const start = node.from + lit.prefix.length + lit.quote.length;
  const fields: [number, number][] = [];
  for (const field of node.getChildren("FormatReplacement")) {
    const from = field.from - start;
    const to = field.to - start;
    if (from < 0 || to > lit.body.length || from >= to) return null;
    fields.push([from, to]);
  }
  let out = "";
  let at = 0;
  for (const [from, to] of fields) {
    if (from < at) return null;
    const chunk = requote(lit.body.slice(at, from), lit.quote, quote, raw);
    if (chunk === null) return null;
    const field = lit.body.slice(from, to);
    if (field.includes("\\") || field.includes("#") || field.includes(quote[0]!)) return null;
    if (quote.length === 1 && (field.includes("\n") || field.includes("\r"))) return null;
    out += chunk + field;
    at = to;
  }
  const tail = requote(lit.body.slice(at), lit.quote, quote, raw);
  return tail === null ? null : out + tail;
}

/** `body` followed by `part`; null when an octal escape would take in `part`'s first digit. */
function join(body: string, part: string, raw: boolean): string | null {
  return !raw && /^[0-7]/.test(part) && /(?:^|[^\\])(?:\\\\)*\\[0-7]{1,2}$/.test(body) ? null : body + part;
}

function concatOperand(doc: Text, node: SyntaxNode, quote: string, raw: boolean): string | null {
  if (node.name === "String") {
    const lit = plainLiteral(doc.sliceString(node.from, node.to));
    if (!lit || lit.raw !== raw) return null;
    return requote(escapedLiteral(lit.body, raw), lit.quote, quote, raw);
  }
  if (node.name === "FormatString") {
    const lit = formatLiteral(doc.sliceString(node.from, node.to));
    if (!lit || lit.raw !== raw) return null;
    return mergeFormatString(node, lit, quote, raw);
  }
  if (node.name === "CallExpression") return strField(doc, node, quote);
  return null;
}

/** The `+` chain `operands` as an f-string; null when it does not start with a plain literal or an operand can't be inlined. */
function concatFString(doc: Text, operands: SyntaxNode[]): string | null {
  const root = operands[0]!;
  if (root.name !== "String") return null;
  const rootLit = plainLiteral(doc.sliceString(root.from, root.to));
  if (!rootLit) return null;
  const prefix = fStringPrefix(rootLit.prefix);
  if (!prefix) return null;
  let body = escapedLiteral(rootLit.body, rootLit.raw);
  for (const operand of operands.slice(1)) {
    const part = concatOperand(doc, operand, rootLit.quote, rootLit.raw);
    const joined = part === null ? null : join(body, part, rootLit.raw);
    if (joined === null) return null;
    body = joined;
  }
  return `${prefix}${rootLit.quote}${body}${rootLit.quote}`;
}

/**
 * The `+` chain `operands` as a `str.format()` call; null when it has no literal or no other operand,
 * or one that may not be a `str`: adding that one raises or calls its own `__radd__`.
 */
function concatFormat(state: EditorState, tree: Tree, operands: SyntaxNode[]): string | null {
  const doc = state.doc;
  const values = operands.map(unparenthesized);
  const first = values.find((n) => n.name === "String");
  const lit = first && plainLiteral(doc.sliceString(first.from, first.to));
  if (!lit) return null;
  let body = "";
  const args: string[] = [];
  for (const operand of values) {
    let part: string | null = "{}";
    if (operand.name === "String") {
      part = concatOperand(doc, operand, lit.quote, lit.raw);
    } else {
      if (operand.name === "FormatString" || !isKnownStr(state, tree, operand)) return null;
      args.push(doc.sliceString(operand.from, operand.to));
    }
    const joined = part === null ? null : join(body, part, lit.raw);
    if (joined === null) return null;
    body = joined;
  }
  if (!args.length || (!lit.raw && ESCAPED_BRACE.test(body))) return null;
  return `${lit.prefix}${lit.quote}${body}${lit.quote}.format(${args.join(", ")})`;
}

function inFString(node: SyntaxNode): boolean {
  for (let up = node.parent; up; up = up.parent) if (up.name === "FormatString") return true;
  return false;
}

function concatConversions(state: EditorState, tree: Tree, node: SyntaxNode): StringConversion[] {
  const doc = state.doc;
  if (!plusParts(doc, node)) return [];
  const chain = topPlus(doc, node);
  let blocked = false;
  chain.cursor().iterate((n) => {
    if (n.type.isError || n.name === "Comment") blocked = true;
  });
  if (blocked || isPrintedAsSource(chain)) return [];
  const operands = plusOperands(doc, chain);
  if (!operands || operands.length < 2) return [];
  // A comment between operands would be removed with the chain.
  for (let i = 1; i < operands.length; i++)
    if (doc.sliceString(operands[i - 1]!.to, operands[i]!.from).includes("#")) return [];
  const out: StringConversion[] = [];
  const add = (kind: StringConversion["kind"], text: string | null) => {
    // Before Python 3.12 an f-string field cannot hold a backslash.
    if (text === null || (text.includes("\\") && inFString(chain))) return;
    out.push({ kind, from: chain.from, to: chain.to, text });
  };
  add("fString", concatFString(doc, operands));
  add("format", concatFormat(state, tree, operands));
  return out;
}

function conversionsAround(state: EditorState, tree: Tree, pos: number): StringConversion[] {
  const doc = state.doc;
  // An inner `+` chain that is no f-string does not hide the f-string of an expression around it.
  let format: StringConversion[] = [];
  const withFormat = (found: StringConversion[]) =>
    format.length ? [...found.filter((c) => c.kind === "fString"), ...format] : found;
  for (let n: SyntaxNode | null = tree.resolveInner(pos, 1); n; n = n.parent) {
    if (n.name === "BinaryExpression") {
      const found = percentConversions(doc, n);
      if (found.length) return withFormat(found);
      const concat = concatConversions(state, tree, n);
      if (concat.some((c) => c.kind === "fString")) return withFormat(concat);
      if (!format.length) format = concat;
    } else if (n.name === "CallExpression") {
      const found = formatConversion(doc, n);
      if (found.length) return withFormat(found);
    } else if (/Statement$|^Body$|^Script$/.test(n.name)) break;
  }
  return format;
}

/** Conversions of the `%` expression, `.format()` call or string `+` chain around `pos`, innermost first. */
export function stringConversions(state: EditorState, tree: Tree, pos: number): StringConversion[] {
  return conversionsAround(state, tree, pos).map((c) => {
    // In `return"…"` a new prefix would run into the keyword.
    const glued = /^\w/.test(c.text) && /\w/.test(state.sliceDoc(Math.max(0, c.from - 1), c.from));
    return glued ? { ...c, text: ` ${c.text}` } : c;
  });
}

export function pythonStringIntentions(view: EditorView): ContributedIntention[] {
  if (docOf(view)?.uiMode !== "Python" || !view.state.selection.main.empty) return [];
  return stringConversions(view.state, pythonSyntax(view.state), view.state.selection.main.head).map((c) => ({
    id: `python.${c.kind}`,
    label: c.kind === "fString" ? tx("Convert to f-string literal") : tx("Replace with str.format() call"),
    icon: "bulb",
    run: () =>
      view.dispatch({ changes: { from: c.from, to: c.to, insert: c.text }, userEvent: "input", scrollIntoView: true }),
  }));
}
