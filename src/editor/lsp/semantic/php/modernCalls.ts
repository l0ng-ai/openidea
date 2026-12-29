/**
 * PhpStorm's language-level migration inspections for calls that newer PHP spells shorter:
 *
 * - `strpos($h, $n) !== false` → `str_contains($h, $n)` (`=== false` → `!str_contains(…)`),
 *   `strpos($h, $n) === 0` → `str_starts_with($h, $n)`, `substr($h, 0, 3) === 'abc'` and
 *   `substr($h, 0, strlen($n)) === $n` → `str_starts_with(…)`, `substr($h, -3) === 'abc'` →
 *   `str_ends_with($h, 'abc')`. PHP 8.0+.
 * - `dirname(__FILE__)` → `__DIR__`, `dirname(__FILE__, 2)` → `dirname(__DIR__)`.
 * - `isset($a) ? $a : $b` and `!isset($a) ? $b : $a` → `$a ?? $b`. PHP 7.0+.
 * - `is_null($x)` → `$x === null`, `!is_null($x)` → `$x !== null`.
 * - `get_class()` → `self::class`, `get_class($this)` → `static::class` (PHP 5.5+), and
 *   `get_class($x)` → `$x::class` (PHP 8.0+).
 * - `intval($x)`, `floatval`, `doubleval`, `strval` and `boolval` → `(int) $x` and the other casts.
 * - `$x = $x + 1` → `$x += 1`, for the arithmetic, bitwise, `.` and `??` (PHP 7.4+) operators.
 * - Aliases such as `sizeof()` → `count()`, `join()` → `implode()`.
 * - `$a ? $a : $b` → `$a ?: $b`. PHP 5.3+.
 * - Redundant casts: `(int) (int) $x` → `(int) $x`, `(int) 5` → `5`.
 *
 * Each is its own inspection with its own quick fix, also offered by Alt+Enter at the caret.
 * Only strict comparisons are rewritten (`strpos(…) == false` is also true at offset 0), only
 * global calls (`strpos` in any case or `\strpos`) with plain arguments (no spread, named
 * arguments or comments), and the compared string must be a literal whose length is known.
 * The checks read only the syntax tree.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  PHP_ALIAS_FUNCTION_INSPECTION,
  PHP_ALIAS_FUNCTION_PRODUCER,
  PHP_COMBINED_ASSIGNMENT_INSPECTION,
  PHP_COMBINED_ASSIGNMENT_PRODUCER,
  PHP_DIRNAME_FILE_INSPECTION,
  PHP_DIRNAME_FILE_PRODUCER,
  PHP_GET_CLASS_INSPECTION,
  PHP_GET_CLASS_PRODUCER,
  PHP_ISSET_COALESCE_INSPECTION,
  PHP_ISSET_COALESCE_PRODUCER,
  PHP_IS_NULL_INSPECTION,
  PHP_IS_NULL_PRODUCER,
  PHP_REDUNDANT_CAST_INSPECTION,
  PHP_REDUNDANT_CAST_PRODUCER,
  PHP_SHORT_TERNARY_INSPECTION,
  PHP_SHORT_TERNARY_PRODUCER,
  PHP_STR_FUNCTIONS_INSPECTION,
  PHP_STR_FUNCTIONS_PRODUCER,
  PHP_TYPE_CAST_INSPECTION,
  PHP_TYPE_CAST_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INSPECT_DELAY = 300;

type Rule =
  | "strFunctions"
  | "dirname"
  | "issetCoalesce"
  | "isNull"
  | "getClass"
  | "typeCast"
  | "combinedAssignment"
  | "aliasFunction"
  | "shortTernary"
  | "redundantCast";

const RULES: Record<Rule, { inspection: string; producer: string; intention: string; minLevel: number }> = {
  strFunctions: {
    inspection: PHP_STR_FUNCTIONS_INSPECTION,
    producer: PHP_STR_FUNCTIONS_PRODUCER,
    intention: "php.replaceWithStrFunction",
    minLevel: 8,
  },
  dirname: {
    inspection: PHP_DIRNAME_FILE_INSPECTION,
    producer: PHP_DIRNAME_FILE_PRODUCER,
    intention: "php.replaceWithDir",
    minLevel: 5.3,
  },
  issetCoalesce: {
    inspection: PHP_ISSET_COALESCE_INSPECTION,
    producer: PHP_ISSET_COALESCE_PRODUCER,
    intention: "php.replaceWithCoalesce",
    minLevel: 7,
  },
  isNull: {
    inspection: PHP_IS_NULL_INSPECTION,
    producer: PHP_IS_NULL_PRODUCER,
    intention: "php.replaceIsNull",
    minLevel: 0,
  },
  getClass: {
    inspection: PHP_GET_CLASS_INSPECTION,
    producer: PHP_GET_CLASS_PRODUCER,
    intention: "php.replaceGetClass",
    minLevel: 5.5,
  },
  typeCast: {
    inspection: PHP_TYPE_CAST_INSPECTION,
    producer: PHP_TYPE_CAST_PRODUCER,
    intention: "php.replaceWithTypeCast",
    minLevel: 0,
  },
  combinedAssignment: {
    inspection: PHP_COMBINED_ASSIGNMENT_INSPECTION,
    producer: PHP_COMBINED_ASSIGNMENT_PRODUCER,
    intention: "php.useCombinedAssignment",
    minLevel: 0,
  },
  aliasFunction: {
    inspection: PHP_ALIAS_FUNCTION_INSPECTION,
    producer: PHP_ALIAS_FUNCTION_PRODUCER,
    intention: "php.replaceAliasFunction",
    minLevel: 0,
  },
  shortTernary: {
    inspection: PHP_SHORT_TERNARY_INSPECTION,
    producer: PHP_SHORT_TERNARY_PRODUCER,
    intention: "php.useShortTernary",
    minLevel: 5.3,
  },
  redundantCast: {
    inspection: PHP_REDUNDANT_CAST_INSPECTION,
    producer: PHP_REDUNDANT_CAST_PRODUCER,
    intention: "php.removeRedundantCast",
    minLevel: 0,
  },
};

const RULE_IDS = Object.keys(RULES) as Rule[];

export interface ModernCall {
  rule: Rule;
  /** The reported expression, which the fix replaces. */
  from: number;
  to: number;
  message: string;
  fix: string;
  insert: string;
  /** A higher language level than the rule's that this rewrite needs. */
  minLevel?: number;
}

const isOn = (rule: Rule) =>
  inspectionProfile()[RULES[rule].inspection]?.enabled ?? enabledByDefault(RULES[rule].inspection);

/** The project's PHP language level, or 0 when it is not set. */
function languageLevel(): number {
  return Number(useProject.getState().settings?.languages?.php?.languageLevel) || 0;
}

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

const text = (doc: Text, node: SyntaxNode) => doc.sliceString(node.from, node.to);

/** The lower-case name of a global function call (`strpos` or `\strpos`), else null. */
function calleeOf(call: SyntaxNode, doc: Text): string | null {
  if (call.name !== "CallExpression") return null;
  const callee = call.firstChild;
  if (!callee) return null;
  if (callee.name === "Name") return text(doc, callee).toLowerCase();
  if (callee.name !== "QualifiedName") return null;
  const parts = childrenOf(callee);
  if (parts.length !== 2 || text(doc, parts[0]!) !== "\\" || parts[1]!.name !== "Name") return null;
  return text(doc, parts[1]!).toLowerCase();
}

/** The plain arguments of `call`, with a trailing comma allowed; null with spread, named or missing ones. */
function argumentsOf(call: SyntaxNode): SyntaxNode[] | null {
  const list = call.getChild("ArgList");
  if (!list || hasCommentOrError(call)) return null;
  const parts = childrenOf(list);
  if (parts[0]?.name !== "(" || parts.at(-1)?.name !== ")") return null;
  const groups: SyntaxNode[][] = [[]];
  for (const part of parts.slice(1, -1)) {
    if (part.name === ",") groups.push([]);
    else groups.at(-1)!.push(part);
  }
  if (groups.length > 1 && groups.at(-1)!.length === 0) groups.pop();
  if (groups.length === 1 && groups[0]!.length === 0) return [];
  if (groups.some((g) => g.length !== 1)) return null;
  const args = groups.map((g) => g[0]!);
  return args.some((a) => a.name === "SpreadArgument" || a.name === "NamedArgument") ? null : args;
}

/** The leaf tokens of `node`, so that `$a[ 'k' ]` and `$a['k']` compare equal. */
function tokens(node: SyntaxNode, doc: Text): string {
  const out: string[] = [];
  node.cursor().iterate((ref) => {
    if (!ref.node.firstChild) out.push(doc.sliceString(ref.from, ref.to));
  });
  return out.join(" ");
}

/** The byte length of a string literal without escapes that change it, else null. */
export function literalLength(literal: string): number | null {
  let body: string;
  if (/^'[\s\S]*'$/.test(literal)) {
    body = literal.slice(1, -1).replace(/\\([\\'])/g, "$1");
  } else if (/^"[^"\\$]*"$/.test(literal)) {
    body = literal.slice(1, -1);
  } else return null;
  return new TextEncoder().encode(body).length;
}

function integerValue(node: SyntaxNode | undefined, doc: Text): number | null {
  if (node?.name !== "Integer") return null;
  const t = text(doc, node).replace(/_/g, "");
  return /^\d+$/.test(t) ? Number(t) : null;
}

/** `-N` as a negative integer literal, else null. */
function negativeInteger(node: SyntaxNode, doc: Text): number | null {
  if (node.name !== "UnaryExpression") return null;
  const [op, value] = childrenOf(node);
  if (!op || text(doc, op) !== "-") return null;
  const n = integerValue(value, doc);
  return n === null ? null : n;
}

function strFunction(binary: SyntaxNode, doc: Text): ModernCall | null {
  const parts = childrenOf(binary);
  if (parts.length !== 3 || parts[1]!.name !== "CompareOp") return null;
  const op = text(doc, parts[1]!);
  if (op !== "===" && op !== "!==") return null;
  const [left, , right] = parts as [SyntaxNode, SyntaxNode, SyntaxNode];
  const call = left.name === "CallExpression" ? left : right.name === "CallExpression" ? right : null;
  if (!call) return null;
  const other = call === left ? right : left;
  const name = calleeOf(call, doc);
  const args = argumentsOf(call);
  if (!args) return null;
  const negate = op === "!==";
  let fn: string | null = null;
  let fnArgs: string[] = [];
  let not = false;
  if (name === "strpos" && args.length === 2) {
    fnArgs = args.map((a) => text(doc, a));
    if (other.name === "Boolean" && text(doc, other).toLowerCase() === "false") {
      fn = "str_contains";
      not = !negate;
    } else if (integerValue(other, doc) === 0) {
      fn = "str_starts_with";
      not = negate;
    }
  } else if (name === "substr" && (args.length === 2 || args.length === 3)) {
    const haystack = text(doc, args[0]!);
    const needle = text(doc, other);
    const length = other.name === "String" ? literalLength(needle) : null;
    if (args.length === 3 && integerValue(args[1], doc) === 0) {
      const count = integerValue(args[2], doc);
      const strlen = calleeOf(args[2]!, doc) === "strlen" ? argumentsOf(args[2]!) : null;
      const sameNeedle =
        other.name === "VariableName" && strlen?.length === 1 && tokens(strlen[0]!, doc) === tokens(other, doc);
      if ((length && count === length) || sameNeedle) fn = "str_starts_with";
    } else if (args.length === 2 && length && negativeInteger(args[1]!, doc) === length) {
      fn = "str_ends_with";
    }
    fnArgs = [haystack, needle];
    not = negate;
  }
  if (!fn) return null;
  const callee = call.firstChild!.name === "QualifiedName" ? `\\${fn}` : fn;
  const insert = `${not ? "!" : ""}${callee}(${fnArgs.join(", ")})`;
  const original = name === "strpos" ? "strpos" : "substr";
  return {
    rule: "strFunctions",
    from: binary.from,
    to: binary.to,
    message: tx`'${original}()' can be replaced with '${fn}()'`,
    fix: tx`Replace with '${fn}()'`,
    insert,
  };
}

function dirnameFile(call: SyntaxNode, doc: Text): ModernCall | null {
  if (calleeOf(call, doc) !== "dirname") return null;
  const args = argumentsOf(call);
  if (!args || (args.length !== 1 && args.length !== 2)) return null;
  const file = args[0]!;
  if (file.name !== "Name" || text(doc, file).toUpperCase() !== "__FILE__") return null;
  let insert = "__DIR__";
  if (args.length === 2) {
    const levels = integerValue(args[1], doc);
    if (!levels) return null;
    const callee = text(doc, call.firstChild!);
    if (levels > 1) insert = levels === 2 ? `${callee}(__DIR__)` : `${callee}(__DIR__, ${levels - 1})`;
  }
  return {
    rule: "dirname",
    from: call.from,
    to: call.to,
    message: tx("'dirname(__FILE__)' can be replaced with '__DIR__'"),
    fix: tx("Replace with '__DIR__'"),
    insert,
  };
}

/** The single argument of `isset(x)`, or of `!isset(x)` with `negated`. */
function issetArgument(node: SyntaxNode, doc: Text): { arg: SyntaxNode; negated: boolean } | null {
  let negated = false;
  let call = node;
  if (node.name === "UnaryExpression") {
    const [op, operand] = childrenOf(node);
    if (!op || text(doc, op) !== "!" || !operand) return null;
    negated = true;
    call = operand;
  }
  if (calleeOf(call, doc) !== "isset") return null;
  const args = argumentsOf(call);
  return args?.length === 1 ? { arg: args[0]!, negated } : null;
}

/** Binds looser than `??`: needs parentheses as its right operand. */
function bindsLooserThanCoalesce(node: SyntaxNode, doc: Text): boolean {
  if (node.name === "ConditionalExpression") return true;
  if (node.name !== "BinaryExpression") return false;
  const op = node.getChild("LogicOp");
  return !!op && /^(?:and|or|xor)$/i.test(text(doc, op));
}

function issetCoalesce(ternary: SyntaxNode, doc: Text): ModernCall | null {
  if (hasCommentOrError(ternary)) return null;
  const parts = childrenOf(ternary);
  if (parts.length !== 5 || text(doc, parts[1]!) !== "?" || text(doc, parts[3]!) !== ":") return null;
  const [cond, , whenTrue, , whenFalse] = parts as SyntaxNode[];
  const isset = issetArgument(cond!, doc);
  if (!isset) return null;
  const value = isset.negated ? whenFalse! : whenTrue!;
  const fallback = isset.negated ? whenTrue! : whenFalse!;
  if (tokens(value, doc) !== tokens(isset.arg, doc)) return null;
  const right = text(doc, fallback);
  const insert = `${text(doc, isset.arg)} ?? ${bindsLooserThanCoalesce(fallback, doc) ? `(${right})` : right}`;
  return {
    rule: "issetCoalesce",
    from: ternary.from,
    to: ternary.to,
    message: tx("'isset' can be replaced with '??'"),
    fix: tx("Replace with '??'"),
    insert,
  };
}

/** Operands that `=== null` can follow without parentheses. */
const TIGHT = new Set([
  "VariableName",
  "MemberExpression",
  "SubscriptExpression",
  "CallExpression",
  "ScopedExpression",
  "ParenthesizedExpression",
  "Name",
  "QualifiedName",
  "String",
  "Integer",
  "Float",
  "Boolean",
  "ArrayExpression",
]);

/** Places where `$x === null` needs no parentheses. */
function looseContext(node: SyntaxNode, doc: Text): boolean {
  const parent = node.parent;
  if (!parent) return true;
  switch (parent.name) {
    case "ExpressionStatement":
    case "ReturnStatement":
    case "EchoStatement":
    case "ArgList":
    case "ParenthesizedExpression":
    case "ArrayExpression":
    case "ValuePair":
    case "MatchArm":
    case "AssignmentExpression":
    case "ConditionalExpression":
      return true;
    case "BinaryExpression": {
      const op = parent.getChild("LogicOp");
      return !!op && /^(?:&&|\|\||and|or|xor)$/i.test(text(doc, op));
    }
    default:
      return false;
  }
}

function isNull(call: SyntaxNode, doc: Text): ModernCall | null {
  if (calleeOf(call, doc) !== "is_null") return null;
  const args = argumentsOf(call);
  if (args?.length !== 1) return null;
  const arg = args[0]!;
  let node = call;
  let op = "===";
  const parent = call.parent;
  if (parent?.name === "UnaryExpression") {
    const [bang, operand] = childrenOf(parent);
    if (bang && text(doc, bang) === "!" && operand?.from === call.from) {
      node = parent;
      op = "!==";
    }
  }
  const value = TIGHT.has(arg.name) ? text(doc, arg) : `(${text(doc, arg)})`;
  const comparison = `${value} ${op} null`;
  return {
    rule: "isNull",
    from: node.from,
    to: node.to,
    message: tx`'is_null(...)' can be replaced with '${op} null'`,
    fix: tx`Replace with '${op} null'`,
    insert: looseContext(node, doc) ? comparison : `(${comparison})`,
  };
}

/** The call is in a method of a class, trait or enum, closures in it included. */
function inClassScope(node: SyntaxNode): boolean {
  for (let p = node.parent; p; p = p.parent) {
    if (p.name === "FunctionDefinition") return false;
    if (p.name === "MethodDeclaration") return p.parent?.name === "DeclarationList" || p.parent?.name === "EnumBody";
  }
  return false;
}

function getClass(call: SyntaxNode, doc: Text): ModernCall | null {
  if (calleeOf(call, doc) !== "get_class") return null;
  const args = argumentsOf(call);
  if (!args || args.length > 1) return null;
  const arg = args[0];
  let insert: string;
  let minLevel: number | undefined;
  if (!arg) {
    if (!inClassScope(call)) return null;
    insert = "self::class";
  } else if (arg.name !== "VariableName") {
    return null;
  } else if (text(doc, arg) === "$this") {
    if (!inClassScope(call)) return null;
    insert = "static::class";
  } else {
    insert = `${text(doc, arg)}::class`;
    minLevel = 8;
  }
  return {
    rule: "getClass",
    from: call.from,
    to: call.to,
    message: tx`'get_class()' can be replaced with '${insert}'`,
    fix: tx`Replace with '${insert}'`,
    insert,
    minLevel,
  };
}

const CASTS = new Map([
  ["intval", "int"],
  ["floatval", "float"],
  ["doubleval", "float"],
  ["strval", "string"],
  ["boolval", "bool"],
]);

/** Postfix operations that bind tighter than a cast when the call is their operand. */
const POSTFIX = new Set(["SubscriptExpression", "MemberExpression", "ScopedExpression", "CallExpression"]);

function typeCast(call: SyntaxNode, doc: Text): ModernCall | null {
  const name = calleeOf(call, doc);
  const type = name ? CASTS.get(name) : undefined;
  if (!type) return null;
  const args = argumentsOf(call);
  if (args?.length !== 1) return null;
  const arg = args[0]!;
  const tight = TIGHT.has(arg.name) || arg.name === "CastExpression" || arg.name === "UnaryExpression";
  const cast = `(${type}) ${tight ? text(doc, arg) : `(${text(doc, arg)})`}`;
  const parent = call.parent;
  const operand =
    parent &&
    parent.firstChild?.from === call.from &&
    (POSTFIX.has(parent.name) ||
      (parent.name === "BinaryExpression" && text(doc, parent.getChild("ArithOp") ?? call) === "**"));
  return {
    rule: "typeCast",
    from: call.from,
    to: call.to,
    message: tx`'${name}()' can be replaced with a '(${type})' cast`,
    fix: tx`Replace with '(${type})' cast`,
    insert: operand ? `(${cast})` : cast,
  };
}

const COMBINABLE = new Set(["+", "-", "*", "/", "%", "**", ".", "&", "|", "^", "<<", ">>", "??"]);
const TARGETS = new Set(["VariableName", "MemberExpression", "SubscriptExpression", "ScopedExpression"]);
const SIDE_EFFECTS = new Set(["CallExpression", "NewExpression", "UpdateExpression", "AssignmentExpression"]);

/** Reading `node` twice is the same as reading it once. */
function pure(node: SyntaxNode): boolean {
  let ok = true;
  node.cursor().iterate(({ name }) => {
    if (SIDE_EFFECTS.has(name)) ok = false;
  });
  return ok;
}

/** `$x = $x + 1` → `$x += 1`; `$x = $x . 'a' . 'b'` → `$x .= 'a' . 'b'`, as concatenation is associative. */
function combinedAssignment(assign: SyntaxNode, doc: Text): ModernCall | null {
  if (hasCommentOrError(assign)) return null;
  const [target, assignOp, value, ...extra] = childrenOf(assign);
  if (!target || !value || extra.length || text(doc, assignOp!) !== "=") return null;
  if (!TARGETS.has(target.name) || !pure(target) || value.name !== "BinaryExpression") return null;
  const op = text(doc, childrenOf(value)[1] ?? value);
  if (!COMBINABLE.has(op)) return null;
  const same = tokens(target, doc);
  let rest: number | null = null;
  for (let node: SyntaxNode | undefined = value; node?.name === "BinaryExpression";) {
    const [left, opNode] = childrenOf(node);
    if (!left || !opNode || text(doc, opNode) !== op) break;
    if (tokens(left, doc) === same) {
      rest = opNode.to;
      break;
    }
    node = op === "." ? left : undefined;
  }
  if (rest === null) return null;
  const insert = `${text(doc, target)} ${op}= ${doc.sliceString(rest, value.to).trim()}`;
  return {
    rule: "combinedAssignment",
    from: assign.from,
    to: assign.to,
    message: tx`Assignment can be replaced with '${op}='`,
    fix: tx`Replace with '${op}='`,
    insert,
    minLevel: op === "??" ? 7.4 : undefined,
  };
}

const ALIASES = new Map([
  ["sizeof", "count"],
  ["join", "implode"],
  ["chop", "rtrim"],
  ["is_integer", "is_int"],
  ["is_long", "is_int"],
  ["is_double", "is_float"],
  ["is_writeable", "is_writable"],
  ["key_exists", "array_key_exists"],
  ["fputs", "fwrite"],
  ["strchr", "strstr"],
  ["pos", "current"],
  ["ini_alter", "ini_set"],
  ["show_source", "highlight_file"],
  ["diskfreespace", "disk_free_space"],
]);

/** `sizeof($a)` → `count($a)`: only the name changes. */
function aliasFunction(call: SyntaxNode, doc: Text): ModernCall | null {
  const alias = calleeOf(call, doc);
  const fn = alias ? ALIASES.get(alias) : undefined;
  if (!fn || hasCommentOrError(call.firstChild!)) return null;
  const callee = call.firstChild!;
  const name = callee.name === "Name" ? callee : callee.lastChild!;
  return {
    rule: "aliasFunction",
    from: name.from,
    to: name.to,
    message: tx`'${alias}()' is an alias of '${fn}()'`,
    fix: tx`Replace with '${fn}()'`,
    insert: fn,
  };
}

/** `$a ? $a : $b` → `$a ?: $b`, when evaluating `$a` once instead of twice changes nothing. */
function shortTernary(ternary: SyntaxNode, doc: Text): ModernCall | null {
  if (hasCommentOrError(ternary)) return null;
  const parts = childrenOf(ternary);
  if (parts.length !== 5 || text(doc, parts[1]!) !== "?" || text(doc, parts[3]!) !== ":") return null;
  const [cond, , whenTrue, , whenFalse] = parts as SyntaxNode[];
  if (!pure(cond!) || tokens(cond!, doc) !== tokens(whenTrue!, doc)) return null;
  const right = text(doc, whenFalse!);
  const insert = `${text(doc, cond!)} ?: ${whenFalse!.name === "ConditionalExpression" ? `(${right})` : right}`;
  return {
    rule: "shortTernary",
    from: ternary.from,
    to: ternary.to,
    message: tx("Ternary can be replaced with '?:'"),
    fix: tx("Replace with '?:'"),
    insert,
  };
}

const CAST_TYPES: Record<string, string> = {
  int: "int",
  integer: "int",
  float: "float",
  double: "float",
  string: "string",
  binary: "string",
  bool: "bool",
  boolean: "bool",
  array: "array",
};

/** Literals that already have the cast's type. */
const LITERAL_TYPES: Record<string, string> = {
  Integer: "int",
  Float: "float",
  String: "string",
  Boolean: "bool",
  ArrayExpression: "array",
};

/** The normalized type of `(int) $x`, and its operand. */
function castOf(node: SyntaxNode, doc: Text): { type: string; operand: SyntaxNode } | null {
  if (node.name !== "CastExpression") return null;
  const close = node.getChild(")");
  const operand = node.lastChild;
  if (!close || !operand || operand.from < close.to) return null;
  const name = doc
    .sliceString(node.from + 1, close.from)
    .trim()
    .toLowerCase();
  const type = Object.hasOwn(CAST_TYPES, name) ? CAST_TYPES[name] : undefined;
  return type ? { type, operand } : null;
}

/** `(int) (int) $x` → `(int) $x`, `(int) 5` → `5`. */
function redundantCast(node: SyntaxNode, doc: Text): ModernCall | null {
  const cast = castOf(node, doc);
  if (!cast || hasCommentOrError(node)) return null;
  let inner = cast.operand;
  while (inner.name === "ParenthesizedExpression" && inner.firstChild?.nextSibling)
    inner = inner.firstChild.nextSibling;
  const already =
    castOf(inner, doc)?.type ?? (Object.hasOwn(LITERAL_TYPES, inner.name) ? LITERAL_TYPES[inner.name] : null);
  if (already !== cast.type) return null;
  return {
    rule: "redundantCast",
    from: node.from,
    to: node.to,
    message: tx`Redundant '(${cast.type})' cast`,
    fix: tx("Remove redundant cast"),
    insert: text(doc, cast.operand),
  };
}

function findingAt(node: SyntaxNode, doc: Text): ModernCall | null {
  switch (node.name) {
    case "BinaryExpression":
      return strFunction(node, doc);
    case "ConditionalExpression":
      return issetCoalesce(node, doc) ?? shortTernary(node, doc);
    case "CallExpression":
      return (
        dirnameFile(node, doc) ??
        isNull(node, doc) ??
        getClass(node, doc) ??
        typeCast(node, doc) ??
        aliasFunction(node, doc)
      );
    case "CastExpression":
      return redundantCast(node, doc);
    case "AssignmentExpression":
      return combinedAssignment(node, doc);
    default:
      return null;
  }
}

/** Every rewrite the project's language level allows in `state`, in document order. */
export function modernCalls(state: EditorState, tree: Tree = syntaxTree(state)): ModernCall[] {
  const { doc } = state;
  const parsed = tree.length;
  const out: ModernCall[] = [];
  const level = languageLevel();
  tree.iterate({
    enter(ref) {
      if (parsed < doc.length && ref.to >= parsed) return;
      const found = findingAt(ref.node, doc);
      if (found && (!level || level >= Math.max(RULES[found.rule].minLevel, found.minLevel ?? 0))) out.push(found);
    },
  });
  return out.sort((a, b) => a.from - b.from || b.to - a.to);
}

function apply(view: EditorView, found: ModernCall) {
  view.dispatch({
    changes: { from: found.from, to: found.to, insert: found.insert },
    selection: { anchor: found.from + found.insert.length },
    userEvent: "input",
    scrollIntoView: true,
  });
}

function intentionOf(view: EditorView, found: ModernCall, quickFix: boolean): ContributedIntention {
  const doc = view.state.doc;
  return {
    id: RULES[found.rule].intention,
    label: found.fix,
    icon: "bulb",
    quickFix,
    emphasis: quickFix,
    run: () => {
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      apply(view, found);
    },
  };
}

const editable = (view: EditorView) => !view.state.readOnly && !docOf(view)?.readOnly;

/** The rewrites of the expressions around the caret, innermost first. */
export function phpModernCallIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (!editable(view) || !state.selection.main.empty) return [];
  const head = state.selection.main.head;
  return modernCalls(state)
    .filter((found) => head >= found.from && head <= found.to)
    .reverse()
    .map((found) => intentionOf(view, found, isOn(found.rule)));
}

/** The fix for each reported expression of the diagnostic range `from..to`. */
export function phpModernCallFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  if (!editable(view)) return [];
  return modernCalls(view.state)
    .filter((found) => isOn(found.rule) && found.from === from && found.to === to)
    .map((found) => intentionOf(view, found, true));
}

class ModernCallsPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private releases: (() => void)[] = [];

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    const path = this.path;
    if (path) this.releases = RULE_IDS.map((rule) => holdFileDiagnostics(path, RULES[rule].producer));
    this.offProfile = subscribeInspectionProfile(() => this.schedule());
    this.schedule();
  }

  update(u: ViewUpdate) {
    if (u.docChanged) this.schedule();
  }

  destroy() {
    this.schedule.cancel();
    this.offProfile();
    for (const release of this.releases) release();
  }

  private run() {
    const ctx = docOf(this.view);
    if (!ctx || isLibrarySource(ctx) || !this.path) return;
    const state = this.view.state;
    const on = RULE_IDS.filter(isOn);
    const found = on.length ? modernCalls(state, ensureSyntaxTree(state, state.doc.length, 500) ?? undefined) : [];
    const profile = inspectionProfile();
    for (const rule of RULE_IDS) {
      const { producer, inspection } = RULES[rule];
      const items: Diagnostic[] = on.includes(rule)
        ? found
            .filter((f) => f.rule === rule)
            .map((f) => ({
              range: offsetsToRange(state.doc, f.from, f.to),
              severity: "info",
              message: f.message,
              source: "PHP",
              code: inspection,
            }))
        : [];
      setFileDiagnostics(this.path, producer, [...applyProfile(profile, producer, items)]);
    }
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }
}

/** Reports calls that newer PHP spells shorter, in PHP files. */
export function phpModernCallsExtension(): Extension {
  return ViewPlugin.fromClass(ModernCallsPlugin);
}
