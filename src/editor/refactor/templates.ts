/**
 * Per-language declaration templates and literal typing for the syntax-only
 * Introduce Variable / Constant. Only what is certain from the text: no type
 * inference beyond literals and plain constructor calls.
 */

const TS_JS = new Set(["typescript", "typescriptreact", "javascript", "javascriptreact"]);

export function isTsJs(language: string): boolean {
  return TS_JS.has(language);
}

/** Facts about the project / file a template depends on. */
export interface DeclContext {
  /** Java: language level ≥ 10 (`var`). */
  javaVar?: boolean;
  /** C: C23 (`auto`). */
  cAuto?: boolean;
  /** TS/JS: the file ends statements with `;`. */
  semicolons?: boolean;
  /** Explicit type for languages that need one (Java without `var`, C without `auto`). */
  type?: string | null;
}

export interface Declaration {
  text: string;
  /** Offset of the variable name within `text`. */
  nameOffset: number;
  /** How occurrences refer to the variable (`$name` in PHP). */
  reference: string;
  /** Offset of the name within `reference`. */
  referenceNameOffset: number;
  /** `text` ends with a statement terminator. */
  terminated: boolean;
}

export type DeclResult = { ok: true; decl: Declaration } | { ok: false; reason: string };

function build(prefix: string, name: string, middle: string, suffix: string, sigil = ""): Declaration {
  return {
    text: `${prefix}${sigil}${name}${middle}${suffix}`,
    nameOffset: prefix.length + sigil.length,
    reference: `${sigil}${name}`,
    referenceNameOffset: sigil.length,
    terminated: suffix.endsWith(";"),
  };
}

/** `T name` with C's `char *name` spacing. */
function typed(type: string): string {
  return type.endsWith("*") ? type : `${type} `;
}

export function variableDeclaration(language: string, name: string, expr: string, cx: DeclContext = {}): DeclResult {
  const ok = (decl: Declaration): DeclResult => ({ ok: true, decl });
  const v = (prefix: string, op: string, suffix = "") => ok(build(prefix, name, ` ${op} ${expr}`, suffix));
  switch (language) {
    case "java":
      if (cx.javaVar) return v("var ", "=", ";");
      if (cx.type) return v(typed(cx.type), "=", ";");
      return {
        ok: false,
        reason:
          "the type of the expression is unknown and `var` needs Java 10+ (set maven.compiler.release / sourceCompatibility, or wait for the language server)",
      };
    case "csharp":
      return v("var ", "=", ";");
    case "kotlin":
    case "scala":
      return v("val ", "=");
    case "swift":
      return v("let ", "=");
    case "rust":
      return v("let ", "=", ";");
    case "go":
      return v("", ":=");
    case "python":
    case "ruby":
    case "elixir":
      return v("", "=");
    case "lua":
      return v("local ", "=");
    case "php":
      return ok(build("", name, ` = ${expr}`, ";", "$"));
    case "cpp":
      return v("auto ", "=", ";");
    case "c":
      if (cx.cAuto) return v("auto ", "=", ";");
      if (cx.type) return v(typed(cx.type), "=", ";");
      return { ok: false, reason: "the type of the expression is unknown (`auto` needs C23)" };
    case "dart":
      return v("final ", "=", ";");
    case "zig":
      return v("const ", "=", ";");
    case "groovy":
      return v("def ", "=");
    default:
      if (TS_JS.has(language)) return v("const ", "=", cx.semicolons === false ? "" : ";");
      return { ok: false, reason: `not supported for ${language} without the language server` };
  }
}

/** A C# lambda with a parameter without a type (`x => …`, `async (a, b) => …`). */
function untypedLambda(text: string): boolean {
  const m = /^(?:(?:async|static)\b\s*)*(?:@?[\p{L}\p{N}_]+|\(([^()]*)\))\s*=>/u.exec(text);
  if (!m) return false;
  if (m[1] === undefined) return true;
  return m[1]
    .replace(/<[^=]*>/g, "")
    .split(",")
    .some((parameter) => /^\s*@?[\p{L}\p{N}_]+\s*$/u.test(parameter));
}

/** `text` without its innermost brackets, then those around them: the commas in `(Int, Int) => Int` separate no parameters. */
function withoutBrackets(text: string): string {
  const rest = text.replace(/\([^(){}]*\)|\[[^[\]{}]*\]|<[^<>(){}]*>/g, "");
  return rest === text ? text : withoutBrackets(rest);
}

/** Whether one of the comma-separated `parameters` has no type. */
function lacksType(parameters: string): boolean {
  const list = withoutBrackets(parameters);
  return !!list.trim() && list.split(",").some((parameter) => !parameter.includes(":"));
}

const NAME = String.raw`[\p{L}\p{N}_$\x60]+`;
/** Parameters in parentheses, whose types may have parentheses of their own. */
const PARAMETERS = String.raw`\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)`;
/** `{ a, b ->`, `{ (a, b) ->`, `{ a: Int ->`, `{ ->`. */
const KOTLIN_LAMBDA = new RegExp(String.raw`^\{\s*(?:(?:${NAME}|\([^()]*\))\s*(?:,|->|:(?!:))|->)`, "u");
/** `{ a, b ->`, `{ (a, b) ->`. */
const KOTLIN_UNTYPED = new RegExp(String.raw`^\{\s*(?:${NAME}|\([^()]*\))\s*(?:,|->)`, "u");
/** `{ a: Int, b ->` in text without brackets. */
const KOTLIN_LATER_UNTYPED = new RegExp(String.raw`^\{\s*${NAME}\s*:(?!:)[^{}]*,\s*${NAME}\s*(?:,|->)`, "u");
/** `{ a, b in`, `{ (a: Int) -> Int in`, `{ [weak self] a in`. */
const SWIFT_LAMBDA = new RegExp(
  String.raw`^\{\s*(?:@[\w.]+\s+)*(?:\[[^\]]*\]\s*)?(?:${PARAMETERS}|${NAME}(?:\s*,\s*${NAME})*)` +
    String.raw`\s*(?:async\b\s*)?(?:throws\b\s*)?(?:->[^{}\n]*?\s)?\s*\bin\b`,
  "u",
);
/** `x =>`, `implicit x =>`, `(a, b) =>`; `x: Int =>` is one only right inside braces. */
const SCALA_LAMBDA = new RegExp(String.raw`^(?:implicit\s+)?(?:${NAME}\s*(?:=>|:)|${PARAMETERS}\s*=>)`, "u");

/** Whether the Kotlin or Swift lambda `text` names its parameters, so `it` / `$0` in it isn't its own. */
export function namesParameters(language: string, text: string): boolean {
  return (language === "swift" ? SWIFT_LAMBDA : KOTLIN_LAMBDA).test(text);
}

/** `_ + 1`, `_.name`, `f(_, 1)` in Scala: a function of the `_`. In `xs.map(_ + 1)` only the argument is one. */
function isPlaceholderFunction(kind: string, expression: string): boolean {
  // `f(_)` is `f` as a function, whose parameters have types.
  const text = kind === "call_expression" ? expression.replace(/\(\s*_(?:\s*,\s*_)*\s*\)$/, "") : expression;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "_" && !/[\p{L}\p{N}_$]/u.test((text[i - 1] ?? "") + (text[i + 1] ?? ""))) {
      const argument = /[(,]\s*$/.test(text.slice(0, i)) && /^\s*[,)]/.test(text.slice(i + 1));
      if (depth === 0 || (depth === 1 && argument)) return true;
    }
  }
  return false;
}

/**
 * The expression gets its type from the place it is used in (`null`, a Java lambda, C#'s `new()`),
 * so a declaration that infers the type from it does not compile. `text` comes without
 * strings, comments and the parentheses around it.
 */
export function typedByUse(language: string, kind: string, text: string): boolean {
  switch (language) {
    case "java":
      return /^(null_literal|lambda_expression|method_reference)$/.test(kind);
    case "csharp":
      if (kind === "lambda_expression") return untypedLambda(text);
      if (kind === "anonymous_method_expression") return /^(?:(?:async|static)\s+)*delegate\s*\{/.test(text);
      if (kind === "default_expression") return text === "default";
      return /^(null_literal|implicit_object_creation_expression|collection_expression|initializer_expression)$/.test(
        kind,
      );
    case "go":
      return kind === "nil";
    case "cpp":
      // `auto x = NULL` is an integer, which no longer converts to a pointer; `nullptr` still does.
      return kind === "null" && text === "NULL";
    case "kotlin":
      if (kind === "anonymous_function") {
        const parameters = new RegExp(`^fun\\s*${PARAMETERS}`).exec(text);
        return !!parameters && lacksType(parameters[1]!);
      }
      return (
        kind === "lambda_literal" && (KOTLIN_UNTYPED.test(text) || KOTLIN_LATER_UNTYPED.test(withoutBrackets(text)))
      );
    case "swift": {
      if (kind === "nil_literal") return true;
      // `.red`, `.init(x: 1)`, `\.name`, `&x`.
      if (/^(prefix|call|navigation)_expression$/.test(kind)) return /^(?:\\?\.|&)/.test(text);
      // `[]`, `[:]`, `[.red]`; `[ ]` is what is left of `["a"]`.
      if (/^(array|dictionary)_literal$/.test(kind)) return /^\[(?::?\]|\s*\.)/.test(text);
      const lambda = kind === "lambda_literal" && SWIFT_LAMBDA.exec(text);
      return !!lambda && (lambda[1] === undefined || lacksType(lambda[1]));
    }
    case "scala": {
      if (/^(infix|prefix|postfix|field|call|instance|tuple)_expression$|^generic_function$/.test(kind)) {
        return isPlaceholderFunction(kind, text);
      }
      if (kind !== "lambda_expression") return false;
      const lambda = SCALA_LAMBDA.exec(text);
      return !!lambda && (lambda[1] === undefined || lacksType(lambda[1]));
    }
    default:
      return false;
  }
}

/**
 * Python constructor mode: `receiver.name = expr`. The name is the attribute
 * after `receiver.`, and occurrences refer to `receiver.name`.
 */
export function fieldDeclaration(receiver: string, name: string, expr: string): Declaration {
  const prefix = `${receiver}.`;
  return {
    text: `${prefix}${name} = ${expr}`,
    nameOffset: prefix.length,
    reference: `${prefix}${name}`,
    referenceNameOffset: prefix.length,
    terminated: false,
  };
}

export function constantDeclaration(language: string, name: string, expr: string, cx: DeclContext = {}): DeclResult {
  const ok = (prefix: string, suffix = ""): DeclResult => ({
    ok: true,
    decl: build(prefix, name, ` = ${expr}`, suffix),
  });
  switch (language) {
    case "java":
      if (!cx.type)
        return { ok: false, reason: "a constant needs a type; only literals are typed without the language server" };
      return ok(`private static final ${typed(cx.type)}`, ";");
    case "python":
      return ok("");
    case "kotlin":
      return ok("private const val ");
    default:
      if (TS_JS.has(language)) return ok("const ", cx.semicolons === false ? "" : ";");
      return { ok: false, reason: `Introduce Constant is not supported for ${language} without the language server` };
  }
}

/** Languages whose block-level expression statements discard their value. */
const STATEMENT_VALUE_DISCARDED = new Set([
  "java",
  "csharp",
  "python",
  "go",
  "c",
  "cpp",
  "php",
  "dart",
  "lua",
  "zig",
  ...TS_JS,
]);

/**
 * May an expression statement that consists of exactly the extracted
 * expression be replaced by the declaration (IDEA: `foo();` → `var x = foo();`)?
 * Not where a trailing expression is the block's value (Rust tail
 * expressions, Kotlin / Scala / Ruby / Elixir / Swift blocks).
 */
export function replacesBareStatement(language: string, statementKind: string): boolean {
  if (language === "rust") return statementKind === "expression_statement";
  return STATEMENT_VALUE_DISCARDED.has(language);
}

const JAVA_INT = /^(0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*)([lL]?)$/;
const JAVA_FLOAT = /^(\d[\d_]*\.?[\d_]*([eE][+-]?\d+)?|\.\d[\d_]*([eE][+-]?\d+)?)([fFdD]?)$/;

function numericType(text: string, intTypes: [string, string], floatTypes: [string, string]): string | null {
  const t = text.replace(/^-\s*/, "");
  const i = JAVA_INT.exec(t);
  if (i) return i[2] ? intTypes[1] : intTypes[0];
  const f = JAVA_FLOAT.exec(t);
  if (f && /[.eEfFdD]/.test(t)) return /[fF]$/.test(t) ? floatTypes[1] : floatTypes[0];
  return null;
}

/**
 * Is `kind`/`text` a literal (optionally negated number) whose value does not
 * depend on anything in scope? Interpolating strings are not.
 */
export function isLiteral(language: string, kind: string, text: string): boolean {
  const t = text.trim();
  const negNumber = /^-\s*[\d.]/.test(t) && /unary|prefix/.test(kind);
  switch (language) {
    case "java":
      return negNumber || (/_literal$/.test(kind) && kind !== "null_literal") || kind === "true" || kind === "false";
    case "python":
      if (negNumber) return true;
      if (kind === "string" || kind === "concatenated_string") return !/(^|["'\s])[rRbBuU]*[fF][rRbB]*["']/.test(t);
      return ["integer", "float", "true", "false"].includes(kind);
    case "kotlin":
      if (negNumber) return true;
      if (kind === "string_literal") return !t.includes("$");
      if (kind === "identifier" || kind === "boolean_literal") return t === "true" || t === "false";
      return /^(number|float|character|integer|real|hex|bin|long|unsigned)_literal$/.test(kind);
    case "c":
    case "cpp":
      return negNumber || ["string_literal", "char_literal", "number_literal", "true", "false"].includes(kind);
    default:
      if (TS_JS.has(language)) {
        if (negNumber) return true;
        if (kind === "template_string") return !t.includes("${");
        return ["string", "number", "true", "false", "regex"].includes(kind);
      }
      return false;
  }
}

const C_INT = /^(0[xX][\da-fA-F]+|0[bB][01]+|\d+)([lL]{0,2})$/;
const C_PLAIN_CHAR = /^'(?:[^\\\u0080-\uffff]|\\(?:[0-7]{1,3}|x[\da-fA-F]+|.))'$/;

/**
 * Type of a C integer literal without a `U` suffix, with `longs` `L`s. `long` is 32 bits on
 * Windows and 64 elsewhere, so a value past 32 bits gets `long long`, which holds it on both.
 */
function cIntegerType(digits: string, longs: number): string | null {
  const octal = /^0\d/.test(digits);
  if (octal && /[89]/.test(digits)) return null;
  const value = BigInt(octal ? `0o${digits.slice(1)}` : digits);
  // Only hex, octal and binary literals may take an unsigned type.
  const decimal = /^\d+$/.test(digits) && !octal;
  if (longs < 2 && value < 2n ** 31n) return longs ? "long" : "int";
  if (!longs && !decimal && value < 2n ** 32n) return "unsigned int";
  if (value < 2n ** 63n) return "long long";
  return !decimal && value < 2n ** 64n ? "unsigned long long" : null;
}

/** `'ab'` is an int; `L'a'` and the other prefixes have types that need a header. */
function cCharType(text: string): string | null {
  if (!text.startsWith("'")) return null;
  return C_PLAIN_CHAR.test(text) ? "char" : "int";
}

/** Java / C type of a literal, or null when it has none (or is not a literal). */
export function literalType(language: string, kind: string, text: string): string | null {
  if (!isLiteral(language, kind, text)) return null;
  const t = text.trim();
  if (language === "java") {
    if (kind === "string_literal") return "String";
    if (kind === "character_literal") return "char";
    if (kind === "true" || kind === "false") return "boolean";
    return numericType(t, ["int", "long"], ["double", "float"]);
  }
  if (language === "c") {
    if (kind === "string_literal") return /^[LuU]"/.test(t) ? null : "const char *";
    if (kind === "char_literal") return cCharType(t);
    if (kind === "true" || kind === "false") return null;
    const n = t.replace(/^-\s*/, "");
    const int = C_INT.exec(n);
    if (int) return cIntegerType(int[1]!, int[2]!.length);
    return numericType(n, ["int", "long"], ["double", "float"]);
  }
  return null;
}

/** Java type of a plain constructor call / array creation (`new Foo(…)`, `new int[3]`); null with `<>` or a class body. */
export function javaConstructedType(text: string): string | null {
  const t = text.trim();
  const arr = /^new\s+([\w$.]+)\s*((?:\[[^\]]*\]\s*)+)(\{[\s\S]*\})?$/.exec(t);
  if (arr) return `${arr[1]}${"[]".repeat((arr[2]!.match(/\[/g) ?? []).length)}`;
  const obj = /^new\s+([\w$.]+(?:\s*<[\w$.,\s?<>[\]]+>)?)\s*\(/.exec(t);
  if (!obj || !t.endsWith(")")) return null;
  // The argument list must be the one closing the expression (no `{ … }` body, no chained call).
  let depth = 0;
  for (let i = obj[0].length - 1; i < t.length; i++) {
    if (t[i] === "(") depth++;
    else if (t[i] === ")" && --depth === 0 && i !== t.length - 1) return null;
  }
  return obj[1]!.replace(/\s+/g, "");
}

/**
 * The name an expression ends in — the last call's method (`a.b().c(0)` → `c`) or the last
 * name (`a.b` → `b`) — with its offset in `text`. Null when it ends in something else.
 */
export function trailingName(text: string): { name: string; index: number } | null {
  let end = text.trimEnd().length;
  if (text[end - 1] === ")") {
    // Back to the `(` that opens the trailing argument list.
    let depth = 0;
    let i = end - 1;
    for (; i >= 0; i--) {
      if (text[i] === ")") depth++;
      else if (text[i] === "(" && --depth === 0) break;
    }
    if (i < 0) return null;
    end = text.slice(0, i).trimEnd().length;
  }
  const m = /[A-Za-z_$][\w$]*$/.exec(text.slice(0, end));
  return m ? { name: m[0], index: m.index } : null;
}

/**
 * Type of a Java expression from a jdtls-style hover (```java\nString java.lang.String.trim()\n```
 * or `String name`), for a call / name ending in `name`. Null when unclear.
 */
export function javaTypeFromHover(hover: string, name: string): string | null {
  const code = /```(?:java)?\n([\s\S]*?)```/.exec(hover)?.[1] ?? hover;
  const line = code
    .split("\n")
    .find((l) => l.trim())
    ?.trim();
  if (!line) return null;
  const at = new RegExp(`(^|[\\s.])${name.replace(/\$/g, "\\$")}\\s*(\\(|$|\\s|-)`).exec(line);
  if (!at) return null;
  let before = line.slice(0, at.index + at[1]!.length).trim();
  before = before.replace(/\s*[\w$.]+\.$/, "").trim(); // owner: `java.lang.String.`
  before = before.replace(/^((public|protected|private|static|final|abstract|synchronized|native|default)\s+)+/, "");
  before = before.replace(/^<[^>]*>\s*/, "");
  if (!before || before === "void") return null;
  return /^[\w$.]+(\s*<[\w$.,\s?<>[\]]*>)?(\[\])*$/.test(before) ? before : null;
}
