/**
 * Smart Keys › Enter › Insert documentation comment stub: Enter right after a `/**` that opens a
 * new comment closes it, the caret on the summary line. In PHP the stub of a function lists its
 * parameters (`@param`) and return type (`@return`), as PhpStorm does; in Java a method's,
 * constructor's or generic type's parameters, return value and exceptions, as IDEA does, also below
 * a `///` that opens a Markdown comment (JEP 467); in
 * JavaScript / TypeScript a function's parameters and result, as WebStorm does.
 */
import { ensureSyntaxTree, language, syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { EditorSelection, type EditorState } from "@codemirror/state";
import { EditorView, type Command } from "@codemirror/view";
import { DOC_PAIRED_ELEMENTS } from "./docCommentTags";
import {
  JAVA_DOC_TEMPLATE_NAMES,
  javaDocTemplate,
  javaDocTemplateUser,
  renderJavaDocTemplate,
} from "@/platform/javaDocTemplates";
import { useProject } from "@/platform/project";

/** `@param` / `@return` lines for the PHP function declared in `text` (the code below the `/**`). */
export function phpDocTags(text: string): string[] {
  const m =
    /^\s*(?:#\[[^\]]*\]\s*)*(?:(?:abstract|final|public|protected|private|static)\s+)*function\s+&?\s*(\w+)\s*\(/.exec(
      text,
    );
  if (!m) return [];
  let depth = 1;
  let i = m[0].length;
  for (; i < text.length && depth > 0; i++) {
    const c = text[i];
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
  }
  if (depth > 0) return [];
  const tags = splitTopLevel(text.slice(m[0].length, i - 1)).flatMap((param) => {
    const p =
      /^(?:#\[[^\]]*\]\s*)*(?:(?:(?:public|protected|private)(?:\(set\))?|readonly)\s+)*([^$=.]*?)\s*(\.\.\.)?\s*(\$\w+)/.exec(
        param.trim(),
      );
    if (!p) return [];
    // `&$x` passes by reference: the `&` belongs to no type (`Foo&Bar` is an intersection).
    const type = p[1]!.replace(/&\s*$/, "").trim().replace(/\s+/g, " ");
    const name = (p[2] ?? "") + p[3];
    return [type ? `@param ${type} ${name}` : `@param ${name}`];
  });
  const ret = /^\s*:\s*([?\w\\|&() ]+?)\s*(?:\{|;|$)/.exec(text.slice(i));
  const type = ret?.[1]?.trim();
  if (type && type !== "void" && m[1] !== "__construct") tags.push(`@return ${type}`);
  return tags;
}

/** Index just past the bracket matching the one at `open` (`(` / `<`), else -1. */
function closing(text: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "<": ">", "[": "]" };
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (pairs[c]) stack.push(pairs[c]!);
    else if (c === stack[stack.length - 1]) {
      stack.pop();
      if (!stack.length) return i + 1;
    }
  }
  return -1;
}

const JAVA_MODIFIERS =
  /^(public|protected|private|static|final|abstract|synchronized|native|default|strictfp|sealed|non-sealed|transient|volatile)\s+/;

/** Drops leading annotations (`@Override`, `@SuppressWarnings("x")`) and modifiers. */
function javaDeclaration(text: string): string {
  let s = text.trimStart();
  for (;;) {
    const a = /^@(?!interface\b)[\p{ID_Continue}$.]+\s*/u.exec(s);
    if (a) {
      s = s.slice(a[0].length);
      if (s.startsWith("(")) {
        const end = closing(s, 0);
        if (end < 0) return "";
        s = s.slice(end);
      }
      s = s.trimStart();
      continue;
    }
    const m = JAVA_MODIFIERS.exec(s);
    if (!m) return s;
    s = s.slice(m[0].length);
  }
}

const C_SPECIFIERS =
  /^(static|inline|extern|virtual|explicit|constexpr|consteval|friend|const|volatile|struct|enum|union|\[\[[^\]]*\]\])\s+/;

/** Words of a C / C++ parameter that alone are not its type, so what follows them may be: `const Foo`, `_In_ HWND`. */
const C_QUALIFIER =
  /^(?:const|volatile|register|restrict|__restrict|__restrict__|_Nonnull|_Nullable|_Atomic|_[A-Z]\w*_|struct|enum|union|class|typename)$/;
/** Words that end an unnamed parameter's type: `unsigned int`. */
const C_BUILTIN_TYPE =
  /^(?:void|bool|_Bool|char|wchar_t|char8_t|char16_t|char32_t|short|int|long|float|double|signed|unsigned|__int64|__int128|auto)$/;

/** The name of the C / C++ parameter `param`, null when it has none (`const Foo`, `int (*)(int)`). */
function cParamName(param: string): string | null {
  // The empty comments are the ones `withoutLiterals` keeps: `Foo /**/`, `Foo *out /**/`.
  let s = param.replace(/\[\[.*?\]\]|\/\*\*\//gs, " ");
  // Template arguments hold types and expressions of their own.
  for (let prev = ""; prev !== s;) {
    prev = s;
    s = s.replace(/<[^<>]*>/g, " ");
  }
  s = s.replace(/=.*$/s, "").trim();
  // `int (*cmp)(int, int)`, `int (&row)[3]`, `int (Foo::*method)(int)`, `void (^done)(int)`.
  const nested = /^[^(]*\(\s*(?:[\w:]+\s*)?[*&^]([\w\s*&^]*)(?:\[[^\]]*\]\s*)*\)\s*[([]/.exec(s);
  if (nested) {
    const name = /\w+(?=\s*$)/.exec(nested[1]!)?.[0];
    return name && !C_QUALIFIER.test(name) ? name : null;
  }
  const name = /(\w+)\s*(?:\[[^\]]*\]\s*)*$/.exec(s);
  if (!name || C_QUALIFIER.test(name[1]!) || C_BUILTIN_TYPE.test(name[1]!)) return null;
  const type = s.slice(0, name.index);
  return !type.endsWith("::") && type.match(/\w+/g)?.some((w) => !C_QUALIFIER.test(w)) ? name[1]! : null;
}

/**
 * Doxygen tags for the C / C++ function declared at the start of `text`: `@param` per named
 * parameter (default values and arrays dropped, `void` and `...` skipped) and `@return` unless it
 * returns `void` or is a constructor / destructor. A type, a call or a statement gets none.
 */
export function cDocTags(text: string): string[] {
  let s = text.trimStart();
  if (/^template\s*</.test(s)) {
    const end = closing(s, s.indexOf("<"));
    if (end < 0) return [];
    s = s.slice(end).trimStart();
  }
  for (let m = C_SPECIFIERS.exec(s); m; m = C_SPECIFIERS.exec(s)) s = s.slice(m[0].length);
  const open = s.indexOf("(");
  if (open < 0) return [];
  const head = s.slice(0, open).trim();
  // `Type name`, `Type *name`, `Type Class::name`, or a lone `Name` / `~Name` for constructors.
  const m = /^(?:([\w:<>,\s*&]+?)\s*([*&]+\s*|\s+))?((?:[\w:]*(?:<[^()]*>)?::)?~?\w+)$/.exec(head);
  const statement = /^(return|if|while|for|switch|sizeof|case|else|do|new|delete|throw|goto)$/;
  if (!m || statement.test(m[3]!) || statement.test((m[1] ?? "").trim().split(/\s+/)[0]!)) return [];
  const end = closing(s, open);
  if (
    end < 0 ||
    !/^\s*(const\s*)?(noexcept\s*)?(override\s*)?(final\s*)?(->\s*[^{;]+)?(:[^{;]*)?(=\s*(0|default|delete)\s*)?\s*(\{|;|$)/.test(
      s.slice(end),
    )
  )
    return [];
  const list = splitTopLevel(s.slice(open + 1, end - 1), true);
  // `unsigned count(0);` is a variable.
  if (list.some((p) => /^\s*[-\d"']/.test(p))) return [];
  const params = list.flatMap((p) => cParamName(p) ?? []);
  const tags = params.map((n) => `@param ${n}`);
  const returnType = (m[1] ?? "").trim();
  if (returnType && !(returnType === "void" && !(m[2] ?? "").includes("*"))) tags.push("@return");
  return tags;
}

/** Type parameter names of `<T extends A, U>`. */
function typeParams(list: string): string[] {
  return splitTopLevel(list.slice(1, -1), true).flatMap((p) => /^\s*([\p{ID_Continue}$]+)/u.exec(p)?.[1] ?? []);
}

/** Parameter names of `(final int a, Map<K, V>... b)`, without a method's receiver (`Foo this`). */
function paramNames(list: string): string[] {
  return splitTopLevel(list.slice(1, -1), true)
    .flatMap((p) => /([\p{ID_Continue}$]+)\s*(\[\s*\]\s*)*$/u.exec(p)?.[1] ?? [])
    .filter((name) => name !== "this");
}

/** Whether `(…)` declares parameters (`Type name`), not the arguments of an enum constant or a call. */
function declaresParams(list: string): boolean {
  const params = splitTopLevel(list.slice(1, -1), true);
  return (
    !params.length ||
    params.some((param) => {
      const bare = javaDeclaration(param)
        .replace(/@[\p{ID_Continue}$.]+(?:\s*\([^()]*\))?/gu, " ") // on a part of the type: `Map.@Nullable Entry`, `String @Nullable []`
        .replace(/<.*>/s, " ")
        .replace(/\[\s*\]|\.{3}/g, " ")
        .replace(/\s*\.\s*/g, ".");
      return /^[\p{L}_$][\p{L}\p{N}_$.]*\s+[\p{L}_$][\p{L}\p{N}_$.]*$/u.test(bare.trim());
    })
  );
}

interface JavaDocDeclaration {
  kind: "class" | "constructor" | "method" | "field";
  recordComponents: string[];
  typeParams: string[];
  params: string[];
  returnType: string;
  throws: string[];
  overriding: boolean;
}

function javaDeclarationInfo(text: string): { declaration: string; overriding: boolean } {
  let s = text.trimStart();
  let overriding = false;
  for (;;) {
    const annotation = /^@(?!interface\b)[\p{ID_Continue}$.]+\s*/u.exec(s);
    if (annotation) {
      if (/^@Override\b/.test(annotation[0])) overriding = true;
      s = s.slice(annotation[0].length);
      if (s.startsWith("(")) {
        const end = closing(s, 0);
        if (end < 0) return { declaration: "", overriding };
        s = s.slice(end);
      }
      s = s.trimStart();
      continue;
    }
    const modifier = JAVA_MODIFIERS.exec(s);
    if (!modifier) return { declaration: s, overriding };
    s = s.slice(modifier[0].length);
  }
}

function javaDocDeclaration(text: string): JavaDocDeclaration | null {
  const { declaration, overriding } = javaDeclarationInfo(text);
  // The empty comments are the ones `withoutLiterals` keeps; one in front already documents the code.
  const s = declaration.replace(/(?!^)\/\*\*\//g, " ");
  const type = /^(class|interface|record|enum|@interface)\s+[\p{ID_Continue}$]+\s*/u.exec(s);
  if (type) {
    let rest = s.slice(type[0].length);
    let typeParameters: string[] = [];
    if (rest.startsWith("<")) {
      const end = closing(rest, 0);
      if (end < 0) return null;
      typeParameters = typeParams(rest.slice(0, end));
      rest = rest.slice(end).trimStart();
    }
    let recordComponents: string[] = [];
    // A record's components come first, as IDEA lists them.
    if (type[1] === "record" && rest.startsWith("(")) {
      const end = closing(rest, 0);
      if (end > 0) recordComponents = paramNames(rest.slice(0, end));
    }
    return {
      kind: "class",
      recordComponents,
      typeParams: typeParameters,
      params: [],
      returnType: "void",
      throws: [],
      overriding: false,
    };
  }
  let rest = s;
  let typeParameters: string[] = [];
  if (rest.startsWith("<")) {
    const end = closing(rest, 0);
    if (end < 0) return null;
    typeParameters = typeParams(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  const open = rest.indexOf("(");
  if (open < 0)
    return {
      kind: "field",
      recordComponents: [],
      typeParams: [],
      params: [],
      returnType: "void",
      throws: [],
      overriding: false,
    };
  const head = rest.slice(0, open).trim();
  // `Type name` for a method, a lone `Name` for a constructor; anything else is not a declaration.
  const m = /^(?:([\p{ID_Continue}$.]+(?:\s*<.*>)?(?:\s*\[\s*\])*)\s+)?([\p{ID_Continue}$]+)$/u.exec(head);
  if (!m || /^(return|throw|new|else|case|yield|assert)$/.test(m[1] ?? "")) return null;
  const end = closing(rest, open);
  if (end < 0) return null;
  const returnType = m[1] ?? "";
  const params = rest.slice(open, end);
  if (!returnType && !declaresParams(params)) return null;
  const throws = /^\s*throws\s+([\p{ID_Continue}$.,\s<>]+?)\s*(?:\{|;|$)/u.exec(rest.slice(end));
  return {
    kind: returnType ? "method" : "constructor",
    recordComponents: [],
    typeParams: typeParameters,
    params: paramNames(params),
    returnType: returnType || "void",
    throws: throws ? splitTopLevel(throws[1]!, true).map((t) => t.trim()) : [],
    overriding: returnType ? overriding : false,
  };
}

/** `@param` / `@return` / `@throws` lines for the Java declaration in `text` (the code below the `/**`). */
export function javaDocTags(text: string): string[] {
  const declaration = javaDocDeclaration(text);
  if (!declaration || declaration.kind === "field") return [];
  if (declaration.kind === "class") {
    return [
      ...declaration.recordComponents.map((name) => `@param ${name}`),
      ...declaration.typeParams.map((name) => `@param <${name}>`),
    ];
  }
  const tags = [
    ...declaration.params.map((name) => `@param ${name}`),
    ...declaration.typeParams.map((name) => `@param <${name}>`),
  ];
  if (declaration.kind === "method" && declaration.returnType !== "void") tags.push("@return");
  tags.push(...declaration.throws.map((name) => `@throws ${name}`));
  return tags;
}

/** The comment body lines for `/**` + Enter, following the editable JavaDoc code templates. */
export function javaDocCommentLines(text: string): string[] {
  const declaration = javaDocDeclaration(text);
  if (!declaration) return [];
  const templateName =
    declaration.kind === "class"
      ? JAVA_DOC_TEMPLATE_NAMES.class
      : declaration.kind === "field"
        ? JAVA_DOC_TEMPLATE_NAMES.field
        : declaration.kind === "constructor"
          ? JAVA_DOC_TEMPLATE_NAMES.constructor
          : declaration.overriding
            ? JAVA_DOC_TEMPLATE_NAMES.overridingMethod
            : JAVA_DOC_TEMPLATE_NAMES.method;
  const template = javaDocTemplate(templateName);
  if (template === undefined) return [];
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const project = useProject.getState().project;
  return renderJavaDocTemplate(template, {
    RECORD_COMPONENTS: declaration.recordComponents,
    TYPE_PARAMS: declaration.typeParams,
    PARAMS: declaration.params,
    PARAMS_INHERITED: [],
    THROWS: declaration.throws,
    RETURN_TYPE: declaration.returnType,
    USER: javaDocTemplateUser(),
    PROJECT_NAME: project?.name ?? "",
    DATE: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    TIME: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    YEAR: String(now.getFullYear()),
  });
}

function splitTopLevel(params: string, angles = false): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < params.length; i++) {
    const c = params[i];
    if (c === "(" || c === "[" || (angles && c === "<")) depth++;
    else if (c === ")" || c === "]" || (angles && c === ">")) depth--;
    else if (c === "," && depth === 0) {
      out.push(params.slice(start, i));
      start = i + 1;
    }
  }
  out.push(params.slice(start));
  return out.filter((p) => p.trim());
}

/** Splits `params` at top-level commas (any bracket, `<>` included). */
function splitParams(params: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < params.length; i++) {
    const c = params[i]!;
    if ("([{<".includes(c)) depth++;
    else if (")]}>".includes(c) && params[i - 1] !== "=") depth--;
    else if (c === "," && depth === 0) {
      out.push(params.slice(start, i));
      start = i + 1;
    }
  }
  out.push(params.slice(start));
  return out.map((p) => p.trim()).filter(Boolean);
}

/** The parameter list after the `(` at `open` in `text`, and what follows it; null when unclosed. */
function paramList(text: string, open: number): { params: string; after: string } | null {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return { params: text.slice(open + 1, i), after: text.slice(i + 1) };
  }
  return null;
}

/** The JSDoc type of a default value (`= "a"`, `= 1`, `= []`, `= new Map()`), when it shows one. */
function defaultType(value: string): string | undefined {
  if (/^["'`]/.test(value)) return "string";
  if (/^-?\.?\d[\w.]*$/.test(value)) return value.endsWith("n") ? "bigint" : "number";
  if (/^(true|false)$/.test(value)) return "boolean";
  if (value.startsWith("[")) return "Array";
  if (value.startsWith("{")) return "Object";
  return /^new\s+([\w$.]+)/.exec(value)?.[1];
}

const STRINGS_AND_COMMENTS = new RegExp(
  [
    /\b\d\w*(?:'\w+)+/, // a C++ number with digit separators (`1'000`), kept
    /(?:[=(,:[!&|?{;]|=>|\breturn)\s*\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\//, // a JavaScript regex where a value starts
    /\/\/[^\n]*/,
    /\/\*[\s\S]*?\*\//,
    /"""(?:\\.|[^\\])*?"""/, // a Java text block
    /R"([^\s()\\]*)\([\s\S]*?\)\1"/, // a C++ raw string
    /"(?:\\.|[^"\\\n])*"/,
    /'(?:\\.|[^'\\\n])*'/,
    /`(?:\\.|[^`\\])*`/,
  ]
    .map((r) => r.source)
    .join("|"),
  "g",
);

/**
 * Code with string literals emptied and comments blanked, so their text is not read as code. A
 * block comment where a parameter's name could end stays as an empty one: in C++ `f(Event /*e*\/)`
 * it stands for the name. A comment that `code` starts with stays whole, as what follows it already
 * has its comment.
 */
// A text scan, not a parse: a PHP string over several lines or a template nested in a `${}` can mislead it.
function withoutLiterals(code: string): string {
  const start = code.length - code.trimStart().length;
  return code.replace(STRINGS_AND_COMMENTS, (m, _delimiter, at: number) => {
    if (/^\d/.test(m)) return m;
    if (/^R?["'`]/.test(m)) return '""';
    if (!m.startsWith("/")) return `${m.slice(0, m.indexOf("/"))}/ /`;
    if (at === start) return m;
    return m.startsWith("/*") && /^\s*[,)=[]/.test(code.slice(at + m.length)) ? "/**/" : " ";
  });
}

/** What ends right before the `{` of a nested function body: `=>`, `function f(…)` or a method `f(…)`. */
const NESTED_BODY =
  /(?:=>|\bfunction\b[^{};]*|(?:^|[^\w$.])(?!(?:if|for|await|while|switch|catch|with)\b)[\w$]+\s*\([^(){};]*\))\s*$/;

/**
 * Whether the block at the start of `code` returns a value (`return x`), not counting the
 * functions declared in it.
 */
// A text scan, not a parse: a regex literal or a `${}` with braces in a template can mislead it.
function returnsValue(code: string): boolean {
  const s = withoutLiterals(code);
  let depth = 0;
  let nested = Infinity;
  for (const m of s.matchAll(/[{}]|\breturn\b[ \t]*([^\s;}])?/g)) {
    if (m[0] === "{") {
      depth++;
      if (depth > 1 && nested === Infinity && NESTED_BODY.test(s.slice(Math.max(0, m.index - 200), m.index)))
        nested = depth;
    } else if (m[0] === "}") {
      if (depth === nested) nested = Infinity;
      if (--depth <= 0) return false;
    } else if (m[1] && depth > 0 && nested === Infinity) return true;
  }
  return false;
}

/**
 * The declared result type in `after` (the code after a parameter list) and the body that follows
 * it: a block for a method or function declaration, `=>` for an arrow. Null when neither follows.
 */
function signature(after: string): { declared?: string; arrow: boolean; body: string } | null {
  let s = after.trimStart();
  let declared: string | undefined;
  if (s.startsWith(":")) {
    let depth = 0;
    let i = 1;
    for (; i < s.length; i++) {
      const arrow = s.startsWith("=>", i);
      // A `{` ends the type once some type is there (`{ x: number } {`, not `A | {`).
      if (depth === 0 && (arrow || (s[i] === "{" && /[^\s|&:,]\s*$/.test(s.slice(1, i))))) break;
      if (arrow) i++;
      else if ("{(<[".includes(s[i]!)) depth++;
      else if ("})>]".includes(s[i]!) && --depth < 0) return null;
    }
    declared = s.slice(1, i).trim();
    s = s.slice(i);
  }
  if (s.startsWith("=>")) return { declared, arrow: true, body: s.slice(2).trimStart() };
  return s.startsWith("{") ? { declared, arrow: false, body: s } : null;
}

/**
 * `@param` / `@returns` lines for the JavaScript / TypeScript function declared in `text`, as
 * WebStorm writes them: rest parameters as `...name`, a destructured one as `options`, and in
 * JavaScript (`withTypes`) the `{type}` a default value shows. `@returns` when a declared result
 * isn't void, or without one when the body returns a value; never for a constructor.
 */
export function jsDocTags(text: string, withTypes = false): string[] {
  const head = text.trimStart();
  const decl =
    /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([\w$]*)\s*(?:<[^(]*>)?\s*(?=\()/.exec(head) ??
    /^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\s*\*?\s*[\w$]*\s*)?(?:<[^(]*>)?\s*(?=\(|[\w$]+\s*=>)/.exec(
      head,
    ) ??
    /^(?:(?:public|private|protected|static|async|override|readonly|abstract|get|set)\s+)*\*?\s*(?!(?:if|for|while|switch|catch|return|function)\b)([\w$]+)\s*(?:<[^(]*>)?\s*(?=\()/.exec(
      head,
    );
  if (!decl) return [];
  // `x => …`: a single parameter without parentheses.
  const bare = /^([\w$]+)\s*=>/.exec(head.slice(decl[0].length));
  const list = bare
    ? { params: bare[1]!, after: head.slice(decl[0].length + bare[1]!.length) }
    : paramList(head, decl[0].length);
  if (!list) return [];
  const sig = signature(list.after);
  if (!sig) return [];
  let destructured = 0;
  const tags = splitParams(list.params).flatMap((param) => {
    const p = param.replace(/^(?:(?:public|private|protected|readonly|override)\s+)*/, "");
    const rest = p.startsWith("...") ? "..." : "";
    const q = p.slice(rest.length).trimStart();
    let name: string;
    let tail: string;
    if (q[0] === "{" || q[0] === "[") {
      let depth = 0;
      let end = 0;
      for (; end < q.length; end++) {
        if ("{[(".includes(q[end]!)) depth++;
        else if ("}])".includes(q[end]!) && --depth === 0) break;
      }
      name = `options${destructured++ || ""}`;
      tail = q.slice(end + 1);
    } else {
      const n = /^[\w$]+/.exec(q)?.[0];
      if (!n || n === "this") return [];
      name = n;
      tail = q.slice(n.length);
    }
    const value = /^\s*\??\s*(?::[^=]*)?=\s*([\s\S]+)$/.exec(tail)?.[1];
    const type = withTypes && !rest && value ? defaultType(value.trim()) : undefined;
    return [type ? `@param {${type}} ${rest}${name}` : `@param ${rest}${name}`];
  });
  if (decl[1] === "constructor") return tags;
  const declared = sig.declared?.replace(/\s+/g, "");
  // An arrow's expression body is its result.
  const returns = declared
    ? !/^(void|undefined|never|Promise<void>)$/.test(declared)
    : (sig.arrow && !sig.body.startsWith("{")) || returnsValue(sig.body);
  if (returns) tags.push("@returns");
  return tags;
}

/** Python docstring formats (Settings › Python › Docstrings). */
export type PythonDocFormat = "plain" | "rest" | "epytext" | "google" | "numpy";

function pythonRaises(body: SyntaxNode, text: string): string[] {
  const names = new Set<string>();
  body.cursor().iterate((node) => {
    if (node.name === "FunctionDefinition" || node.name === "ClassDefinition") return false;
    if (node.name !== "RaiseStatement") return;
    let target = node.node.firstChild?.nextSibling;
    while (target?.name === "CallExpression" || target?.name === "ParenthesizedExpression") {
      target = target.name === "CallExpression" ? target.firstChild : target.firstChild?.nextSibling;
    }
    if (target?.name === "VariableName" || target?.name === "MemberExpression") {
      names.add(text.slice(target.from, target.to));
    }
    return false;
  });
  return [...names];
}

interface PythonDocParam {
  name: string;
  type: string;
}

/** The type text of a `TypeDef` annotation (`: int` or `-> str`), trimmed. */
function pythonAnnotation(node: SyntaxNode | null, text: string): string {
  if (!node) return "";
  let raw = text.slice(node.from, node.to).trim();
  if (raw.startsWith("->")) raw = raw.slice(2);
  else if (raw.startsWith(":")) raw = raw.slice(1);
  return raw.replace(/\s*\r?\n\s*/g, " ").trim();
}

/** A Python function's named parameters with their annotations, skipping `self` and `cls`. */
function pythonParams(owner: SyntaxNode, text: string): PythonDocParam[] {
  const params: PythonDocParam[] = [];
  const list = owner.getChild("ParamList");
  let current: PythonDocParam | null = null;
  const flush = () => {
    if (current && current.name !== "self" && current.name !== "cls") params.push(current);
    current = null;
  };
  for (let child = list?.firstChild; child; child = child.nextSibling) {
    if (child.name === ",") {
      flush();
    } else if (child.name === "Comment") {
      continue;
    } else if (!current) {
      if (child.name === "VariableName") current = { name: text.slice(child.from, child.to), type: "" };
    } else if (child.name === "TypeDef" && !current.type) {
      current.type = pythonAnnotation(child, text);
    }
  }
  flush();
  return params;
}

/**
 * The lines below a Python function docstring's summary. With `typePlaceholders` on (Settings ›
 * Python › Docstrings › Insert type placeholders in the documentation comment stub), the
 * signature's parameter and return annotations are written into the stub; off, the stub names
 * only the parameters, return value and raised exceptions.
 */
export function pythonDocStub(
  text: string,
  owner: SyntaxNode,
  format: PythonDocFormat,
  typePlaceholders = false,
): string[] {
  if (format === "plain" || owner.name !== "FunctionDefinition") return [];
  const params = pythonParams(owner, text);
  if (!typePlaceholders) for (const param of params) param.type = "";
  const name = owner.getChild("VariableName");
  const annotation = pythonAnnotation(owner.getChild("TypeDef"), text);
  const returns =
    !!name && text.slice(name.from, name.to) !== "__init__" && annotation.replace(/[()\s]/g, "") !== "None";
  const returnType = typePlaceholders ? annotation : "";
  const body = owner.getChild("Body");
  const raises = body ? pythonRaises(body, text) : [];
  switch (format) {
    case "rest":
    case "epytext": {
      const [mark, raise] = format === "rest" ? [":", ":raises"] : ["@", "@raise"];
      return [
        ...params.flatMap((p) => [`${mark}param ${p.name}:`, ...(p.type ? [`${mark}type ${p.name}: ${p.type}`] : [])]),
        ...(returns ? [`${mark}return:`] : []),
        ...(returns && returnType ? [`${mark}rtype: ${returnType}`] : []),
        ...raises.map((r) => `${raise} ${r}:`),
      ];
    }
    case "google": {
      const sections = [
        params.length ? ["Args:", ...params.map((p) => `    ${p.name}${p.type ? ` (${p.type})` : ""}:`)] : [],
        returns ? (returnType ? ["Returns:", `    ${returnType}:`] : ["Returns:", ""]) : [],
        raises.length ? ["Raises:", ...raises.map((r) => `    ${r}:`)] : [],
      ].filter((s) => s.length);
      return sectioned(sections);
    }
    case "numpy": {
      const sections = [
        params.length
          ? ["Parameters", "----------", ...params.map((p) => (p.type ? `${p.name} : ${p.type}` : p.name))]
          : [],
        returns ? (returnType ? ["Returns", "-------", returnType] : ["Returns", "-------", ""]) : [],
        raises.length ? ["Raises", "------", ...raises] : [],
      ].filter((s) => s.length);
      return sectioned(sections);
    }
  }
}

/**
 * A docstring's lines after its opening quotes: the summary (where the caret belongs), the
 * format-specific sections, and the closing quotes. Shared by Enter in a docstring and the
 * intention that inserts a whole docstring below a function header.
 */
export function pythonDocstringLines(
  text: string,
  owner: SyntaxNode,
  format: PythonDocFormat,
  indent: string,
  quote: string,
  typePlaceholders = false,
): string[] {
  return [
    indent,
    ...pythonDocStub(text, owner, format, typePlaceholders).map((tag) => (tag ? indent + tag : "")),
    indent + quote,
  ];
}

/** Sections after a blank line below the summary, one blank line apart (a trailing blank line of a section kept once). */
function sectioned(sections: string[][]): string[] {
  const out: string[] = [];
  for (const s of sections) {
    if (out[out.length - 1] !== "") out.push("");
    out.push(...s);
  }
  return out;
}

/**
 * Enter between the quotes of a `"""` docstring opened right under a `def` or `class` (or `"""`
 * alone at its end): the docstring's lines with the function's parameters, return value and raised
 * exceptions in `format` (and their annotations with `typePlaceholders`), as PyCharm does.
 */
export function enterInDocstring(format: () => PythonDocFormat, typePlaceholders: () => boolean): Command {
  return (view) => {
    const { state } = view;
    if (state.readOnly || state.selection.ranges.length !== 1 || !state.selection.main.empty) return false;
    const head = state.selection.main.head;
    const line = state.doc.lineAt(head);
    const before = line.text.slice(0, head - line.from);
    const after = line.text.slice(head - line.from);
    const quote = /^\s*("""|''')$/.exec(before)?.[1];
    if (!quote || (after.trim() && after.trim() !== quote)) return false;
    const indent = /^\s*/.exec(before)![0];
    const literal = ensureSyntaxTree(state, line.to, 50)?.resolveInner(head - quote.length, 1);
    const statement = literal?.parent;
    const body = statement?.parent;
    const owner = body?.parent;
    if (
      literal?.name !== "String" ||
      literal.from !== head - quote.length ||
      statement?.name !== "ExpressionStatement" ||
      body?.name !== "Body" ||
      (owner?.name !== "FunctionDefinition" && owner?.name !== "ClassDefinition")
    )
      return false;
    for (let prev = statement.prevSibling; prev; prev = prev.prevSibling) {
      if (prev.name !== ":" && prev.name !== "Comment") return false;
    }
    const br = state.lineBreak;
    const style = format();
    let text = "";
    let stubOwner = owner;
    if (style !== "plain" && owner.name === "FunctionDefinition") {
      // Close the opener in a temporary parse so an unfinished literal doesn't swallow the body.
      const end = state.doc.line(Math.min(state.doc.lines, line.number + 2000)).to;
      text = state.sliceDoc(owner.from, head) + quote + state.sliceDoc(line.to, end);
      const parsed = state.facet(language)?.parser.parse(text).topNode.firstChild;
      if (parsed) stubOwner = parsed;
    }
    const lines = pythonDocstringLines(text, stubOwner, style, indent, quote, typePlaceholders());
    const summary = `${br}${lines[0]}`;
    const insert =
      summary +
      lines
        .slice(1)
        .map((line) => br + line)
        .join("");
    view.dispatch({
      changes: { from: head, to: line.to, insert },
      selection: EditorSelection.cursor(head + summary.length),
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  };
}

/**
 * Whether the comments at `pos` include `/* *\/` ones. Embedded languages list several comment
 * styles there (PHP after HTML's `<!-- -->`), so every entry counts, not only the first.
 */
function hasCBlockComments(state: EditorState, pos: number): boolean {
  return state
    .languageDataAt<{ block?: { open: string; close: string } }>("commentTokens", pos)
    .some((t) => t.block?.open === "/*" && t.block.close === "*/");
}

/** The code below `line`, as far as a stub reads it, with its strings and comments blanked. */
function codeBelow(state: EditorState, line: { number: number }): string {
  const below = line.number < state.doc.lines ? state.sliceDoc(state.doc.line(line.number + 1).from) : "";
  return withoutLiterals(below.slice(0, 4000));
}

/** Whether the line comment at `pos` stands right above a Java declaration that can have tags. */
function aboveJavaDeclaration(state: EditorState, pos: number): boolean {
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, pos + 4000), 50) ?? syntaxTree(state);
  const comment = tree.resolveInner(pos, -1);
  return (
    comment.name === "LineComment" &&
    /^(?:Method|Constructor|Class|Interface|Record)Declaration$/.test(comment.nextSibling?.name ?? "")
  );
}

/**
 * Enter after a `///` alone above a Java declaration: its tags go on `///` lines below, and the
 * caret stays on the summary line. Without tags to add, Enter only continues the comment.
 */
function enterInMarkdownDocComment(view: EditorView): boolean {
  const { state } = view;
  const { head } = state.selection.main;
  const line = state.doc.lineAt(head);
  const opener = /^([ \t]*\/\/\/)[ \t]*$/.exec(line.text)?.[1];
  if (!opener || head < line.from + opener.length) return false;
  // A line of a comment that goes on above or below is not the start of one.
  const isDoc = (n: number) => n >= 1 && n <= state.doc.lines && state.doc.line(n).text.trimStart().startsWith("///");
  if (isDoc(line.number - 1) || isDoc(line.number + 1) || !aboveJavaDeclaration(state, head)) return false;
  const tags = javaDocTags(codeBelow(state, line));
  if (!tags.length) return false;
  const from = line.from + opener.length;
  view.dispatch({
    changes: { from, to: line.to, insert: " " + tags.map((t) => `${state.lineBreak}${opener} ${t}`).join("") },
    selection: EditorSelection.cursor(from + 1),
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

/** The Enter command for documents of `language` (stub tags in PHP). */
export function enterInDocComment(language: string | undefined): Command {
  return (view) => {
    const { state } = view;
    if (state.readOnly || state.selection.ranges.length !== 1) return false;
    const r = state.selection.main;
    if (!r.empty) return false;
    if (language === "java" && enterInMarkdownDocComment(view)) return true;
    // Lezer PHP leaves `<?php` + an unclosed `/**` to the HTML around it, whose comments are
    // `<!-- -->`; PHP code always takes `/* */`.
    if (language !== "php" && !hasCBlockComments(state, r.head)) return false;
    const line = state.doc.lineAt(r.head);
    const before = line.text.slice(0, r.head - line.from);
    if (before.trim() !== "/**" || line.text.slice(r.head - line.from).trim()) return false;
    // A `/**` that already starts a doc block (the next line continues it) only breaks the line.
    const next = line.number < state.doc.lines ? state.doc.line(line.number + 1).text.trimStart() : "";
    if (next.startsWith("*")) return false;
    const indent = /^[ \t]*/.exec(before)![0];
    const br = state.lineBreak;
    const code = codeBelow(state, line);
    const javaLines = language === "java" ? javaDocCommentLines(code) : null;
    const tags =
      javaLines !== null
        ? []
        : language === "php"
          ? phpDocTags(code)
          : /^(java|type)script(react)?$/.test(language ?? "")
            ? jsDocTags(code, language!.startsWith("javascript"))
            : /^(c|cpp|objective-c|objective-cpp)$/.test(language ?? "")
              ? cDocTags(code)
              : [];
    const summary = `${br}${indent} * `;
    const body =
      javaLines !== null
        ? javaLines.map((line) => (line ? `${br}${indent} ${line}` : `${br}${indent} *`)).join("")
        : tags.map((t) => `${br}${indent} * ${t}`).join("");
    const insert = summary + body + `${br}${indent} */`;
    view.dispatch(
      state.update({
        changes: { from: r.head, insert },
        selection: EditorSelection.cursor(r.head + summary.length),
        scrollIntoView: true,
        userEvent: "input",
      }),
    );
    return true;
  };
}

/**
 * The variable an inline `/** @var *\/` before `code` documents, as PhpStorm reads it: the one an
 * assignment starts with (`$x = …`), or the value of a `foreach` (`as $x`, `as $k => &$x`).
 */
export function phpVarDocTarget(code: string): string | null {
  const assignment = /^\s*(\$\w+)\s*(?:\?\?)?=(?![=>])/.exec(code);
  if (assignment) return assignment[1]!;
  const loop = /^\s*foreach\s*\(([^;{}]*?)\bas\s+(?:&?\s*\$\w+\s*=>\s*)?&?\s*(\$\w+)\s*\)/.exec(code);
  return loop ? loop[2]! : null;
}

/**
 * Space after a `/**` that opens a line above a PHP assignment or `foreach`: the comment becomes
 * `/** @var  $x *\/` with the caret where the type goes, as PhpStorm completes it.
 */
export const spaceInPhpDocComment: Command = (view) => {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.length !== 1) return false;
  const r = state.selection.main;
  if (!r.empty) return false;
  const line = state.doc.lineAt(r.head);
  const before = line.text.slice(0, r.head - line.from);
  const after = line.text.slice(r.head - line.from).trim();
  if (before.trim() !== "/**" || (after && after !== "*/")) return false;
  if (line.number >= state.doc.lines) return false;
  const below = state.sliceDoc(state.doc.line(line.number + 1).from, state.doc.line(line.number + 1).from + 2000);
  const name = phpVarDocTarget(below);
  if (!name) return false;
  const head = " @var ";
  view.dispatch(
    state.update({
      changes: { from: r.head, to: line.to, insert: `${head} ${name} */` },
      selection: EditorSelection.cursor(r.head + head.length),
      scrollIntoView: true,
      userEvent: "input.type",
    }),
  );
  return true;
};

/** How far back the opening `/*` of the comment around the caret is looked for. */
const OPENER_SCAN = 20_000;

/** Whether `pos` is inside a `/* *\/` comment opened at `open` (by the syntax tree, when it has one there). */
function inBlockComment(state: EditorState, pos: number): number | null {
  const from = Math.max(0, pos - OPENER_SCAN);
  const before = state.sliceDoc(from, pos);
  const open = before.lastIndexOf("/*");
  if (open < 0 || before.indexOf("*/", open + 2) >= 0) return null;
  const node = syntaxTree(state).resolveInner(pos, -1);
  // A parsed document says whether this `/*` opens the comment (not text in a string or a `//`).
  if (node.parent && !(/comment/i.test(node.name) && node.from === from + open)) return null;
  return from + open;
}

/** An opening HTML tag still missing its `>`, at the end of the text; its name is the second group. */
const OPEN_TAG = new RegExp(
  `(^|[^])<(${DOC_PAIRED_ELEMENTS})(?:\\s+[a-z][\\w-]*(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'<>]+))?)*\\s*$`,
  "i",
);

/** Elements whose closing tag HTML lets you leave out: an earlier open one says nothing. */
const OPTIONAL_END = /^(?:p|li|d[dt]|t[dhr])$/i;

/** `text` without its inline tags (`{@code List<b>}`), whose text is not HTML; `open` when it ends inside one. */
function withoutInlineTags(text: string): { html: string; open: boolean } {
  let html = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (depth ? text[i] === "{" : text.startsWith("{@", i)) depth++;
    else if (depth && text[i] === "}") depth--;
    else if (!depth) html += text[i];
  }
  return { html, open: depth > 0 };
}

/** The `name` tags of `text` without a partner in it: opening ones, and closing ones before them. */
function unpairedTags(text: string, name: string): { open: number; close: number } {
  let open = 0;
  let close = 0;
  for (const m of text.matchAll(new RegExp(`<(/?)${name}\\b[^<>]*>`, "gi"))) {
    if (!m[1]) open++;
    else if (open) open--;
    else close++;
  }
  return { open, close };
}

/** The closing tag a `>` typed at `pos` in a Javadoc comment calls for, or "". */
function javadocClosingTag(state: EditorState, pos: number): string {
  const line = state.doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  const m = OPEN_TAG.exec(before);
  if (!m) return "";
  const name = m[2]!;
  // Type variables: `<S>`, `Map<TR>`, `@param <A>`. A tag right after a word (`H<sub>`) is lower case.
  if (/^[A-Z]$/.test(name) || (/[\w.]/.test(m[1]!) && /^[A-Z]/.test(name))) return "";
  if (/^[\s/*]*@param\s+<\w+$/.test(before)) return "";
  const node = syntaxTree(state).resolveInner(pos, -1);
  if (node.name !== "BlockComment" || state.sliceDoc(node.from, node.from + 3) !== "/**") return "";
  const above = withoutInlineTags(state.sliceDoc(node.from, pos));
  if (above.open) return "";
  // The `>` of an element that has its closing tag was deleted and is typed again.
  const below = withoutInlineTags(state.sliceDoc(pos, node.to));
  const open = OPTIONAL_END.test(name) ? 0 : unpairedTags(above.html, name).open;
  return unpairedTags(below.html, name).close > open ? "" : `</${name}>`;
}

/**
 * Smart Keys › JavaDoc › Automatically insert closing tag: typing the `>` of an HTML tag in a
 * Javadoc comment adds its closing tag after the caret, as IDEA does.
 */
export const closeJavadocTag = EditorView.inputHandler.of((view, from, to, text) => {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (text !== ">" || state.readOnly || view.composing || from !== main.from || to !== main.to) return false;
  if (ranges.some((r) => !r.empty) || !ranges.some((r) => javadocClosingTag(state, r.head))) return false;
  view.dispatch(
    state.changeByRange((r) => ({
      changes: { from: r.head, insert: ">" + javadocClosingTag(state, r.head) },
      range: EditorSelection.cursor(r.head + 1),
    })),
    { scrollIntoView: true, userEvent: "input.type" },
  );
  return true;
});

/**
 * Enter inside a `/* *\/` comment, on its first line or on a line that starts with `*`: the new
 * line starts with `* ` aligned under the comment's asterisks, as IDEA's leading asterisks do.
 */
export const enterInBlockComment: Command = (view) => {
  const { state } = view;
  if (state.readOnly || state.selection.ranges.length !== 1) return false;
  const r = state.selection.main;
  if (!r.empty) return false;
  const block = state.languageDataAt<{ block?: { open: string; close: string } }>("commentTokens", r.head)[0]?.block;
  if (block?.open !== "/*" || block.close !== "*/") return false;
  const open = inBlockComment(state, r.head);
  if (open === null) return false;
  const line = state.doc.lineAt(r.head);
  const before = line.text.slice(0, r.head - line.from);
  const after = line.text.slice(r.head - line.from);
  let prefix: string;
  if (open >= line.from) {
    // The opening line: the asterisks go one column right of the `/`.
    prefix = line.text.slice(0, open - line.from).replace(/[^\t]/g, " ") + " ";
  } else {
    const star = /^([ \t]*)\*(?!\/)/.exec(line.text);
    if (!star || star[0].length > before.length) return false;
    prefix = star[1]!;
  }
  const br = state.lineBreak;
  const rest = after.trimStart();
  const insert = rest.startsWith("*/") ? `${br}${prefix}* ${br}${prefix}` : `${br}${prefix}* `;
  // Spaces around the break go, as a plain Enter drops them.
  const from = r.head - (before.length - before.trimEnd().length);
  const caret = from + br.length + prefix.length + 2;
  view.dispatch(
    state.update({
      changes: { from, to: r.head + (after.length - rest.length), insert },
      selection: EditorSelection.cursor(caret),
      scrollIntoView: true,
      userEvent: "input",
    }),
  );
  return true;
};
