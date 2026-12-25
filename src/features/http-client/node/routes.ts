/**
 * Express, Fastify, NestJS, Koa (`@koa/router` / `koa-router`) and Hono routes read from a
 * project's JS/TS sources: app/router/plugin/controller route declarations, with prefixes added
 * by `app.use(...)`, `fastify.register(..., { prefix })`, `new Router({ prefix })` /
 * `router.prefix(...)`, `app.basePath(...)` / `app.route(...)`, `@Controller(...)` and
 * `app.setGlobalPrefix(...)`, across ESM and CommonJS modules.
 *
 * A text scan, not a full JS/TS compiler: comments, regex literals and static string contents are
 * masked first so brackets and keywords inside them don't count. A path or prefix may be a string
 * literal, a static template literal, a `+` concatenation of static parts, or an exported/imported
 * constant (including object/enum constants). A route whose path or prefix is only known at
 * runtime is left out rather than shown under a wrong URL.
 */

export type NodeFramework = "Express" | "Fastify" | "NestJS" | "Koa" | "Hono";

export interface NodeSource {
  /** Absolute path. */
  path: string;
  /** Path relative to its project folder, `/`-separated. */
  rel: string;
  text: string;
}

export interface NodeRoute {
  framework: NodeFramework;
  /** `GET`, `POST`, …, `*` for any (`all`). */
  method: string;
  /** The full path, path parameters as `{name}`. */
  url: string;
  /** Controller class (NestJS) or relative module path (`src/routes/users`). */
  controller: string;
  /** Handler function/method name, or empty for an inline callback. */
  handler: string;
  path: string;
  rel: string;
  /** 0-based line and UTF-16 column of the route declaration. */
  line: number;
  col: number;
}

/** Quoted framework specifiers the backend picks Node.js route sources by (avoids matching words like `expression` or `honor`). */
const WORDS = [
  "'express'",
  '"express"',
  "'express-promise-router'",
  '"express-promise-router"',
  "'fastify'",
  '"fastify"',
  "'fastify/",
  '"fastify/',
  "'fastify-plugin'",
  '"fastify-plugin"',
  "'@nestjs/",
  '"@nestjs/',
  "'@koa/router'",
  '"@koa/router"',
  "'koa-router'",
  '"koa-router"',
  "'koa'",
  '"koa"',
  "'hono'",
  '"hono"',
  "'hono/",
  '"hono/',
];
export const mentionsNodeRoutes = (text: string) => WORDS.some((w) => text.includes(w));

type Span = [number, number];

interface StringLiteral {
  /** Offset immediately after the closing quote/backtick. */
  end: number;
  /** Decoded static string, or `null` for an interpolated template literal. */
  value: string | null;
  /** For an interpolated template literal: alternating static strings and expression spans. */
  parts?: Array<string | Span>;
}

interface ImportBinding {
  specifier: string;
  /** `"default"`, `"*"`, or the imported member name. */
  imported: string;
  typeOnly: boolean;
  /** CommonJS `require(...)`: default binding can also be accessed as a namespace object. */
  cjs?: boolean;
}

type ExportTarget = { kind: "local"; name: string } | { kind: "reexport"; specifier: string; imported: string };

type ObjectKind =
  | "ExpressApp"
  | "ExpressRouter"
  | "ExpressRoute"
  | "Fastify"
  | "KoaApp"
  | "KoaRouter"
  | "Hono"
  | "NestApp";

interface WebObject {
  file: NodeFile;
  id: number;
  name: string;
  kind: ObjectKind;
  scope: Span;
  declOffset: number;
  /** Own prefixes (e.g. `new Router({ prefix })`, `router.prefix(...)`). */
  ownPrefixes: Span[];
  /** Parent object when created via `.basePath(...)` or `.route(...)`. */
  directParent?: { parent: WebObject; prefix: Span | null };
  /** For `ExpressRoute` (`router.route(path)`): the route path span. */
  routePath?: Span;
}

interface FuncDecl {
  name: string;
  param0: { name: string; typeName: string | null } | null;
  body: Span;
  varTypeName: string | null;
  /** Identifier returned by `return <ident>` inside the function body, if any. */
  returned: string | null;
  /** Synthetic object representing `param0` when its type or registration makes it a framework object. */
  paramObject: WebObject | null;
  /** Whether wrapped with `fastify-plugin`. */
  fastifyPlugin: boolean;
}

interface ChainStep {
  method: string;
  /** Offset of the method name (or receiver start for the first step on the same line). */
  offset: number;
  /** Offset of the `(` opening this call's argument list. */
  openParen: number;
  args: Span[];
}

interface CallChain {
  /** Known root object (for inline constructors like `new Hono().get(...)`), or receiver expression to resolve. */
  rootObject: WebObject | null;
  rootExpr: string;
  rootOffset: number;
  /** Optional variable name assigned the chain's final value (`const api = app.basePath(...)`). */
  assignedTo: string | null;
  assignedScope: Span | null;
  steps: ChainStep[];
}

interface HelperCall {
  callee: string;
  arg0: string;
  offset: number;
}

interface NestDecorator {
  /** Canonical NestJS decorator name (`Controller`, `Get`, `Post`, …). */
  name: string;
  args: Span[];
  /** Offset of `@`. */
  offset: number;
}

interface NestMethod {
  name: string;
  decorators: NestDecorator[];
}

interface NestClass {
  name: string;
  abstract: boolean;
  base: string | null;
  decorators: NestDecorator[];
  methods: NestMethod[];
}

/** A parsed JS/TS source; `parseNode` makes one, `routesOf` reads many. */
export interface NodeFile {
  source: NodeSource;
  module: string;
  code: string;
  strings: Map<number, StringLiteral>;
  scopes: Span[];
  imports: Map<string, ImportBinding>;
  exports: Map<string, ExportTarget>;
  starExports: string[];
  constants: Map<string, Span>;
  objectConstants: Map<string, Map<string, Span>>;
  /** Function/block-scoped constants (`const globalPrefix = "api"` inside `bootstrap()` or plugins). */
  scopedConstants: Array<{ name: string; value: Span; scope: Span }>;
  scopedObjectConstants: Array<{ name: string; props: Map<string, Span>; scope: Span }>;
  /** Simple variable aliases (`const r = usersRouter`, `const r = createRouter()`) in a scope. */
  aliases: Array<{ name: string; target: string; scope: Span; offset: number }>;
  /** Local function names wrapped in `fastify-plugin` (`fp(usersPlugin)`). */
  fastifyPluginRefs: Set<string>;
  objects: WebObject[];
  functions: FuncDecl[];
  chains: CallChain[];
  helperCalls: HelperCall[];
  nestClasses: NestClass[];
}

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "all", "trace"]);
const KOA_VERBS = new Set([...HTTP_VERBS, "del"]);
const CHAIN_METHODS = new Set([
  ...KOA_VERBS,
  "on",
  "route",
  "use",
  "register",
  "prefix",
  "basePath",
  "setGlobalPrefix",
]);

const NEST_HTTP_DECORATORS: Record<string, string> = {
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Patch: "PATCH",
  Delete: "DELETE",
  Head: "HEAD",
  Options: "OPTIONS",
  All: "*",
};

const JS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const EXT_STRIP = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

/** Module label for a file (`src/routes/users.ts` → `src/routes/users`). */
export function moduleOf(rel: string): string {
  return rel.replace(EXT_STRIP, "");
}

// ------------------------------------------------------------------ lexer / masker

const REGEX_AFTER_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "else",
  "do",
  "export",
  "default",
]);

const REGEX_AFTER_PUNCT = new Set([
  "(",
  "[",
  "{",
  "}",
  ",",
  ";",
  ":",
  "?",
  "=",
  "!",
  "&",
  "|",
  "^",
  "~",
  "*",
  "%",
  "<",
  ">",
]);

function decodeEscape(text: string, i: number): { ch: string; next: number } {
  const esc = text[i + 1];
  if (esc === undefined) return { ch: "\\", next: i + 1 };
  if (esc === "\n") return { ch: "", next: i + 2 };
  if (esc === "\r") return { ch: "", next: text[i + 2] === "\n" ? i + 3 : i + 2 };
  if (esc === "n") return { ch: "\n", next: i + 2 };
  if (esc === "r") return { ch: "\r", next: i + 2 };
  if (esc === "t") return { ch: "\t", next: i + 2 };
  if (esc === "0") return { ch: "\0", next: i + 2 };
  if (esc === "x" && /^[0-9a-fA-F]{2}/.test(text.slice(i + 2, i + 4))) {
    return { ch: String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 4), 16)), next: i + 4 };
  }
  if (esc === "u") {
    if (text[i + 2] === "{") {
      const close = text.indexOf("}", i + 3);
      const hex = close > i + 3 ? text.slice(i + 3, close) : "";
      if (/^[0-9a-fA-F]+$/.test(hex)) {
        const cp = Number.parseInt(hex, 16);
        if (cp <= 0x10ffff) return { ch: String.fromCodePoint(cp), next: close + 1 };
      }
    } else if (/^[0-9a-fA-F]{4}/.test(text.slice(i + 2, i + 6))) {
      return { ch: String.fromCharCode(Number.parseInt(text.slice(i + 2, i + 6), 16)), next: i + 6 };
    }
  }
  return { ch: esc, next: i + 2 };
}

/** Finds the closing `/` of a regex literal on the same line, or `-1` when `/` is division. */
function regexLiteralEnd(text: string, start: number): number {
  let inClass = false;
  let i = start + 1;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\n" || c === "\r") return -1;
    if (c === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "]" && inClass) inClass = false;
    else if (c === "/" && !inClass) {
      let end = i + 1;
      while (end < text.length && /[a-z]/i.test(text[end]!)) end++;
      return end;
    }
    i++;
  }
  return -1;
}

/**
 * `text` with comments, regex literals, JSX markup/text (when `jsx` is true) and static string
 * contents replaced by spaces (newlines and exact UTF-16 offsets kept), and every string /
 * template literal recorded by its opening quote offset. Expressions inside template `${...}` and
 * JSX `{...}` are masked recursively so nested strings, comments, braces and templates stay
 * balanced and evaluable.
 */
export function maskJavaScript(text: string, jsx = false): { code: string; strings: Map<number, StringLiteral> } {
  const out = text.split("");
  const strings = new Map<number, StringLiteral>();
  // Shared transaction log so an aborted `scanJsx` atomically undoes every write, including nested `scanRange` / `scanTemplate` calls.
  let txDepth = 0;
  const outTxLog: Array<[number, string]> = [];
  const strTxLog: Array<[number, StringLiteral | undefined]> = [];

  const setOut = (idx: number, ch: string) => {
    if (out[idx] === ch) return;
    if (txDepth > 0) outTxLog.push([idx, out[idx]!]);
    out[idx] = ch;
  };
  const setStr = (key: number, val: StringLiteral) => {
    if (txDepth > 0) strTxLog.push([key, strings.get(key)]);
    strings.set(key, val);
  };
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") setOut(k, " ");
  };

  /**
   * Scans a JSX element or fragment starting at `<` (`start`), blanking tag markup and JSX text
   * while recursively scanning `{ ... }` expressions so brackets stay balanced. Rejects TS
   * generic type parameter lists (`<T extends ...>`, `<const T ...>`, `<T = ...>`, `<T>(...) => ...`,
   * call signatures) and atomically rolls back every write if tags don't match cleanly before EOF.
   */
  function scanJsx(start: number): number {
    const outMark = outTxLog.length;
    const strMark = strTxLog.length;
    txDepth++;
    const finish = (commit: boolean, result: number): number => {
      if (!commit) {
        for (let k = outTxLog.length - 1; k >= outMark; k--) {
          const [idx, ch] = outTxLog[k]!;
          out[idx] = ch;
        }
        outTxLog.length = outMark;
        for (let k = strTxLog.length - 1; k >= strMark; k--) {
          const [key, prev] = strTxLog[k]!;
          if (prev === undefined) strings.delete(key);
          else strings.set(key, prev);
        }
        strTxLog.length = strMark;
      }
      txDepth--;
      if (txDepth === 0) {
        outTxLog.length = 0;
        strTxLog.length = 0;
      }
      return result;
    };

    const scanOpenTag = (openAt: number): { next: number; selfClosing: boolean; tagName: string } | null => {
      let k = openAt + 1;
      if (text[k] === ">") {
        blank(openAt, k + 1);
        return { next: k + 1, selfClosing: false, tagName: "" };
      }
      const nameMatch = /^[A-Za-z_$][\w$.:-]*/.exec(text.slice(k));
      if (!nameMatch) return null;
      const tagName = nameMatch[0]!;
      const afterName = k + tagName.length;
      const nextCh = text[afterName] ?? "";
      const afterSlice = text.slice(afterName);
      // Reject TS type parameter lists: `<T extends ...>`, `<T = ...>`, `<const T ...>`, `<T, ...>`.
      if (/^\s+extends\b/.test(afterSlice) || /^\s*=/.test(afterSlice)) return null;
      if (tagName === "const" && /^\s+[A-Za-z_$]/.test(afterSlice)) return null;
      k = afterName;
      // Support generic JSX opening tags like `<List<Item>>...` (balanced `<...>` after tag name).
      if (nextCh === "<") {
        let angle = 0;
        while (k < text.length) {
          if (text[k] === "<") angle++;
          else if (text[k] === ">" && text[k - 1] !== "=") {
            angle--;
            if (angle === 0) {
              k++;
              break;
            }
          }
          k++;
        }
        if (angle !== 0) return null;
        const postGeneric = text[k] ?? "";
        if (postGeneric !== ">" && postGeneric !== "/" && !/\s/.test(postGeneric)) return null;
      } else if (nextCh !== ">" && nextCh !== "/" && !/\s/.test(nextCh)) {
        return null;
      }
      // Reject bare TS generic function types / call signatures: `<T>(x: T) => ...`, `<T>(x: T): Ret => ...`, `<T>(x: T): Ret;`.
      if (text[k] === ">") {
        let p = k + 1;
        while (p < text.length && /\s/.test(text[p]!)) p++;
        if (text[p] === "(") {
          let pd = 0;
          let q = p;
          while (q < text.length) {
            const pc = text[q]!;
            if (pc === "'" || pc === '"' || pc === "`") {
              q++;
              while (q < text.length && text[q] !== pc) q += text[q] === "\\" ? 2 : 1;
            } else if (pc === "(") pd++;
            else if (pc === ")") {
              pd--;
              if (pd === 0) {
                q++;
                break;
              }
            }
            q++;
          }
          while (q < text.length && /\s/.test(text[q]!)) q++;
          if (text.startsWith("=>", q) || text[q] === ":") return null;
        }
      }

      let blankFrom = openAt;
      while (k < text.length) {
        const ch = text[k]!;
        if (ch === "/" && text[k + 1] === "/") {
          const nl = text.indexOf("\n", k + 2);
          k = nl < 0 ? text.length : nl;
          continue;
        }
        if (ch === "/" && text[k + 1] === "*") {
          const close = text.indexOf("*/", k + 2);
          k = close < 0 ? text.length : close + 2;
          continue;
        }
        if (ch === "/" && text[k + 1] === ">") {
          blank(blankFrom, k + 2);
          return { next: k + 2, selfClosing: true, tagName };
        }
        if (ch === ">") {
          blank(blankFrom, k + 1);
          return { next: k + 1, selfClosing: false, tagName };
        }
        if (ch === "'" || ch === '"') {
          // JSX string attributes do not treat `\` as an escape character (`<Input pattern="\" />`).
          k++;
          while (k < text.length && text[k] !== ch) k++;
          if (text[k] === ch) k++;
          continue;
        }
        if (ch === "{") {
          blank(blankFrom, k);
          const closeBrace = scanRange(k + 1, true);
          k = closeBrace < text.length && text[closeBrace] === "}" ? closeBrace + 1 : closeBrace;
          blankFrom = k;
          continue;
        }
        k++;
      }
      return null;
    };

    const first = scanOpenTag(start);
    if (!first) return finish(false, -1);
    if (first.selfClosing) return finish(true, first.next);
    const tagStack: string[] = [first.tagName];
    let i = first.next;
    let blankFrom = i;

    while (i < text.length && tagStack.length > 0) {
      const ch = text[i]!;
      if (ch === "{") {
        blank(blankFrom, i);
        const closeBrace = scanRange(i + 1, true);
        i = closeBrace < text.length && text[closeBrace] === "}" ? closeBrace + 1 : closeBrace;
        blankFrom = i;
        continue;
      }
      if (ch === "<") {
        if (text[i + 1] === "/") {
          const cm = /^([A-Za-z_$][\w$.:-]*)?\s*>/.exec(text.slice(i + 2));
          if (cm && (cm[1] ?? "") === tagStack[tagStack.length - 1]) {
            const end = i + 2 + cm[0].length;
            blank(blankFrom, end);
            tagStack.pop();
            i = end;
            blankFrom = i;
            continue;
          }
        } else {
          const nested = scanOpenTag(i);
          if (nested) {
            blank(blankFrom, i);
            if (!nested.selfClosing) tagStack.push(nested.tagName);
            i = nested.next;
            blankFrom = i;
            continue;
          }
        }
      }
      i++;
    }
    if (tagStack.length > 0) return finish(false, -1);
    blank(blankFrom, i);
    return finish(true, i);
  }

  function scanTemplate(start: number): number {
    let i = start + 1;
    let chunk = "";
    const parts: Array<string | Span> = [];
    let hasExpr = false;
    let blankFrom = start + 1;

    while (i < text.length) {
      const c = text[i]!;
      if (c === "\\") {
        const dec = decodeEscape(text, i);
        chunk += dec.ch;
        i = dec.next;
        continue;
      }
      if (c === "`") {
        blank(blankFrom, i);
        const end = i + 1;
        if (!hasExpr) {
          setStr(start, { end, value: chunk });
        } else {
          if (chunk) parts.push(chunk);
          setStr(start, { end, value: null, parts });
        }
        return end;
      }
      if (c === "$" && text[i + 1] === "{") {
        hasExpr = true;
        if (chunk) {
          parts.push(chunk);
          chunk = "";
        }
        blank(blankFrom, i);
        const exprStart = i + 2;
        const closeBrace = scanRange(exprStart, true);
        parts.push([exprStart, closeBrace]);
        i = closeBrace < text.length && text[closeBrace] === "}" ? closeBrace + 1 : closeBrace;
        blankFrom = i;
        continue;
      }
      chunk += c;
      i++;
    }
    blank(blankFrom, text.length);
    setStr(start, { end: text.length, value: null });
    return text.length;
  }

  function scanRange(from: number, stopAtBrace: boolean): number {
    let i = from;
    let braceDepth = 0;
    let canRegex = true;

    if (from === 0 && text.startsWith("#!")) {
      const nl = text.indexOf("\n");
      const end = nl < 0 ? text.length : nl;
      blank(0, end);
      i = end;
    }

    while (i < text.length) {
      const c = text[i]!;
      if (c === " " || c === "\t" || c === "\r" || c === "\n") {
        i++;
        continue;
      }
      if (c === "/" && text[i + 1] === "/") {
        const nl = text.indexOf("\n", i + 2);
        const end = nl < 0 ? text.length : nl;
        blank(i, end);
        i = end;
        continue;
      }
      if (c === "/" && text[i + 1] === "*") {
        const close = text.indexOf("*/", i + 2);
        const end = close < 0 ? text.length : close + 2;
        blank(i, end);
        i = end;
        continue;
      }
      if (c === "'" || c === '"') {
        const start = i;
        i++;
        let value = "";
        while (i < text.length && text[i] !== c) {
          if (text[i] === "\n" || text[i] === "\r") break;
          if (text[i] === "\\") {
            const dec = decodeEscape(text, i);
            value += dec.ch;
            i = dec.next;
            continue;
          }
          value += text[i]!;
          i++;
        }
        const closed = i < text.length && text[i] === c;
        const end = closed ? i + 1 : i;
        blank(start + 1, closed ? i : end);
        setStr(start, { end, value: closed ? value : null });
        i = end;
        canRegex = false;
        continue;
      }
      if (c === "`") {
        i = scanTemplate(i);
        canRegex = false;
        continue;
      }
      if (jsx && c === "<" && canRegex && (text[i + 1] === ">" || /[A-Za-z_$]/.test(text[i + 1] ?? ""))) {
        const end = scanJsx(i);
        if (end > i) {
          i = end;
          canRegex = false;
          continue;
        }
      }
      if (c === "/" && canRegex && text[i - 1] !== "<") {
        const end = regexLiteralEnd(text, i);
        if (end > i) {
          blank(i + 1, end);
          // Keep closing `/` inside the blanked span so `app.get(/ /, h)` still shows a non-empty regex token.
          if (end - 1 > i) setOut(end - 1, "/");
          i = end;
          canRegex = false;
          continue;
        }
      }
      if (stopAtBrace) {
        if (c === "{") braceDepth++;
        else if (c === "}") {
          if (braceDepth === 0) return i;
          braceDepth--;
        }
      }
      if (/[A-Za-z_$]/.test(c)) {
        const start = i;
        while (i < text.length && /[\w$]/.test(text[i]!)) i++;
        const word = text.slice(start, i);
        canRegex = REGEX_AFTER_KEYWORDS.has(word);
        continue;
      }
      if (/[0-9]/.test(c)) {
        while (i < text.length && /[\w.]/.test(text[i]!)) i++;
        canRegex = false;
        continue;
      }
      if (c === "+" && text[i + 1] === "+") {
        i += 2;
        canRegex = false;
        continue;
      }
      if (c === "-" && text[i + 1] === "-") {
        i += 2;
        canRegex = false;
        continue;
      }
      if (c === "+" || c === "-") {
        canRegex = true;
        i++;
        continue;
      }
      canRegex = REGEX_AFTER_PUNCT.has(c);
      i++;
    }
    return i;
  }

  scanRange(0, false);
  return { code: out.join(""), strings };
}

// ------------------------------------------------------------------ structural helpers

/** Every balanced `{ ... }` block in `code`, sorted by start offset. */
function collectScopes(code: string): Span[] {
  const stack: number[] = [];
  const scopes: Span[] = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "{") stack.push(i);
    else if (c === "}" && stack.length) scopes.push([stack.pop()!, i]);
  }
  scopes.sort((a, b) => a[0] - b[0]);
  return scopes;
}

/** Innermost `{ ... }` block containing `offset`, or `[0, code.length]` for module scope. */
function enclosingScope(scopes: readonly Span[], len: number, offset: number): Span {
  let best: Span = [0, len];
  for (const s of scopes) {
    if (s[0] > offset) break;
    if (s[0] < offset && offset <= s[1] && s[1] - s[0] < best[1] - best[0]) best = s;
  }
  return best;
}

/** Index of the bracket closing `open` in masked `code`, or `code.length`. */
function closing(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return code.length;
}

/** Skips whitespace starting at `i`. */
function skipWs(code: string, i: number): number {
  while (i < code.length && /\s/.test(code[i]!)) i++;
  return i;
}

/**
 * Skips TypeScript generic arguments `<...>` when immediately followed by `(`, leaving `i` at
 * that `(`. Returns `from` unchanged when `<` is a comparison operator or unbalanced. Bounded in
 * length and bails on statement tokens so semicolon-free files with `<` comparisons stay O(N).
 */
const STMT_START = /^(?:const|let|var|function|class|return|if|for|while|import|export|await|try|switch|throw)\b/;

function skipTypeArgsBeforeParen(code: string, from: number, allowDefaults = false): number {
  const start = skipWs(code, from);
  if (code[start] !== "<") return start;
  const limit = Math.min(code.length, start + 4096);
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = start; i < limit; i++) {
    const c = code[i]!;
    if (c === "(") paren++;
    else if (c === ")") {
      if (paren === 0) return from;
      paren--;
    } else if (c === "[") bracket++;
    else if (c === "]") {
      if (bracket === 0) return from;
      bracket--;
    } else if (c === "{") brace++;
    else if (c === "}") {
      if (brace === 0) return from;
      brace--;
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (c === ";") return from;
      if ((c === "&" && code[i + 1] === "&") || (c === "|" && code[i + 1] === "|")) return from;
      if (!allowDefaults && c === "=" && code[i + 1] !== ">") return from;
      if (c === "\n") {
        const next = skipWs(code, i + 1);
        if (STMT_START.test(code.slice(next, next + 16))) return from;
      }
      if (c === "<") angle++;
      else if (c === ">" && code[i - 1] !== "=") {
        angle--;
        if (angle === 0) {
          const next = skipWs(code, i + 1);
          return code[next] === "(" ? next : from;
        }
      }
    }
  }
  return from;
}

/** Trims whitespace from a span. */
function trimSpan(code: string, [a, b]: Span): Span {
  let lo = a;
  let hi = b;
  while (lo < hi && /\s/.test(code[lo]!)) lo++;
  while (hi > lo && /\s/.test(code[hi - 1]!)) hi--;
  return [lo, hi];
}

/** Top-level comma-separated argument spans inside `(...)` or `[...]`. */
function listArgs(code: string, open: number): Span[] {
  const end = closing(code, open);
  const args: Span[] = [];
  let depth = 0;
  let from = open + 1;
  const take = (to: number) => {
    const span = trimSpan(code, [from, to]);
    if (span[0] < span[1]) args.push(span);
  };
  for (let i = open + 1; i < end; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      take(i);
      from = i + 1;
    }
  }
  take(end);
  return args;
}

/** Top-level `{ key: value, shorthand, method() {} }` properties of an object literal. */
function objectProps(code: string, strings: Map<number, StringLiteral>, open: number): Map<string, Span> {
  const props = new Map<string, Span>();
  const end = closing(code, open);
  let i = open + 1;
  while (i < end) {
    i = skipWs(code, i);
    if (i >= end) break;
    if (code[i] === ",") {
      i++;
      continue;
    }
    if (code.startsWith("...", i)) {
      i = nextTopLevelComma(code, i + 3, end);
      continue;
    }
    let key: string | null = null;
    let keyStart = i;
    let keyEnd = i;
    if (code[i] === "'" || code[i] === '"') {
      const lit = strings.get(i);
      if (lit && lit.value !== null) {
        key = lit.value;
        keyEnd = lit.end;
        i = lit.end;
      }
    } else {
      const km = /^(?:async\s+)?([A-Za-z_$][\w$]*)/.exec(code.slice(i, end));
      if (km) {
        key = km[1]!;
        keyStart = i + km[0].length - key.length;
        keyEnd = i + km[0].length;
        i = keyEnd;
      }
    }
    if (!key) {
      // Start at `i` (not `i + 1`) so computed property keys `[expr]: val` keep bracket depth balanced.
      const comma = nextTopLevelComma(code, i, end);
      i = Math.max(i + 1, comma + 1);
      continue;
    }
    i = skipWs(code, i);
    if (code[i] === ":") {
      const valStart = skipWs(code, i + 1);
      const valEnd = nextTopLevelComma(code, valStart, end);
      props.set(key, trimSpan(code, [valStart, valEnd]));
      i = valEnd + 1;
    } else if (code[i] === "(") {
      // Method shorthand `{ handler(req, reply) {} }`.
      const valStart = i;
      const valEnd = nextTopLevelComma(code, i, end);
      props.set(key, trimSpan(code, [valStart, valEnd]));
      i = valEnd + 1;
    } else if (code[i] === "," || i >= end) {
      // Shorthand property `{ prefix }` — use the recorded identifier span before trailing whitespace.
      props.set(key, [keyStart, keyEnd]);
      i++;
    } else {
      i = nextTopLevelComma(code, i, end);
    }
  }
  return props;
}

function nextTopLevelComma(code: string, from: number, end: number): number {
  let depth = 0;
  for (let i = from; i < end; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) return i;
  }
  return end;
}

/** End of an initializer expression starting at `from`. */
function exprEnd(code: string, from: number): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const c = code[i]!;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (c === ";" && depth === 0) return i;
    else if (c === "\n" && depth === 0) {
      const next = skipWs(code, i + 1);
      const nc = code[next];
      // Continue across newlines for chained `.method(...)`, `+` concatenation, or ternary.
      if (nc === "." || nc === "+" || nc === "?" || nc === ":") continue;
      // Also continue if the line ended with an operator (`+`, `=`, `,`).
      let prev = i - 1;
      while (prev > from && (code[prev] === " " || code[prev] === "\t" || code[prev] === "\r")) prev--;
      if (code[prev] === "+" || code[prev] === "=" || code[prev] === ",") continue;
      return i;
    }
  }
  return code.length;
}

/** Decodes a standalone string literal at `span`, stripping trailing `as const` / `as string`. */
function stringAt(code: string, strings: Map<number, StringLiteral>, span: Span): StringLiteral | null {
  let [a, b] = trimSpan(code, span);
  while (a < b && code[a] === "(" && closing(code, a) === b - 1) [a, b] = trimSpan(code, [a + 1, b - 1]);
  const lit = strings.get(a);
  if (!lit || lit.end > b) return null;
  const tail = code.slice(lit.end, b).trim();
  if (tail && !/^as\s+(?:const|string)\b/.test(tail)) return null;
  return lit;
}

/** Reads `require("...")` (and optional `.member`) at `from`, returning `{ specifier, member, end }` or null. */
function readRequire(
  code: string,
  strings: Map<number, StringLiteral>,
  from: number,
): { specifier: string; member: string | null; end: number } | null {
  const m = /^require\s*\(/.exec(code.slice(from));
  if (!m) return null;
  const open = from + m[0].length - 1;
  const close = closing(code, open);
  const args = listArgs(code, open);
  if (args.length !== 1) return null;
  const lit = stringAt(code, strings, args[0]!);
  if (!lit || lit.value === null) return null;
  let end = close + 1;
  let member: string | null = null;
  const dot = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(code.slice(end));
  if (dot) {
    const afterDot = skipWs(code, end + dot[0].length);
    // Only treat `.member` as a property access when not immediately called as a constructor/method like `.Router()`.
    if (code[afterDot] !== "(" && code[afterDot] !== "<") {
      member = dot[1]!;
      end += dot[0].length;
    }
  }
  return { specifier: lit.value, member, end };
}

// ------------------------------------------------------------------ package helpers

const isExpressPkg = (s: string) => s === "express" || s === "express-promise-router";
const isFastifyPkg = (s: string) => s === "fastify" || s.startsWith("fastify/");
const isFastifyPluginPkg = (s: string) => s === "fastify-plugin";
const isNestCommonPkg = (s: string) => s === "@nestjs/common";
const isNestCorePkg = (s: string) => s === "@nestjs/core";
const isKoaRouterPkg = (s: string) => s === "@koa/router" || s === "koa-router";
const isKoaPkg = (s: string) => s === "koa";
const isHonoPkg = (s: string) => s === "hono" || s.startsWith("hono/");

/** Maps a TypeScript type annotation name (e.g. `FastifyInstance`, `Router`) to a framework object kind. */
function typeAnnotationKind(imports: Map<string, ImportBinding>, rawType: string | null): ObjectKind | null {
  if (!rawType) return null;
  // Strip generics, union with `undefined`/`null`, array, leading `typeof`.
  const base = rawType
    .trim()
    .replace(/<[\s\S]*$/, "")
    .replace(/\|[\s\S]*$/, "")
    .trim();
  const [head, member] = base.split(".");
  if (!head) return null;
  const bound = imports.get(head);
  if (!bound) return null;
  const imported = bound.imported === "*" || (member && bound.imported === "default") ? (member ?? "") : bound.imported;
  if (isFastifyPkg(bound.specifier)) {
    if (
      imported === "FastifyInstance" ||
      imported.startsWith("FastifyPluginAsync") ||
      imported.startsWith("FastifyPluginCallback")
    )
      return "Fastify";
  }
  if (isExpressPkg(bound.specifier)) {
    if (imported === "Express" || imported === "Application") return "ExpressApp";
    if (imported === "Router" || imported === "IRouter") return "ExpressRouter";
  }
  if (isKoaRouterPkg(bound.specifier)) {
    if (imported === "default" || imported === "Router") return "KoaRouter";
  }
  if (isKoaPkg(bound.specifier)) {
    if (imported === "default" || imported === "Koa") return "KoaApp";
  }
  if (isHonoPkg(bound.specifier)) {
    if (imported === "Hono" || imported === "HonoBase") return "Hono";
  }
  return null;
}

// ------------------------------------------------------------------ imports & exports

function parseImportsAndExports(file: NodeFile) {
  const { code, strings, imports, exports, starExports } = file;

  // 1. ESM `import ... from "..."` (supports multiline `{ ... }` and combined default + named).
  const importRe = /(?:^|[;\n])[ \t]*import\b/g;
  for (const m of code.matchAll(importRe)) {
    let i = skipWs(code, m.index + m[0].length);
    // Skip dynamic `import(...)` and side-effect `import "..."`.
    if (code[i] === "(" || code[i] === "'" || code[i] === '"') continue;
    let stmtTypeOnly = false;
    if (/^type\b/.test(code.slice(i))) {
      const afterType = skipWs(code, i + 4);
      // `import type from "x"` has `from` next; `import type { ... }` / `import type Foo from "x"` is type-only.
      if (!/^from\b/.test(code.slice(afterType))) {
        stmtTypeOnly = true;
        i = afterType;
      }
    }
    // Find `from` followed by a string literal.
    let fromIdx = -1;
    let brace = 0;
    for (let k = i; k < code.length; k++) {
      const c = code[k]!;
      if (c === "{") brace++;
      else if (c === "}") brace--;
      else if (c === ";" && brace === 0) break;
      else if (
        brace === 0 &&
        code.startsWith("from", k) &&
        !/[\w$]/.test(code[k - 1] ?? "") &&
        !/[\w$]/.test(code[k + 4] ?? "")
      ) {
        fromIdx = k;
        break;
      }
    }
    if (fromIdx < 0) continue;
    const specAt = skipWs(code, fromIdx + 4);
    const specLit = strings.get(specAt);
    if (!specLit || specLit.value === null) continue;
    const specifier = specLit.value;
    const clause = code.slice(i, fromIdx).trim();

    // Parse clause: `def`, `* as ns`, `{ ... }`, `def, { ... }`, `def, * as ns`.
    const braceStart = clause.indexOf("{");
    const beforeBrace = (braceStart >= 0 ? clause.slice(0, braceStart) : clause).trim();
    if (beforeBrace) {
      for (const part of beforeBrace.split(",")) {
        const p = part.trim();
        if (!p) continue;
        const ns = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(p);
        if (ns) imports.set(ns[1]!, { specifier, imported: "*", typeOnly: stmtTypeOnly });
        else if (/^[A-Za-z_$][\w$]*$/.test(p))
          imports.set(p, { specifier, imported: "default", typeOnly: stmtTypeOnly });
      }
    }
    if (braceStart >= 0) {
      const braceEnd = clause.lastIndexOf("}");
      const inner = clause.slice(braceStart + 1, braceEnd >= 0 ? braceEnd : clause.length);
      for (const raw of inner.split(",")) {
        let p = raw.trim();
        if (!p) continue;
        let itemTypeOnly = stmtTypeOnly;
        if (/^type\s+/.test(p)) {
          itemTypeOnly = true;
          p = p.replace(/^type\s+/, "").trim();
        }
        const [orig, alias] = p.split(/\s+as\s+/);
        const imported = orig?.trim();
        const local = (alias ?? orig)?.trim();
        if (imported && local && /^[A-Za-z_$][\w$]*$/.test(local)) {
          imports.set(local, { specifier, imported, typeOnly: itemTypeOnly });
        }
      }
    }
  }

  // 2. CommonJS `const x = require("...")[.member]` and `const { a, b: c } = require("...")`.
  const cjsDefault = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(/g;
  for (const m of code.matchAll(cjsDefault)) {
    const reqStart = m.index + m[0].lastIndexOf("require");
    const req = readRequire(code, strings, reqStart);
    if (!req) continue;
    const after = skipWs(code, req.end);
    // `const app = require("express")()` or `require("express").Router()` creates an object, not an import alias.
    if (code[after] === "(" || code[after] === ".") continue;
    imports.set(m[1]!, {
      specifier: req.specifier,
      imported: req.member ?? "default",
      typeOnly: false,
      cjs: !req.member,
    });
  }
  const cjsDestruct = /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(/g;
  for (const m of code.matchAll(cjsDestruct)) {
    const reqStart = m.index + m[0].lastIndexOf("require");
    const req = readRequire(code, strings, reqStart);
    if (!req) continue;
    for (const part of m[1]!.split(",")) {
      const p = part.trim();
      if (!p) continue;
      const [orig, alias] = p.split(":").map((s) => s.trim());
      const imported = orig?.replace(/\s*=[\s\S]*$/, "").trim();
      const local = (alias ?? orig)?.replace(/\s*=[\s\S]*$/, "").trim();
      if (imported && local && /^[A-Za-z_$][\w$]*$/.test(local)) {
        imports.set(local, { specifier: req.specifier, imported, typeOnly: false, cjs: false });
      }
    }
  }

  // 3. ESM re-exports & export lists (`export * from`, `export { ... } [from]`).
  const exportStar = /(?:^|[;\n])[ \t]*export\s+\*(?:\s+as\s+([A-Za-z_$][\w$]*))?\s+from\s+/g;
  for (const m of code.matchAll(exportStar)) {
    const lit = strings.get(skipWs(code, m.index + m[0].length));
    if (!lit || lit.value === null) continue;
    if (m[1]) exports.set(m[1], { kind: "reexport", specifier: lit.value, imported: "*" });
    else starExports.push(lit.value);
  }
  const exportList = /(?:^|[;\n])[ \t]*export\s+(?:type\s+)?\{([^}]*)\}(?:\s*from\s+)?/g;
  for (const m of code.matchAll(exportList)) {
    if (/\bexport\s+type\b/.test(m[0])) continue;
    const after = skipWs(code, m.index + m[0].length);
    const fromLit = m[0].includes("from") ? strings.get(after) : null;
    const fromSpec = fromLit && fromLit.value !== null ? fromLit.value : null;
    for (const part of m[1]!.split(",")) {
      const p = part.trim();
      if (!p || /^type\s+/.test(p)) continue;
      const [orig, alias] = p.split(/\s+as\s+/).map((s) => s.trim());
      if (!orig) continue;
      const exported = alias || orig;
      if (fromSpec) exports.set(exported, { kind: "reexport", specifier: fromSpec, imported: orig });
      else exports.set(exported, { kind: "local", name: orig });
    }
  }
}

// ------------------------------------------------------------------ functions, objects & chains

/** Extracts the first parameter's name and optional TypeScript type from `(...)`. */
function firstParam(code: string, openParen: number): { name: string; typeName: string | null } | null {
  const args = listArgs(code, openParen);
  if (!args.length) return null;
  const text = code.slice(args[0]![0], args[0]![1]).trim();
  const m = /^([A-Za-z_$][\w$]*)\??(?:\s*:\s*([^=]+))?/.exec(text);
  if (!m) return null;
  return { name: m[1]!, typeName: m[2]?.trim() ?? null };
}

/** Finds a `return <ident>` at the function body's direct block level (for router factory functions). */
function returnedIdentifier(code: string, body: Span): string | null {
  let depth = 0;
  for (let i = body[0] + 1; i < body[1]; i++) {
    const c = code[i]!;
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (
      depth === 0 &&
      code.startsWith("return", i) &&
      !/[\w$]/.test(code[i - 1] ?? "") &&
      !/[\w$]/.test(code[i + 6] ?? "")
    ) {
      const rest = code.slice(i + 6, body[1]);
      const m = /^[ \t]+([A-Za-z_$][\w$]*)[ \t]*(?:[;\n}]|$)/.exec(rest);
      if (m) return m[1]!;
    }
  }
  return null;
}

/** Parses an inline function expression (`[async] function [name](p0) { ... }` or `[async] (p0) => { ... }`) starting at `from`. */
function parseFunctionExpr(
  file: NodeFile,
  from: number,
  name: string,
  varTypeName: string | null,
  createParamObject = true,
  inheritedFastifyPlugin = false,
): { fn: FuncDecl; end: number } | null {
  const { code, imports } = file;
  const i = skipWs(code, from);
  const fastifyPlugin = inheritedFastifyPlugin;

  // Unwrap `fp(...)` from `fastify-plugin`.
  const fpMatch = /^([A-Za-z_$][\w$]*)\s*\(/.exec(code.slice(i));
  if (fpMatch) {
    const bound = imports.get(fpMatch[1]!);
    if (bound && isFastifyPluginPkg(bound.specifier)) {
      const open = i + fpMatch[0].length - 1;
      const args = listArgs(code, open);
      if (!args.length) return null;
      const inner = parseFunctionExpr(file, args[0]![0], name, varTypeName, createParamObject, true);
      if (!inner) return null;
      return { fn: inner.fn, end: closing(code, open) + 1 };
    }
  }

  // `[async] function [fnName](...) { ... }`
  const fnMatch = /^(?:async\s+)?function(?:\s*\*)?(?:\s+([A-Za-z_$][\w$]*))?\s*/.exec(code.slice(i));
  if (fnMatch) {
    const open = skipTypeArgsBeforeParen(code, i + fnMatch[0].length, true);
    if (code[open] !== "(") return null;
    const close = closing(code, open);
    const bodyOpen = findFunctionBodyBrace(code, close + 1);
    if (bodyOpen < 0) return null;
    const bodyClose = closing(code, bodyOpen);
    const body: Span = [bodyOpen, bodyClose];
    const p0 = firstParam(code, open);
    const fn = makeFuncDecl(file, name || fnMatch[1] || "", p0, body, varTypeName, fastifyPlugin, createParamObject);
    return { fn, end: bodyClose + 1 };
  }

  // Arrow function: `[async] (p0, ...) [: Ret] => { ... }` or `[async] p0 => { ... }`
  const asyncPrefix = /^async\s+/.exec(code.slice(i));
  const afterAsync = asyncPrefix ? i + asyncPrefix[0].length : i;
  let param0: { name: string; typeName: string | null } | null = null;
  let afterParams = -1;

  const arrowParen = skipTypeArgsBeforeParen(code, afterAsync, true);
  if (code[arrowParen] === "(") {
    const close = closing(code, arrowParen);
    // Find `=>` after optional return type `: RetType`.
    const arrowAt = findArrowAfterParen(code, close + 1);
    if (arrowAt >= 0) {
      param0 = firstParam(code, arrowParen);
      afterParams = arrowAt + 2;
    }
  } else {
    const single = /^([A-Za-z_$][\w$]*)\s*=>/.exec(code.slice(afterAsync));
    if (single) {
      param0 = { name: single[1]!, typeName: null };
      afterParams = afterAsync + single[0].length;
    }
  }
  if (afterParams < 0) return null;
  const bodyStart = skipWs(code, afterParams);
  if (code[bodyStart] !== "{") return null;
  const bodyClose = closing(code, bodyStart);
  const body: Span = [bodyStart, bodyClose];
  const fn = makeFuncDecl(file, name, param0, body, varTypeName, fastifyPlugin, createParamObject);
  return { fn, end: bodyClose + 1 };
}

function findFunctionBodyBrace(code: string, from: number): number {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = from; i < code.length; i++) {
    const c = code[i]!;
    if (c === ";") return -1;
    if (c === "(") paren++;
    else if (c === ")") paren--;
    else if (c === "[") bracket++;
    else if (c === "]") bracket--;
    else if (c === "<") angle++;
    else if (c === ">" && code[i - 1] !== "=") angle = Math.max(0, angle - 1);
    else if (c === "{" && paren === 0 && bracket === 0 && angle === 0) return i;
  }
  return -1;
}

function findArrowAfterParen(code: string, from: number): number {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = from; i < code.length; i++) {
    const c = code[i]!;
    if (c === ";") return -1;
    if (c === "(") paren++;
    else if (c === ")") paren--;
    else if (c === "[") bracket++;
    else if (c === "]") bracket--;
    else if (c === "{") brace++;
    else if (c === "}") {
      if (brace === 0) return -1;
      brace--;
    } else if (c === "=" && code[i + 1] === ">" && paren === 0 && bracket === 0 && brace === 0) {
      return i;
    } else if (c === "\n" && paren === 0 && bracket === 0 && brace === 0) {
      const next = skipWs(code, i + 1);
      if (!code.startsWith("=>", next)) return -1;
    }
  }
  return -1;
}

function makeFuncDecl(
  file: NodeFile,
  name: string,
  param0: { name: string; typeName: string | null } | null,
  body: Span,
  varTypeName: string | null,
  fastifyPlugin: boolean,
  createParamObject = true,
): FuncDecl {
  let paramObject: WebObject | null = null;
  if (param0 && createParamObject) {
    const kind =
      typeAnnotationKind(file.imports, param0.typeName) ??
      typeAnnotationKind(file.imports, varTypeName) ??
      (fastifyPlugin ? "Fastify" : null);
    if (kind) {
      paramObject = addObject(file, param0.name, kind, body, body[0]);
    }
  }
  return {
    name,
    param0,
    body,
    varTypeName,
    returned: returnedIdentifier(file.code, body),
    paramObject,
    fastifyPlugin,
  };
}

function addObject(file: NodeFile, name: string, kind: ObjectKind, scope: Span, declOffset: number): WebObject {
  const obj: WebObject = { file, id: file.objects.length, name, kind, scope, declOffset, ownPrefixes: [] };
  file.objects.push(obj);
  return obj;
}

/** Recognizes a direct framework constructor call starting at `from` and returns the created `WebObject` + offset after `)`. */
function matchConstructor(
  file: NodeFile,
  from: number,
  name: string,
  scope: Span,
): { obj: WebObject; end: number } | null {
  const { code, strings, imports } = file;
  let i = skipWs(code, from);
  const hadNew = /^new\s+/.exec(code.slice(i));
  if (hadNew) i += hadNew[0].length;

  // Inline `require("express")()`, `require("express").Router()`, `require("fastify")()`, `new (require("@koa/router"))()`.
  let reqStart = i;
  let wrappedReqEnd = -1;
  if (code[i] === "(") {
    const inner = skipWs(code, i + 1);
    const innerReq = readRequire(code, strings, inner);
    if (innerReq && !innerReq.member) {
      const closeParen = skipWs(code, innerReq.end);
      if (code[closeParen] === ")") {
        reqStart = inner;
        wrappedReqEnd = closeParen + 1;
      }
    }
  }
  const req = readRequire(code, strings, reqStart);
  if (req && !req.member) {
    const after = skipWs(code, wrappedReqEnd >= 0 ? wrappedReqEnd : req.end);
    if (isExpressPkg(req.specifier)) {
      if (code[after] === "(") {
        const close = closing(code, after);
        const kind = req.specifier === "express-promise-router" ? "ExpressRouter" : "ExpressApp";
        return { obj: addObject(file, name, kind, scope, from), end: close + 1 };
      }
      const dot = /^\.\s*Router\s*/.exec(code.slice(after));
      if (dot) {
        const open = skipTypeArgsBeforeParen(code, after + dot[0].length);
        if (code[open] === "(") {
          return { obj: addObject(file, name, "ExpressRouter", scope, from), end: closing(code, open) + 1 };
        }
      }
    }
    if (isFastifyPkg(req.specifier) && code[after] === "(") {
      return { obj: addObject(file, name, "Fastify", scope, from), end: closing(code, after) + 1 };
    }
    if (isKoaRouterPkg(req.specifier) && code[after] === "(") {
      const close = closing(code, after);
      const obj = addObject(file, name, "KoaRouter", scope, from);
      addKoaCtorPrefix(file, obj, after);
      return { obj, end: close + 1 };
    }
    if (isKoaPkg(req.specifier) && code[after] === "(") {
      return { obj: addObject(file, name, "KoaApp", scope, from), end: closing(code, after) + 1 };
    }
    return null;
  }

  // `ident[.member][<TypeArgs>](...)`
  const identMatch = /^([A-Za-z_$][\w$]*)(?:\s*\.\s*([A-Za-z_$][\w$]*))?/.exec(code.slice(i));
  if (!identMatch) return null;
  const head = identMatch[1]!;
  const member = identMatch[2] ?? null;
  const bound = imports.get(head);
  if (!bound || bound.typeOnly) return null;

  const open = skipTypeArgsBeforeParen(code, i + identMatch[0].length);
  if (code[open] !== "(") return null;
  const close = closing(code, open);

  let kind: ObjectKind | null = null;
  if (isExpressPkg(bound.specifier)) {
    if (!member && (bound.imported === "default" || bound.imported === "*")) {
      kind = bound.specifier === "express-promise-router" ? "ExpressRouter" : "ExpressApp";
    } else if (!member && bound.imported === "Router") {
      kind = "ExpressRouter";
    } else if (member === "Router" && (bound.imported === "default" || bound.imported === "*")) {
      kind = "ExpressRouter";
    }
  } else if (isFastifyPkg(bound.specifier)) {
    if (!member && (bound.imported === "default" || bound.imported === "fastify")) kind = "Fastify";
    else if (member === "fastify" && (bound.imported === "default" || bound.imported === "*")) kind = "Fastify";
  } else if (isKoaRouterPkg(bound.specifier)) {
    if (!member && (bound.imported === "default" || bound.imported === "Router")) kind = "KoaRouter";
    else if (member === "Router" && (bound.imported === "default" || bound.imported === "*")) kind = "KoaRouter";
  } else if (isKoaPkg(bound.specifier)) {
    if (!member && (bound.imported === "default" || bound.imported === "Koa")) kind = "KoaApp";
  } else if (isHonoPkg(bound.specifier)) {
    if (!member && (bound.imported === "Hono" || bound.imported === "HonoBase")) kind = "Hono";
    else if ((member === "Hono" || member === "HonoBase") && (bound.imported === "default" || bound.imported === "*"))
      kind = "Hono";
  } else if (isNestCorePkg(bound.specifier)) {
    if (bound.imported === "NestFactory" && member === "create") kind = "NestApp";
  }

  if (!kind) return null;
  const obj = addObject(file, name, kind, scope, from);
  if (kind === "KoaRouter") addKoaCtorPrefix(file, obj, open);
  return { obj, end: close + 1 };
}

function addKoaCtorPrefix(file: NodeFile, obj: WebObject, openParen: number) {
  const args = listArgs(file.code, openParen);
  if (!args.length) return;
  const [a] = args[0]!;
  if (file.code[a] !== "{") return;
  const prefix = objectProps(file.code, file.strings, a).get("prefix");
  if (prefix) obj.ownPrefixes.push(prefix);
}

/** Walks consecutive `.method[<T>](...)` links starting at `from`. */
function walkChain(code: string, from: number): { steps: ChainStep[]; end: number } {
  const steps: ChainStep[] = [];
  let i = from;
  while (i < code.length) {
    const dot = skipWs(code, i);
    if (code[dot] !== ".") break;
    const nameAt = skipWs(code, dot + 1);
    const nm = /^([A-Za-z_$][\w$]*)/.exec(code.slice(nameAt));
    if (!nm) break;
    const open = skipTypeArgsBeforeParen(code, nameAt + nm[0].length);
    if (code[open] !== "(") break;
    const close = closing(code, open);
    const method = nm[1]!;
    steps.push({
      method,
      offset: nameAt,
      openParen: open,
      args: CHAIN_METHODS.has(method) ? listArgs(code, open) : [],
    });
    i = close + 1;
  }
  return { steps, end: i };
}

/** Parses optional balanced `: Type` and `= [await]` after a variable name. */
function readVarTypeAndEquals(code: string, from: number): { varType: string | null; rhsStart: number } | null {
  let i = skipWs(code, from);
  let varType: string | null = null;
  if (code[i] === ":") {
    const typeStart = skipWs(code, i + 1);
    const limit = Math.min(code.length, typeStart + 2048);
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let angle = 0;
    let eq = -1;
    for (let k = typeStart; k < limit; k++) {
      const c = code[k]!;
      if (c === "(") paren++;
      else if (c === ")") paren = Math.max(0, paren - 1);
      else if (c === "[") bracket++;
      else if (c === "]") bracket = Math.max(0, bracket - 1);
      else if (c === "{") brace++;
      else if (c === "}") {
        if (brace === 0) break;
        brace--;
      } else if (c === "<") angle++;
      else if (c === ">" && code[k - 1] !== "=") angle = Math.max(0, angle - 1);
      else if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
        if (c === ";") break;
        if (c === "\n") {
          let prev = k - 1;
          while (prev >= typeStart && (code[prev] === " " || code[prev] === "\t" || code[prev] === "\r")) prev--;
          const prevCh = prev >= typeStart ? code[prev]! : "";
          const next = skipWs(code, k + 1);
          const nextCh = code[next] ?? "";
          const continues =
            prevCh === "|" ||
            prevCh === "&" ||
            prevCh === ":" ||
            prevCh === "," ||
            (prevCh === ">" && code[prev - 1] === "=") ||
            nextCh === "|" ||
            nextCh === "&" ||
            nextCh === "=" ||
            nextCh === "?" ||
            nextCh === ":";
          if (!continues || STMT_START.test(code.slice(next, next + 16))) break;
        }
        if (c === "=" && code[k + 1] !== "=" && code[k + 1] !== ">") {
          eq = k;
          break;
        }
      }
    }
    if (eq < 0) return null;
    varType = code.slice(typeStart, eq).trim() || null;
    i = eq;
  }
  if (code[i] !== "=" || code[i + 1] === "=" || code[i + 1] === ">") return null;
  let rhsStart = skipWs(code, i + 1);
  const aw = /^await\s+/.exec(code.slice(rhsStart));
  if (aw) rhsStart += aw[0].length;
  return { varType, rhsStart };
}

/** Recognizes `fp(ident)` from `fastify-plugin` wrapping a named function identifier. */
function matchFastifyPluginRef(file: NodeFile, from: number): { target: string; end: number } | null {
  const { code, imports } = file;
  const i = skipWs(code, from);
  const m = /^([A-Za-z_$][\w$]*)\s*\(/.exec(code.slice(i));
  if (!m) return null;
  const bound = imports.get(m[1]!);
  if (!bound || !isFastifyPluginPkg(bound.specifier)) return null;
  const open = i + m[0].length - 1;
  const args = listArgs(code, open);
  if (!args.length) return null;
  const argText = code.slice(args[0]![0], args[0]![1]).trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(argText)) return null;
  return { target: argText, end: closing(code, open) + 1 };
}

function parseStatements(file: NodeFile) {
  const {
    code,
    strings,
    scopes,
    exports,
    constants,
    objectConstants,
    aliases,
    fastifyPluginRefs,
    functions,
    chains,
    helperCalls,
  } = file;
  const consumed = new Set<number>();
  const markConsumed = (from: number, to: number) => {
    for (let k = from; k < to; k++) consumed.add(k);
  };
  /** Marks only the receiver and `.method(` headers consumed, leaving callback bodies scannable. */
  const markChainHeaders = (headStart: number, headEnd: number, steps: readonly ChainStep[]) => {
    markConsumed(headStart, headEnd);
    for (const s of steps) markConsumed(s.offset - 1, s.openParen);
  };

  // 1. Enum declarations: `enum Routes { Users = "/users" }`
  const enumRe = /(?:^|[;{\n])[ \t]*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)\s*\{/g;
  for (const m of code.matchAll(enumRe)) {
    const name = m[1]!;
    const open = m.index + m[0].length - 1;
    const close = closing(code, open);
    const members = new Map<string, Span>();
    for (const part of listArgs(code, open)) {
      const em = /^([A-Za-z_$][\w$]*)\s*=\s*/.exec(code.slice(part[0], part[1]));
      if (em) members.set(em[1]!, trimSpan(code, [part[0] + em[0].length, part[1]]));
    }
    if (members.size) objectConstants.set(name, members);
    if (/\bexport\b/.test(m[0])) exports.set(name, { kind: "local", name });
    markConsumed(m.index, close + 1);
  }

  // 2. Named function declarations: `[export [default]] [async] function name(...) { ... }`
  const fnDeclRe =
    /(?:^|[;{\n])[ \t]*(?:(export)\s+(?:(default)\s+)?)?(?:async\s+)?function(?:\s*\*)?\s+([A-Za-z_$][\w$]*)\s*/g;
  for (const m of code.matchAll(fnDeclRe)) {
    const fnStart = m.index + m[0].search(/(?:export|async|function)\b/);
    const parsed = parseFunctionExpr(file, m.index + m[0].search(/(?:async\s+)?function/), m[3]!, null);
    if (!parsed) continue;
    functions.push(parsed.fn);
    if (m[2]) exports.set("default", { kind: "local", name: m[3]! });
    else if (m[1]) exports.set(m[3]!, { kind: "local", name: m[3]! });
    // Don't mark body consumed — route calls live inside it! Only mark signature header.
    markConsumed(fnStart, parsed.fn.body[0]);
  }

  // 3. Variable declarations: `[export] const|let|var name [: Type] = [await] <rhs>`
  const varRe = /(?:^|[;{\n])[ \t]*(?:(export)\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/g;
  for (const m of code.matchAll(varRe)) {
    const varName = m[2]!;
    const parsedDecl = readVarTypeAndEquals(code, m.index + m[0].length);
    if (!parsedDecl) continue;
    const { varType, rhsStart } = parsedDecl;
    const declAt = m.index + m[0].search(/(?:export|const|let|var)\b/);
    const scope = enclosingScope(scopes, code.length, declAt);
    const isTopLevel = scope[0] === 0 && scope[1] === code.length;
    if (m[1]) exports.set(varName, { kind: "local", name: varName });

    // Skip `const x = require("...")[.member]` plain module binding (already in `imports`).
    const plainReq = readRequire(code, strings, rhsStart);
    if (plainReq) {
      const afterReq = skipWs(code, plainReq.end);
      if (code[afterReq] !== "(" && code[afterReq] !== ".") continue;
    }

    // Direct framework constructor + optional chain (`const app = new Hono().basePath("/api").get(...)`).
    const ctor = matchConstructor(file, rhsStart, varName, scope);
    if (ctor) {
      const { steps } = walkChain(code, ctor.end);
      if (steps.length) {
        // When the chain produces a derived object (`.basePath(...)` / 1-arg `.route(...)`), leave
        // the root anonymous so cross-file lookups wait for the derived object instead of binding early.
        if (chainCreatesDerivedObject(ctor.obj.kind, steps)) ctor.obj.name = "";
        chains.push({
          rootObject: ctor.obj,
          rootExpr: "",
          rootOffset: rhsStart,
          assignedTo: varName,
          assignedScope: scope,
          steps,
        });
      }
      markChainHeaders(rhsStart, ctor.end, steps);
      continue;
    }

    // Named `fp(usersPlugin)` wrapper from `fastify-plugin`.
    const fpRef = matchFastifyPluginRef(file, rhsStart);
    if (fpRef) {
      fastifyPluginRefs.add(fpRef.target);
      aliases.push({ name: varName, target: fpRef.target, scope, offset: declAt });
      markConsumed(rhsStart, fpRef.end);
      continue;
    }

    // Function / arrow / inline `fp(async function ...)` expression.
    const fnExpr = parseFunctionExpr(file, rhsStart, varName, varType);
    if (fnExpr) {
      functions.push(fnExpr.fn);
      markConsumed(rhsStart, fnExpr.fn.body[0]);
      continue;
    }

    // Chain starting from an existing receiver (`const api = app.basePath("/api").get(...)`, `const u = router.route("/u")`).
    const chainHead = /^([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)?)\s*(?=\.)/.exec(code.slice(rhsStart));
    if (chainHead) {
      const head = chainHead[1]!.replace(/\s+/g, "");
      const headEnd = rhsStart + chainHead[0].length;
      const { steps } = walkChain(code, headEnd);
      if (steps.length && steps.some((s) => CHAIN_METHODS.has(s.method))) {
        chains.push({
          rootObject: null,
          rootExpr: head,
          rootOffset: rhsStart,
          assignedTo: varName,
          assignedScope: scope,
          steps,
        });
        markChainHeaders(rhsStart, headEnd, steps);
        continue;
      }
    }

    // Constants (top-level exportable or function/block-scoped), object constants, and variable/factory aliases.
    const end = exprEnd(code, rhsStart);
    const rhsSpan = trimSpan(code, [rhsStart, end]);
    const rhsText = code.slice(rhsSpan[0], rhsSpan[1]);
    if (isTopLevel) {
      constants.set(varName, rhsSpan);
      if (code[rhsSpan[0]] === "{") {
        const props = objectProps(code, strings, rhsSpan[0]);
        if (props.size) objectConstants.set(varName, props);
      }
    } else {
      file.scopedConstants.push({ name: varName, value: rhsSpan, scope });
      if (code[rhsSpan[0]] === "{") {
        const props = objectProps(code, strings, rhsSpan[0]);
        if (props.size) file.scopedObjectConstants.push({ name: varName, props, scope });
      }
    }
    if (
      /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?$/.test(rhsText) ||
      /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?\([\s\S]*\)$/.test(rhsText)
    ) {
      aliases.push({ name: varName, target: rhsText, scope, offset: declAt });
    }
  }

  // 4. `export default <rhs>` and CommonJS `module.exports = <rhs>` / `exports.<k> = <rhs>`.
  const exportDefaultRe = /(?:^|[;{\n])[ \t]*export\s+default\s+/g;
  for (const m of code.matchAll(exportDefaultRe)) {
    const rhsStart = m.index + m[0].length;
    if (/^(?:(?:abstract\s+)?class|(?:async\s+)?function(?:\s*\*)?\s+[A-Za-z_$])/.test(code.slice(rhsStart))) continue;
    parseExportedExpr(file, "default", rhsStart, markConsumed, markChainHeaders);
  }
  const cjsExportsRe = /(?:^|[;{\n])[ \t]*(?:module\.)?exports(?:\.([A-Za-z_$][\w$]*))?\s*=(?!=)\s*/g;
  for (const m of code.matchAll(cjsExportsRe)) {
    const rhsStart = m.index + m[0].length;
    const key = m[1] ?? "default";
    if (key === "default" && code[rhsStart] === "{") {
      const props = objectProps(code, strings, rhsStart);
      for (const [k, span] of props) {
        const text = code.slice(span[0], span[1]).trim();
        if (/^[A-Za-z_$][\w$]*$/.test(text)) exports.set(k, { kind: "local", name: text });
      }
      continue;
    }
    parseExportedExpr(file, key, rhsStart, markConsumed, markChainHeaders);
  }

  // Promote any `FuncDecl` wrapped via `fp(namedFn)` to a Fastify plugin with a `Fastify` param object.
  for (const fn of functions) {
    if (fastifyPluginRefs.has(fn.name)) {
      fn.fastifyPlugin = true;
      if (!fn.paramObject && fn.param0) {
        fn.paramObject = addObject(file, fn.param0.name, "Fastify", fn.body, fn.body[0]);
      }
    }
  }

  // 5. Standalone call chains (`receiver.get(...)`, `router.route("/x").get(...).post(...)`, `app.use(...)`).
  const callStartRe = /([A-Za-z_$][\w$]*)\s*(?=\.)/g;
  for (const m of code.matchAll(callStartRe)) {
    if (consumed.has(m.index)) continue;
    const prev = m.index > 0 ? code[m.index - 1]! : "";
    if (prev === "." || /[\w$]/.test(prev)) continue;
    const head = m[1]!;
    if (head === "import" || head === "export" || head === "return" || head === "new" || head === "await") continue;
    // Allow one member hop before the method call (`routes.users.get(...)` or `this.app.get(...)`).
    let afterHead = m.index + m[1]!.length;
    let rootExpr = head;
    const firstWalk = walkChain(code, afterHead);
    if (firstWalk.steps.length) {
      if (firstWalk.steps.some((s) => CHAIN_METHODS.has(s.method))) {
        chains.push({
          rootObject: null,
          rootExpr,
          rootOffset: m.index,
          assignedTo: null,
          assignedScope: null,
          steps: firstWalk.steps,
        });
        // Mark the `.method(` headers consumed, NOT the callback bodies inside `(...)`!
        for (const s of firstWalk.steps) markConsumed(s.offset - 1, s.openParen);
        markConsumed(m.index, afterHead);
      }
      continue;
    }
    // Check `a.b.method(...)` (namespace import or object member like `api.router.get(...)`).
    const dot = skipWs(code, afterHead);
    if (code[dot] !== ".") continue;
    const propAt = skipWs(code, dot + 1);
    const pm = /^([A-Za-z_$][\w$]*)/.exec(code.slice(propAt));
    if (!pm) continue;
    rootExpr = `${head}.${pm[1]!}`;
    afterHead = propAt + pm[0].length;
    const secondWalk = walkChain(code, afterHead);
    if (secondWalk.steps.length && secondWalk.steps.some((s) => CHAIN_METHODS.has(s.method))) {
      chains.push({
        rootObject: null,
        rootExpr,
        rootOffset: m.index,
        assignedTo: null,
        assignedScope: null,
        steps: secondWalk.steps,
      });
      for (const s of secondWalk.steps) markConsumed(s.offset - 1, s.openParen);
      markConsumed(m.index, afterHead);
    }
  }

  // 6. Helper function calls passing a router/app: `registerUsers(app)` / `registerRoutes(apiRouter)`.
  const helperRe = /([A-Za-z_$][\w$]*)\s*\(/g;
  const SKIP_CALLEES = new Set([
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "function",
    "return",
    "require",
    "import",
    "super",
    "typeof",
    "new",
  ]);
  for (const m of code.matchAll(helperRe)) {
    if (consumed.has(m.index)) continue;
    const prev = m.index > 0 ? code[m.index - 1]! : "";
    if (prev === "." || /[\w$]/.test(prev)) continue;
    const callee = m[1]!;
    if (SKIP_CALLEES.has(callee)) continue;
    const open = m.index + m[0].length - 1;
    const args = listArgs(code, open);
    if (!args.length) continue;
    const arg0 = code.slice(args[0]![0], args[0]![1]).trim();
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?$/.test(arg0)) {
      helperCalls.push({ callee, arg0, offset: m.index });
    }
  }
  // Keep chains in source order so outer `register(...)` callbacks always run before inner chains.
  chains.sort((a, b) => a.rootOffset - b.rootOffset);
}

function parseExportedExpr(
  file: NodeFile,
  exportKey: string,
  rhsStart: number,
  markConsumed: (from: number, to: number) => void,
  markChainHeaders: (headStart: number, headEnd: number, steps: readonly ChainStep[]) => void,
) {
  const { code, exports, fastifyPluginRefs, functions, chains } = file;
  const synthetic = exportKey === "default" ? "$default" : `$exp_${exportKey}`;
  const fullScope: Span = [0, code.length];

  const ctor = matchConstructor(file, rhsStart, synthetic, fullScope);
  if (ctor) {
    exports.set(exportKey, { kind: "local", name: synthetic });
    const { steps } = walkChain(code, ctor.end);
    if (steps.length) {
      if (chainCreatesDerivedObject(ctor.obj.kind, steps)) ctor.obj.name = "";
      chains.push({
        rootObject: ctor.obj,
        rootExpr: "",
        rootOffset: rhsStart,
        assignedTo: synthetic,
        assignedScope: fullScope,
        steps,
      });
    }
    markChainHeaders(rhsStart, ctor.end, steps);
    return;
  }

  const fpRef = matchFastifyPluginRef(file, rhsStart);
  if (fpRef) {
    fastifyPluginRefs.add(fpRef.target);
    exports.set(exportKey, { kind: "local", name: fpRef.target });
    markConsumed(rhsStart, fpRef.end);
    return;
  }

  const fnExpr = parseFunctionExpr(file, rhsStart, synthetic, null);
  if (fnExpr) {
    functions.push(fnExpr.fn);
    exports.set(exportKey, { kind: "local", name: synthetic });
    markConsumed(rhsStart, fnExpr.fn.body[0]);
    return;
  }

  // Exported fluent chain (`export default router.get("/x", h)` / `export default app.basePath("/v1")`).
  const chainHead = /^([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)?)\s*(?=\.)/.exec(code.slice(rhsStart));
  if (chainHead) {
    const head = chainHead[1]!.replace(/\s+/g, "");
    const headEnd = rhsStart + chainHead[0].length;
    const { steps } = walkChain(code, headEnd);
    if (steps.length && steps.some((s) => CHAIN_METHODS.has(s.method))) {
      exports.set(exportKey, { kind: "local", name: synthetic });
      chains.push({
        rootObject: null,
        rootExpr: head,
        rootOffset: rhsStart,
        assignedTo: synthetic,
        assignedScope: fullScope,
        steps,
      });
      markChainHeaders(rhsStart, headEnd, steps);
      return;
    }
  }

  const end = exprEnd(code, rhsStart);
  const text = code.slice(rhsStart, end).trim();
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    exports.set(exportKey, { kind: "local", name: text });
  }
}

// ------------------------------------------------------------------ NestJS classes & decorators

function resolveNestDecorator(imports: Map<string, ImportBinding>, rawName: string): string | null {
  const [head, member] = rawName.split(".");
  if (!head) return null;
  const bound = imports.get(head);
  if (!bound || !isNestCommonPkg(bound.specifier) || bound.typeOnly) return null;
  const canonical = bound.imported === "*" ? (member ?? "") : member ? "" : bound.imported;
  if (canonical === "Controller" || canonical in NEST_HTTP_DECORATORS) return canonical;
  return null;
}

/** Reads consecutive `@Decorator` / `@Decorator(...)` starting at `from`. */
function readDecorators(file: NodeFile, from: number, limit: number): { decorators: NestDecorator[]; end: number } {
  const { code, imports } = file;
  const decorators: NestDecorator[] = [];
  let i = from;
  while (i < limit) {
    i = skipWs(code, i);
    if (code[i] !== "@") break;
    const atOffset = i;
    i = skipWs(code, i + 1);
    const nm = /^([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)/.exec(code.slice(i, limit));
    if (!nm) break;
    const rawName = nm[1]!.replace(/\s+/g, "");
    i += nm[0].length;
    const open = skipTypeArgsBeforeParen(code, i);
    let args: Span[] = [];
    if (open < limit && code[open] === "(") {
      args = listArgs(code, open);
      i = closing(code, open) + 1;
    }
    const canonical = resolveNestDecorator(imports, rawName);
    if (canonical) decorators.push({ name: canonical, args, offset: atOffset });
  }
  return { decorators, end: i };
}

function parseNestClasses(file: NodeFile) {
  const { code, imports, exports, nestClasses } = file;
  let hasNestCommon = false;
  for (const b of imports.values()) {
    if (isNestCommonPkg(b.specifier) && !b.typeOnly) {
      hasNestCommon = true;
      break;
    }
  }
  if (!hasNestCommon) return;

  let i = 0;
  let depth = 0;
  while (i < code.length) {
    const c = code[i]!;
    if (c === "{" || c === "(" || c === "[") {
      depth++;
      i++;
      continue;
    }
    if (c === "}" || c === ")" || c === "]") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth > 0) {
      i++;
      continue;
    }
    let decorators: NestDecorator[] = [];
    let scanFrom = i;
    if (c === "@") {
      const dec = readDecorators(file, i, code.length);
      decorators = dec.decorators;
      scanFrom = skipWs(code, dec.end);
    }
    const cls = /^(?:(export)\s+(?:(default)\s+)?)?(?:(abstract)\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(
      code.slice(scanFrom),
    );
    if (!cls) {
      i = c === "@" ? Math.max(i + 1, scanFrom) : i + 1;
      continue;
    }
    const className = cls[4]!;
    if (cls[2]) exports.set("default", { kind: "local", name: className });
    else if (cls[1]) exports.set(className, { kind: "local", name: className });

    // Scan class header up to `{` to capture optional `extends Base`.
    let headerEnd = scanFrom + cls[0].length;
    let angle = 0;
    while (headerEnd < code.length) {
      const hc = code[headerEnd]!;
      if (hc === "<") angle++;
      else if (hc === ">" && code[headerEnd - 1] !== "=") angle = Math.max(0, angle - 1);
      else if (hc === "{" && angle === 0) break;
      headerEnd++;
    }
    if (code[headerEnd] !== "{") {
      i = headerEnd + 1;
      continue;
    }
    const headerTail = code.slice(scanFrom + cls[0].length, headerEnd);
    const ext = /\bextends\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)/.exec(headerTail);
    const bodyClose = closing(code, headerEnd);
    const methods = parseClassMethods(file, headerEnd + 1, bodyClose);
    nestClasses.push({
      name: className,
      abstract: Boolean(cls[3]),
      base: ext ? ext[1]! : null,
      decorators,
      methods,
    });
    i = bodyClose + 1;
  }
}

function parseClassMethods(file: NodeFile, from: number, end: number): NestMethod[] {
  const { code } = file;
  const methods: NestMethod[] = [];
  let i = from;
  while (i < end) {
    i = skipWs(code, i);
    if (i >= end) break;
    if (code[i] === ";") {
      i++;
      continue;
    }
    let decorators: NestDecorator[] = [];
    if (code[i] === "@") {
      const dec = readDecorators(file, i, end);
      decorators = dec.decorators;
      i = skipWs(code, dec.end);
    }
    // Skip member modifiers (`public`, `private`, `protected`, `readonly`, `static`, `abstract`, `override`, `async`).
    while (i < end) {
      const mod = /^(?:public|private|protected|readonly|static|abstract|override|async)\b\s*/.exec(code.slice(i, end));
      if (!mod) break;
      i += mod[0].length;
    }
    const nm = /^([A-Za-z_$][\w$]*)/.exec(code.slice(i, end));
    if (!nm) {
      i = skipClassMember(code, i, end);
      continue;
    }
    const memberName = nm[1]!;
    const afterName = i + nm[0].length;
    const open = skipTypeArgsBeforeParen(code, afterName, true);
    if (open < end && code[open] === "(") {
      const closeParen = closing(code, open);
      const httpDecs = decorators.filter((d) => d.name in NEST_HTTP_DECORATORS);
      if (httpDecs.length && memberName !== "constructor") {
        methods.push({ name: memberName, decorators: httpDecs });
      }
      // Advance past method signature and body (or `;` for abstract/overload signatures).
      i = skipClassMember(code, closeParen + 1, end);
    } else {
      i = skipClassMember(code, afterName, end);
    }
  }
  return methods;
}

/** Advances past a class member (field initializer or method return type + body) at class-body depth. */
function skipClassMember(code: string, from: number, end: number): number {
  let depth = 0;
  for (let i = from; i < end; i++) {
    const c = code[i]!;
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "{") {
      const close = closing(code, i);
      if (depth === 0) return Math.min(close + 1, end);
      i = close;
    } else if (c === ";" && depth === 0) return i + 1;
    else if (c === "\n" && depth === 0) {
      const next = skipWs(code, i + 1);
      if (
        next >= end ||
        code[next] === "@" ||
        /^(?:public|private|protected|readonly|static|abstract|override|async)\b/.test(code.slice(next, end))
      ) {
        return next;
      }
    }
  }
  return end;
}

/** Parses one JS/TS source for `routesOf`. */
export function parseNode(source: NodeSource): NodeFile {
  const { code, strings } = maskJavaScript(source.text, /\.[jt]sx$/i.test(source.rel));
  const file: NodeFile = {
    source,
    module: moduleOf(source.rel),
    code,
    strings,
    scopes: collectScopes(code),
    imports: new Map(),
    exports: new Map(),
    starExports: [],
    constants: new Map(),
    objectConstants: new Map(),
    scopedConstants: [],
    scopedObjectConstants: [],
    aliases: [],
    fastifyPluginRefs: new Set(),
    objects: [],
    functions: [],
    chains: [],
    helperCalls: [],
    nestClasses: [],
  };
  parseImportsAndExports(file);
  parseStatements(file);
  parseNestClasses(file);
  return file;
}

// ------------------------------------------------------------------ path normalization & joining

/** Joins a prefix and a route path with a single `/` and no spurious trailing slash. */
function joinPath(prefix: string, rule: string): string {
  const p = prefix.replace(/\/+$/, "");
  const r = rule.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!p && !r) return "/";
  if (!p) return `/${r}`;
  if (!r) return p.startsWith("/") ? p : `/${p}`;
  return `${p.startsWith("/") ? p : `/${p}`}/${r}`;
}

/** The offset after the `(…)` or `{…}` group at `from`, or `from` when there is none or it isn't closed. */
function groupEnd(text: string, from: number): number {
  const open = text[from];
  if (open !== "(" && open !== "{") return from;
  const close = open === "(" ? ")" : "}";
  let depth = 0;
  for (let k = from; k < text.length; k++) {
    if (text[k] === "\\") k++;
    else if (text[k] === open) depth++;
    else if (text[k] === close && --depth === 0) return k + 1;
  }
  return from;
}

/**
 * Normalizes Node.js path parameters to `{name}`:
 * - `:id`, `:id?`, `:id+`, `:id*` → `{id}`
 * - Express / Koa / Fastify regex `:id(\d+)` and Hono `:id{[0-9]+}` → `{id}`
 * - Express v5 / NestJS 11 named wildcard `*splat` → `{splat}` and optional `{/:id}` → `/{id}`
 * - Several parameters in one segment, `:from-:to` → `{from}-{to}`; in Hono a parameter is a whole segment and its
 *   name may contain `-`, so `:user-id` → `{user-id}`
 * - Unnamed wildcard `*` stays `*`; literal RPC colons like `/items:batchGet` stay intact.
 */
export function normalizePath(path: string, framework?: NodeFramework): string {
  const hono = framework === "Hono";
  // Express v5 optional segment `{/:id}` → `/:id`.
  const expanded = path.replace(/\{\/([^}]+)\}/g, "/$1");
  const paramName = hono ? /^:([A-Za-z_][\w-]*)/ : /^:([A-Za-z_]\w*)/;
  // A colon after a word or another parameter is an RPC verb, after `:` or `\` an escaped one.
  const beforeParam = hono ? /\// : /[^\w:\\(){}?+*]/;
  let out = "";
  let i = 0;
  // Whether the current segment has a parameter already.
  let inParamSegment = false;
  while (i < expanded.length) {
    const ch = expanded[i]!;
    if (ch === "/") inParamSegment = false;
    if (ch === ":" && (i === 0 || beforeParam.test(expanded[i - 1]!))) {
      const m = paramName.exec(expanded.slice(i));
      if (m) {
        out += `{${m[1]!}}`;
        inParamSegment = true;
        i = groupEnd(expanded, i + m[0].length);
        if (i < expanded.length && (expanded[i] === "?" || expanded[i] === "+" || expanded[i] === "*")) i++;
        continue;
      }
    }
    if (!hono && (ch === "(" || ch === "{") && expanded[i - 1] !== "\\") {
      const end = groupEnd(expanded, i);
      if (end > i) {
        // After a parameter, an unnamed regex is a wildcard and an optional part is left out; elsewhere they stay as written.
        if (!inParamSegment) out += expanded.slice(i, end);
        else if (ch === "(") out += "*";
        i = end;
        if (inParamSegment && /[?+*]/.test(expanded[i] ?? "")) i++;
        continue;
      }
    }
    if (ch === "*" && (i === 0 || expanded[i - 1] === "/")) {
      const m = /^\*([A-Za-z_][\w-]*)/.exec(expanded.slice(i));
      if (m) {
        out += `{${m[1]!}}`;
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  const clean = out.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  if (!clean) return "/";
  return clean.startsWith("/") ? clean : `/${clean}`;
}

// ------------------------------------------------------------------ relative module resolution

/** Non-JS/TS asset extensions that can never contain Node.js routes, plugins or path constants. */
const ASSET_EXT =
  /\.(?:css|scss|sass|less|styl|json|jsonc|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp[34]|wav|pdf|md|mdx|txt|html?|xml|ya?ml|toml|sql|graphql|gql|wasm|map|lock|vue|svelte|astro)$/i;

/** Project root prefix of `f` (normalized to `/`, no trailing slash). */
function fileRootOf(f: NodeFile): string {
  const normPath = f.source.path.replaceAll("\\", "/");
  const normRel = f.source.rel.replaceAll("\\", "/");
  return normPath.slice(0, Math.max(0, normPath.length - normRel.length)).replace(/\/$/, "");
}

/** Resolves a relative specifier (`./users`, `../routes/users.js`, `.`, `..`) against `fromRel` (project-relative `/`-path). */
export function resolveRelativeCandidates(fromRel: string, specifier: string): string[] {
  if (!specifier.startsWith("./") && !specifier.startsWith("../") && specifier !== "." && specifier !== "..") return [];
  const cleanSpec = specifier.replace(/[?#].*$/, "");
  if (ASSET_EXT.test(cleanSpec)) return [];
  const isDirOnly =
    cleanSpec === "." ||
    cleanSpec === ".." ||
    cleanSpec.endsWith("/") ||
    cleanSpec.endsWith("/.") ||
    cleanSpec.endsWith("/..");
  const baseParts = fromRel.replaceAll("\\", "/").split("/").slice(0, -1);
  for (const part of cleanSpec.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!baseParts.length) return [];
      baseParts.pop();
    } else baseParts.push(part);
  }
  const joined = baseParts.join("/");
  if (!joined) return JS_EXTS.map((ext) => `index${ext}`);
  if (isDirOnly) return JS_EXTS.map((ext) => `${joined}/index${ext}`);
  const stem = joined.replace(EXT_STRIP, "");
  const out: string[] = [];
  if (joined !== stem) {
    out.push(joined);
    // An explicit JS/TS extension (`./users.js` -> `./users.ts`) names a file, not a directory index.
    for (const ext of JS_EXTS) out.push(`${stem}${ext}`);
    return [...new Set(out)];
  }
  for (const ext of JS_EXTS) out.push(`${stem}${ext}`);
  for (const ext of JS_EXTS) out.push(`${stem}/index${ext}`);
  return [...new Set(out)];
}

/** Collects identifier heads appearing in a masked code span (for scoping relative module loads). */
function collectIdentifiers(code: string, span: Span, into: Set<string>) {
  const slice = code.slice(span[0], span[1]);
  for (const m of slice.matchAll(/[A-Za-z_$][\w$]*/g)) into.add(m[0]!);
}

/**
 * Relative modules actually referenced by route declarations, mounts, plugins, NestJS base
 * controllers, path/prefix constants, or barrel re-exports of those bindings that are not yet in
 * `files`. Unrelated imports (services, DTOs, CSS, JSON) are never returned.
 */
export function missingRelativeModules(files: readonly NodeFile[]): Array<{ file: NodeFile; specifier: string }> {
  const byKey = new Map<string, NodeFile>();
  for (const f of files) byKey.set(`${fileRootOf(f)}\0${f.source.rel.replaceAll("\\", "/")}`, f);

  const seen = new Set<string>();
  const out: Array<{ file: NodeFile; specifier: string }> = [];

  const consider = (file: NodeFile, specifier: string) => {
    const root = fileRootOf(file);
    const candidates = resolveRelativeCandidates(file.source.rel, specifier);
    if (!candidates.length || candidates.some((c) => byKey.has(`${root}\0${c}`))) return;
    const key = `${root}\0${file.source.rel}\0${specifier}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ file, specifier });
  };

  const resolveLoaded = (file: NodeFile, specifier: string): NodeFile | undefined => {
    const root = fileRootOf(file);
    for (const rel of resolveRelativeCandidates(file.source.rel, specifier)) {
      const hit = byKey.get(`${root}\0${rel}`);
      if (hit) return hit;
    }
    return undefined;
  };

  // Track which exported names other indexed files actually import from each loaded file (for barrels & multi-hop constants).
  const wantedExportsOf = new Map<NodeFile, Set<string>>();
  const markWantedExport = (target: NodeFile, name: string): boolean => {
    let set = wantedExportsOf.get(target);
    if (!set) {
      set = new Set();
      wantedExportsOf.set(target, set);
    }
    if (set.has(name)) return false;
    set.add(name);
    return true;
  };

  const expandLocalRefs = (file: NodeFile, refs: Set<string>) => {
    let grew = true;
    for (let hop = 0; grew && hop < 4; hop++) {
      grew = false;
      const before = refs.size;
      for (const name of [...refs]) {
        const c = file.constants.get(name);
        if (c) collectIdentifiers(file.code, c, refs);
        const oc = file.objectConstants.get(name);
        if (oc) for (const span of oc.values()) collectIdentifiers(file.code, span, refs);
        for (const sc of file.scopedConstants) if (sc.name === name) collectIdentifiers(file.code, sc.value, refs);
        for (const soc of file.scopedObjectConstants) {
          if (soc.name === name) for (const span of soc.props.values()) collectIdentifiers(file.code, span, refs);
        }
        for (const a of file.aliases) {
          if (a.name === name) {
            const head = a.target.split(/[.(]/)[0];
            if (head) refs.add(head);
          }
        }
      }
      grew = refs.size > before;
    }
  };

  const followRefs = (file: NodeFile, refs: Set<string>): boolean => {
    let added = false;
    expandLocalRefs(file, refs);
    for (const name of refs) {
      const binding = file.imports.get(name);
      if (!binding || binding.typeOnly) continue;
      consider(file, binding.specifier);
      const hit = resolveLoaded(file, binding.specifier);
      if (hit && markWantedExport(hit, binding.cjs ? "*" : binding.imported)) added = true;
    }
    return added;
  };

  for (const file of files) {
    const refs = new Set<string>();

    for (const obj of file.objects) {
      for (const p of obj.ownPrefixes) collectIdentifiers(file.code, p, refs);
    }
    for (const name of file.fastifyPluginRefs) refs.add(name);
    for (const chain of file.chains) {
      if (chain.rootExpr) {
        const head = chain.rootExpr.split(".")[0];
        if (head) refs.add(head);
      }
      for (const step of chain.steps) {
        if (!CHAIN_METHODS.has(step.method)) continue;
        for (const arg of step.args) {
          collectIdentifiers(file.code, arg, refs);
          if (step.method === "use" || step.method === "register" || step.method === "route") {
            const req = readRequire(file.code, file.strings, arg[0]);
            if (req) {
              consider(file, req.specifier);
              const hit = resolveLoaded(file, req.specifier);
              if (hit) markWantedExport(hit, req.member ?? "default");
            }
          }
        }
      }
    }
    for (const hc of file.helperCalls) {
      const argHead = hc.arg0.split(".")[0];
      // Only chase `callee` when `arg0` is a known local/imported/chain-assigned identifier or param that could be a router/app.
      if (
        argHead &&
        (file.objects.some((o) => o.name === argHead) ||
          file.imports.has(argHead) ||
          file.aliases.some((a) => a.name === argHead) ||
          file.chains.some((c) => c.assignedTo === argHead) ||
          file.functions.some((f) => f.param0?.name === argHead))
      ) {
        refs.add(hc.callee);
        refs.add(argHead);
      }
    }
    for (const cls of file.nestClasses) {
      if (cls.base) {
        const head = cls.base.split(".")[0];
        if (head) refs.add(head);
      }
      for (const d of cls.decorators) for (const arg of d.args) collectIdentifiers(file.code, arg, refs);
      for (const m of cls.methods)
        for (const d of m.decorators) for (const arg of d.args) collectIdentifiers(file.code, arg, refs);
    }

    followRefs(file, refs);
  }

  // Propagate wanted exports across multi-level barrels and auxiliary constant chains until fixpoint.
  for (let pass = 0; pass < MAX_HOPS; pass++) {
    let progressed = false;
    for (const [file, wanted] of [...wantedExportsOf]) {
      const all = wanted.has("*");
      const localWanted = new Set<string>();
      for (const [expName, exp] of file.exports) {
        if (!all && !wanted.has(expName)) continue;
        if (exp.kind === "reexport") {
          consider(file, exp.specifier);
          const hit = resolveLoaded(file, exp.specifier);
          if (hit && markWantedExport(hit, exp.imported)) progressed = true;
        } else {
          localWanted.add(exp.name);
        }
      }
      if (localWanted.size && followRefs(file, localWanted)) progressed = true;
      const missingNamed = [...wanted].filter((w) => w !== "default" && w !== "*" && !file.exports.has(w));
      if (all || missingNamed.length) {
        for (const spec of file.starExports) {
          consider(file, spec);
          const hit = resolveLoaded(file, spec);
          if (!hit) continue;
          if (all) {
            if (markWantedExport(hit, "*")) progressed = true;
          } else {
            for (const name of missingNamed) if (markWantedExport(hit, name)) progressed = true;
          }
        }
      }
    }
    if (!progressed) break;
  }

  return out;
}

/** True when any file in `files` imports a relative specifier that could resolve to `targetPath`. */
export function isRelativeImportTarget(files: Iterable<NodeFile>, targetPath: string): boolean {
  const normTarget = targetPath.replaceAll("\\", "/");
  for (const file of files) {
    const root = fileRootOf(file);
    if (!normTarget.startsWith(`${root}/`)) continue;
    const targetRel = normTarget.slice(root.length + 1);
    for (const binding of file.imports.values()) {
      if (binding.typeOnly) continue;
      if (resolveRelativeCandidates(file.source.rel, binding.specifier).includes(targetRel)) return true;
    }
    for (const spec of file.starExports) {
      if (resolveRelativeCandidates(file.source.rel, spec).includes(targetRel)) return true;
    }
    for (const exp of file.exports.values()) {
      if (exp.kind === "reexport" && resolveRelativeCandidates(file.source.rel, exp.specifier).includes(targetRel)) {
        return true;
      }
    }
  }
  return false;
}

// ------------------------------------------------------------------ cross-file resolution & route emission

const MAX_HOPS = 6;

export function nodeRoutes(sources: readonly NodeSource[]): NodeRoute[] {
  return routesOf(sources.map(parseNode));
}

export function routesOf(files: readonly NodeFile[]): NodeRoute[] {
  // Index files by project root + relative path so attached workspace folders never cross-wire.
  const byKey = new Map<string, NodeFile>();
  for (const f of files) byKey.set(`${fileRootOf(f)}\0${f.source.rel.replaceAll("\\", "/")}`, f);

  const resolveModule = (from: NodeFile, specifier: string): NodeFile | undefined => {
    const root = fileRootOf(from);
    for (const rel of resolveRelativeCandidates(from.source.rel, specifier)) {
      const hit = byKey.get(`${root}\0${rel}`);
      if (hit) return hit;
    }
    return undefined;
  };

  /** Evaluates a static string expression or array of them; returns `null` if any part is dynamic. */
  const valueOf = (file: NodeFile, span: Span, hops = 0): string[] | null => {
    if (hops > MAX_HOPS) return null;
    const { code, strings } = file;
    let [a, b] = trimSpan(code, span);
    if (a >= b) return null;
    while (a < b && code[a] === "(" && closing(code, a) === b - 1) [a, b] = trimSpan(code, [a + 1, b - 1]);

    // 1. Standalone string or template literal.
    const lit = stringAt(code, strings, [a, b]);
    if (lit) {
      if (lit.value !== null) return [lit.value];
      if (!lit.parts) return null;
      let acc = "";
      for (const part of lit.parts) {
        if (typeof part === "string") acc += part;
        else {
          const sub = valueOf(file, part, hops + 1);
          if (!sub || sub.length !== 1) return null;
          acc += sub[0]!;
        }
      }
      return [acc];
    }

    // 2. Array literal `["/a", "/b"]`.
    if (code[a] === "[" && closing(code, a) === b - 1) {
      const items = listArgs(code, a).map((item) => valueOf(file, item, hops + 1));
      return items.every((v) => v !== null) ? items.flat() : null;
    }

    // 3. Static `+` concatenation (`API_PREFIX + "/users"`).
    const plusParts = splitTopLevelPlus(code, a, b);
    if (plusParts.length > 1) {
      let acc = "";
      for (const part of plusParts) {
        const sub = valueOf(file, part, hops + 1);
        if (!sub || sub.length !== 1) return null;
        acc += sub[0]!;
      }
      return [acc];
    }

    // 4. Constant identifier or member (`API_V1`, `ROUTES.USERS`, `config.API_PREFIX`).
    const text = code
      .slice(a, b)
      .replace(/\s+as\s+(?:const|string)\b.*$/, "")
      .trim();
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?$/.test(text)) {
      return resolveConstant(file, text, hops + 1, a);
    }
    return null;
  };

  /** Finds the innermost scoped constant `name` visible at `atOffset` in `file`, if any. */
  const findScopedConstant = (file: NodeFile, name: string, atOffset: number): Span | undefined => {
    if (atOffset < 0) return undefined;
    let best: { value: Span; len: number } | undefined;
    for (const sc of file.scopedConstants) {
      if (sc.name !== name || atOffset < sc.scope[0] || atOffset > sc.scope[1]) continue;
      const len = sc.scope[1] - sc.scope[0];
      if (!best || len < best.len) best = { value: sc.value, len };
    }
    return best?.value;
  };

  const findScopedObjectProp = (file: NodeFile, name: string, prop: string, atOffset: number): Span | undefined => {
    if (atOffset < 0) return undefined;
    let best: { value: Span; len: number } | undefined;
    for (const soc of file.scopedObjectConstants) {
      if (soc.name !== name || atOffset < soc.scope[0] || atOffset > soc.scope[1]) continue;
      const v = soc.props.get(prop);
      if (!v) continue;
      const len = soc.scope[1] - soc.scope[0];
      if (!best || len < best.len) best = { value: v, len };
    }
    return best?.value;
  };

  const resolveConstant = (file: NodeFile, expr: string, hops: number, atOffset = -1): string[] | null => {
    if (hops > MAX_HOPS) return null;
    const [head, prop] = expr.split(".");
    if (!head) return null;
    if (!prop) {
      const scoped = findScopedConstant(file, head, atOffset);
      if (scoped) return valueOf(file, scoped, hops + 1);
      const local = file.constants.get(head);
      if (local) return valueOf(file, local, hops + 1);
      const bound = file.imports.get(head);
      if (!bound || bound.typeOnly) return null;
      const target = resolveModule(file, bound.specifier);
      return target ? resolveExportedConstant(target, bound.imported, hops + 1) : null;
    }
    const scopedObj = findScopedObjectProp(file, head, prop, atOffset);
    if (scopedObj) return valueOf(file, scopedObj, hops + 1);
    const objConst = file.objectConstants.get(head)?.get(prop);
    if (objConst) return valueOf(file, objConst, hops + 1);
    const bound = file.imports.get(head);
    if (!bound || bound.typeOnly) return null;
    const target = resolveModule(file, bound.specifier);
    if (!target) return null;
    if (bound.imported === "*" || bound.cjs) {
      const viaNs = resolveExportedConstant(target, prop, hops + 1);
      if (viaNs) return viaNs;
    }
    const resolved = resolveExportTarget(target, bound.imported, hops + 1);
    if (!resolved) return null;
    if (resolved.local === "*") return resolveExportedConstant(resolved.file, prop, hops + 1);
    const member = resolved.file.objectConstants.get(resolved.local)?.get(prop);
    return member ? valueOf(resolved.file, member, hops + 1) : null;
  };

  const resolveExportTarget = (
    file: NodeFile,
    name: string,
    hops: number,
  ): { file: NodeFile; local: string } | null => {
    if (hops > MAX_HOPS) return null;
    const exp = file.exports.get(name);
    if (exp) {
      if (exp.kind === "local") {
        // Follow local export of an imported binding (`import x from "./a"; export default x;`).
        const re = file.imports.get(exp.name);
        if (
          re &&
          !re.typeOnly &&
          !file.objects.some((o) => o.name === exp.name) &&
          !file.functions.some((f) => f.name === exp.name) &&
          !file.constants.has(exp.name) &&
          !file.objectConstants.has(exp.name) &&
          !file.nestClasses.some((c) => c.name === exp.name)
        ) {
          const next = resolveModule(file, re.specifier);
          if (next) return resolveExportTarget(next, re.imported, hops + 1);
        }
        return { file, local: exp.name };
      }
      const next = resolveModule(file, exp.specifier);
      if (!next) return null;
      if (exp.imported === "*") return { file: next, local: "*" };
      return resolveExportTarget(next, exp.imported, hops + 1);
    }
    if (name !== "default") {
      for (const spec of file.starExports) {
        const next = resolveModule(file, spec);
        const found = next ? resolveExportTarget(next, name, hops + 1) : null;
        if (found) return found;
      }
    }
    return null;
  };

  const resolveExportedConstant = (file: NodeFile, name: string, hops: number): string[] | null => {
    const target = resolveExportTarget(file, name, hops);
    if (!target || target.local === "*") return null;
    return resolveConstant(target.file, target.local, hops + 1);
  };

  // Dynamic objects created during chain evaluation (`.basePath(...)`, `.route(...)`, plain-JS Fastify plugin params).
  const extraObjects = new Map<NodeFile, WebObject[]>();
  const allObjectsOf = (file: NodeFile): WebObject[] => [...file.objects, ...(extraObjects.get(file) ?? [])];
  const createRuntimeObject = (
    file: NodeFile,
    name: string,
    kind: ObjectKind,
    scope: Span,
    declOffset: number,
    directParent?: { parent: WebObject; prefix: Span | null },
    routePath?: Span,
  ): WebObject => {
    const list = extraObjects.get(file) ?? [];
    extraObjects.set(file, list);
    const obj: WebObject = {
      file,
      id: file.objects.length + list.length,
      name,
      kind,
      scope,
      declOffset,
      ownPrefixes: [],
      ...(directParent ? { directParent } : {}),
      ...(routePath ? { routePath } : {}),
    };
    list.push(obj);
    return obj;
  };

  // Track dynamic Fastify/Express plugin param objects created when a plain-JS function is passed to `register(...)` / helper calls.
  const funcParamObjects = new Map<FuncDecl, WebObject>();
  for (const f of files) {
    for (const fn of f.functions) {
      if (fn.paramObject) funcParamObjects.set(fn, fn.paramObject);
    }
  }

  // Pre-collect inline `register(fn)` callback parameter scopes once per file so lexical shadowing
  // also defers inner routes whose enclosing `register` hasn't resolved yet (e.g. inside an untyped plugin).
  const inlineRegisterScopes = new Map<NodeFile, Array<{ name: string; body: Span }>>();
  for (const file of files) {
    const scopes: Array<{ name: string; body: Span }> = [];
    for (const chain of file.chains) {
      for (const step of chain.steps) {
        if (step.method !== "register" || !step.args.length) continue;
        const inline = parseFunctionExpr(file, step.args[0]![0], "", null, false);
        if (inline?.fn.param0) scopes.push({ name: inline.fn.param0.name, body: inline.fn.body });
      }
    }
    if (scopes.length) inlineRegisterScopes.set(file, scopes);
  }

  // Call-local maps so `routesOf` never mutates cached `NodeFile` / `WebObject` instances across invocations.
  const reboundNames = new Map<WebObject, string>();
  const extraOwnPrefixes = new Map<WebObject, Span[]>();
  const runtimeObjectAliases = new Map<NodeFile, Array<{ name: string; obj: WebObject; scope: Span }>>();
  const processedChains = new Set<CallChain>();
  const nameOf = (o: WebObject) => reboundNames.get(o) ?? o.name;

  /** Resolves a local `WebObject` (or fluent object alias) by name in `file` visible at `offset` (innermost scope wins, respecting lexical parameter and local-binding shadowing). */
  const resolveLocalObject = (file: NodeFile, name: string, offset: number): WebObject | undefined => {
    let best: { obj: WebObject; spanLen: number } | undefined;
    for (const o of allObjectsOf(file)) {
      if (nameOf(o) !== name) continue;
      if (offset < o.scope[0] || offset > o.scope[1]) continue;
      const len = o.scope[1] - o.scope[0];
      if (!best || len < best.spanLen) best = { obj: o, spanLen: len };
    }
    for (const a of runtimeObjectAliases.get(file) ?? []) {
      if (a.name !== name) continue;
      if (offset < a.scope[0] || offset > a.scope[1]) continue;
      const len = a.scope[1] - a.scope[0];
      if (!best || len < best.spanLen) best = { obj: a.obj, spanLen: len };
    }
    // Never fall back to an outer variable when an enclosing function parameter, inline `register`
    // callback parameter, or unprocessed local chain assignment shadows `name` in a narrower scope.
    let shadowingFn: FuncDecl | undefined;
    let shadowingLen = best ? best.spanLen : Infinity;
    for (const fn of file.functions) {
      if (fn.param0?.name !== name) continue;
      if (offset < fn.body[0] || offset > fn.body[1]) continue;
      const fnLen = fn.body[1] - fn.body[0];
      if (fnLen < shadowingLen) {
        shadowingFn = fn;
        shadowingLen = fnLen;
      }
    }
    let deferredShadow = false;
    for (const reg of inlineRegisterScopes.get(file) ?? []) {
      if (reg.name !== name) continue;
      if (offset < reg.body[0] || offset > reg.body[1]) continue;
      const regLen = reg.body[1] - reg.body[0];
      if (regLen < shadowingLen) {
        deferredShadow = true;
        shadowingFn = undefined;
        shadowingLen = regLen;
      }
    }
    for (const c of file.chains) {
      if (c.assignedTo !== name || !c.assignedScope || processedChains.has(c)) continue;
      if (offset <= c.rootOffset || offset < c.assignedScope[0] || offset > c.assignedScope[1]) continue;
      const cLen = c.assignedScope[1] - c.assignedScope[0];
      if (cLen < shadowingLen) {
        deferredShadow = true;
        shadowingFn = undefined;
        shadowingLen = cLen;
      }
    }
    if (deferredShadow) return undefined;
    if (shadowingFn) return funcParamObjects.get(shadowingFn);
    return best?.obj;
  };

  /** Resolves a `FuncDecl` by name (local, aliased or imported, including `export * as ns`) from `file`. */
  const resolveFunc = (file: NodeFile, expr: string, hops = 0): { file: NodeFile; fn: FuncDecl } | undefined => {
    if (hops > MAX_HOPS) return undefined;
    const [head, member] = expr.split(".");
    if (!head) return undefined;
    if (!member) {
      const local = file.functions.find((fn) => fn.name === head);
      if (local) return { file, fn: local };
      const alias = file.aliases.find((a) => a.name === head);
      if (alias && alias.target !== head) return resolveFunc(file, alias.target, hops + 1);
      const bound = file.imports.get(head);
      if (!bound || bound.typeOnly) return undefined;
      const target = resolveModule(file, bound.specifier);
      if (!target) return undefined;
      const exp = resolveExportTarget(target, bound.imported, hops + 1);
      if (!exp || exp.local === "*") return undefined;
      return resolveFunc(exp.file, exp.local, hops + 1);
    }
    const bound = file.imports.get(head);
    if (!bound || bound.typeOnly) return undefined;
    const target = resolveModule(file, bound.specifier);
    if (!target) return undefined;
    if (bound.imported === "*" || bound.cjs) {
      const exp = resolveExportTarget(target, member, hops + 1);
      if (!exp || exp.local === "*") return undefined;
      return resolveFunc(exp.file, exp.local, hops + 1);
    }
    const nsExp = resolveExportTarget(target, bound.imported, hops + 1);
    if (nsExp?.local === "*") {
      const exp = resolveExportTarget(nsExp.file, member, hops + 1);
      if (!exp || exp.local === "*") return undefined;
      return resolveFunc(exp.file, exp.local, hops + 1);
    }
    return undefined;
  };

  /** Resolves a `WebObject` referenced by `expr` at `offset` in `file` (local, alias, imported, factory call, inline `require`, or `.routes()`). */
  const resolveObject = (file: NodeFile, rawExpr: string, offset: number, hops = 0): WebObject | undefined => {
    if (hops > MAX_HOPS) return undefined;
    const expr = rawExpr.trim();
    if (!expr) return undefined;

    // Inline `require("./routes/users")` or `require("./routes/users").usersRouter`.
    const reqAt = file.code.indexOf(expr, Math.max(0, offset - 2));
    const req = reqAt >= 0 ? readRequire(file.code, file.strings, reqAt) : null;
    if (req) {
      const target = resolveModule(file, req.specifier);
      if (!target) return undefined;
      const exp = resolveExportTarget(target, req.member ?? "default", hops + 1);
      return exp && exp.local !== "*" ? resolveExportedObject(exp.file, exp.local, hops + 1) : undefined;
    }

    // Koa `child.routes()` / `child.middleware()`.
    const koaCall = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\.\s*(?:routes|middleware)\s*\(\s*\)$/.exec(expr);
    if (koaCall) return resolveObject(file, koaCall[1]!, offset, hops + 1);

    // Factory function call `createUsersRouter(...)`.
    const factory = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\([\s\S]*\)$/.exec(expr);
    if (factory) {
      const found = resolveFunc(file, factory[1]!, hops + 1);
      if (found?.fn.returned) {
        return resolveLocalObject(found.file, found.fn.returned, found.fn.body[1] - 1);
      }
      return undefined;
    }

    const [head, member, ...more] = expr.split(".");
    if (!head || more.length) return undefined;
    if (!member) {
      const own = resolveLocalObject(file, head, offset);
      if (own) return own;
      const alias = file.aliases.find((a) => a.name === head && offset >= a.scope[0] && offset <= a.scope[1]);
      if (alias) return resolveObject(file, alias.target, alias.offset, hops + 1);
      const bound = file.imports.get(head);
      if (!bound || bound.typeOnly) return undefined;
      const target = resolveModule(file, bound.specifier);
      if (!target) return undefined;
      const exp = resolveExportTarget(target, bound.imported, hops + 1);
      return exp && exp.local !== "*" ? resolveExportedObject(exp.file, exp.local, hops + 1) : undefined;
    }
    const bound = file.imports.get(head);
    if (!bound || bound.typeOnly) return undefined;
    const target = resolveModule(file, bound.specifier);
    if (!target) return undefined;
    if (bound.imported === "*" || bound.cjs) {
      const exp = resolveExportTarget(target, member, hops + 1);
      return exp && exp.local !== "*" ? resolveExportedObject(exp.file, exp.local, hops + 1) : undefined;
    }
    const nsExp = resolveExportTarget(target, bound.imported, hops + 1);
    if (nsExp?.local === "*") {
      const exp = resolveExportTarget(nsExp.file, member, hops + 1);
      return exp && exp.local !== "*" ? resolveExportedObject(exp.file, exp.local, hops + 1) : undefined;
    }
    return undefined;
  };

  const resolveExportedObject = (file: NodeFile, local: string, hops: number): WebObject | undefined => {
    if (hops > MAX_HOPS) return undefined;
    const own = resolveLocalObject(file, local, file.code.length);
    if (own) return own;
    const alias = file.aliases.find((a) => a.name === local && a.scope[0] === 0);
    if (alias) return resolveObject(file, alias.target, alias.offset, hops + 1);
    return undefined;
  };

  // Parent links for mounted routers, sub-apps, Fastify plugins, and Hono `.basePath`/`.route`.
  const parentsOf = new Map<WebObject, Array<{ parent: WebObject; prefixes: Array<string | null> }>>();
  const linkParent = (child: WebObject, parent: WebObject, prefixes: Array<string | null>): boolean => {
    if (child === parent) return false;
    const list = parentsOf.get(child) ?? [];
    if (list.some((e) => e.parent === parent && e.prefixes.join("\0") === prefixes.join("\0"))) return false;
    list.push({ parent, prefixes });
    parentsOf.set(child, list);
    return true;
  };

  // NestJS global prefixes from `app.setGlobalPrefix(...)`.
  interface GlobalPrefix {
    appRoot: string;
    prefix: string | null;
    exclude: Array<{ path: string; method: string | null }>;
  }
  const nestGlobalPrefixes: GlobalPrefix[] = [];

  // Raw routes collected during chain pass (resolved against full parent graph afterwards).
  interface PendingRoute {
    file: NodeFile;
    target: WebObject;
    framework: NodeFramework;
    methods: string[];
    paths: string[];
    handler: string;
    offset: number;
  }
  const pendingRoutes: PendingRoute[] = [];

  /** Evaluates a prefix span into `string[]` or `[null]` when dynamic. */
  const evalPrefix = (file: NodeFile, span: Span | null): Array<string | null> => {
    if (!span) return [""];
    const v = valueOf(file, span);
    return v && v.length ? v : [null];
  };

  /** True when `arg` in `app.use(arg, router)` or Koa named route is clearly a dynamic/regex path expression rather than middleware. */
  const looksLikeDynamicPath = (file: NodeFile, span: Span, hops = 0): boolean => {
    if (hops > MAX_HOPS) return false;
    let [a, b] = trimSpan(file.code, span);
    while (a < b && file.code[a] === "(" && closing(file.code, a) === b - 1)
      [a, b] = trimSpan(file.code, [a + 1, b - 1]);
    if (a >= b) return false;
    const ch = file.code[a];
    if (ch === "`" || ch === "/" || ch === "[") return true;
    const text = file.code.slice(a, b);
    if (text.includes("+") && /['"`]/.test(text)) return true;
    if (text.includes("?") && text.includes(":") && /['"`/]/.test(text)) return true;
    if (/\bprocess\.env\b/.test(text)) return true;
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?$/.test(text)) {
      const [head, prop] = text.split(".");
      if (!head) return false;
      if (!prop) {
        const scopedInit = findScopedConstant(file, head, a);
        if (scopedInit) return looksLikeDynamicPath(file, scopedInit, hops + 1);
        const init = file.constants.get(head);
        if (init) return looksLikeDynamicPath(file, init, hops + 1);
        const bound = file.imports.get(head);
        if (bound && !bound.typeOnly) {
          const target = resolveModule(file, bound.specifier);
          const exp = target ? resolveExportTarget(target, bound.imported, hops + 1) : null;
          if (exp && exp.local !== "*") {
            const expInit = exp.file.constants.get(exp.local);
            if (expInit) return looksLikeDynamicPath(exp.file, expInit, hops + 1);
          }
        }
      } else {
        const scopedObj = findScopedObjectProp(file, head, prop, a);
        if (scopedObj) return looksLikeDynamicPath(file, scopedObj, hops + 1);
        const objInit = file.objectConstants.get(head)?.get(prop);
        if (objInit) return looksLikeDynamicPath(file, objInit, hops + 1);
        const bound = file.imports.get(head);
        if (bound && !bound.typeOnly) {
          const target = resolveModule(file, bound.specifier);
          if (target) {
            if (bound.imported === "*" || bound.cjs) {
              const viaNs = resolveExportTarget(target, prop, hops + 1);
              if (viaNs && viaNs.local !== "*") {
                const nsInit = viaNs.file.constants.get(viaNs.local);
                if (nsInit) return looksLikeDynamicPath(viaNs.file, nsInit, hops + 1);
              }
            }
            const resolved = resolveExportTarget(target, bound.imported, hops + 1);
            if (resolved) {
              if (resolved.local === "*") {
                const inner = resolveExportTarget(resolved.file, prop, hops + 1);
                if (inner && inner.local !== "*") {
                  const innerInit = inner.file.constants.get(inner.local);
                  if (innerInit) return looksLikeDynamicPath(inner.file, innerInit, hops + 1);
                }
              } else {
                const memberInit = resolved.file.objectConstants.get(resolved.local)?.get(prop);
                if (memberInit) return looksLikeDynamicPath(resolved.file, memberInit, hops + 1);
              }
            }
          }
        }
      }
    }
    return false;
  };

  /** Extracts a short handler name from a handler argument span (identifier, member, or named function). */
  const handlerName = (file: NodeFile, span: Span | undefined): string => {
    if (!span) return "";
    const text = file.code.slice(span[0], span[1]).trim();
    const id = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)$/.exec(text);
    if (id) return id[1]!;
    const fn = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(text);
    if (fn) return fn[1]!;
    return "";
  };

  const NEST_REQUEST_METHODS: Record<string, string> = {
    GET: "GET",
    POST: "POST",
    PUT: "PUT",
    DELETE: "DELETE",
    PATCH: "PATCH",
    ALL: "*",
    OPTIONS: "OPTIONS",
    HEAD: "HEAD",
    "0": "GET",
    "1": "POST",
    "2": "PUT",
    "3": "DELETE",
    "4": "PATCH",
    "5": "*",
    "6": "OPTIONS",
    "7": "HEAD",
  };

  const parseExcludeMethod = (file: NodeFile, span: Span | undefined): string | null => {
    if (!span) return null;
    const strVal = valueOf(file, span);
    if (strVal?.length === 1) return NEST_REQUEST_METHODS[strVal[0]!.toUpperCase()] ?? strVal[0]!.toUpperCase();
    const raw = file.code.slice(span[0], span[1]).trim();
    const member = /\.([A-Z]+)$/.exec(raw)?.[1];
    if (member && member in NEST_REQUEST_METHODS) return NEST_REQUEST_METHODS[member]!;
    if (raw in NEST_REQUEST_METHODS) return NEST_REQUEST_METHODS[raw]!;
    return null;
  };

  // Mount steps collected once per chain and retried across rounds until all cross-file targets exist.
  interface PendingMount {
    file: NodeFile;
    parent: WebObject;
    kind: "express-use" | "fastify-register" | "koa-use" | "hono-route";
    args: Span[];
  }
  const pendingMounts: PendingMount[] = [];

  // Fixed-point pass so cross-file mounts, `.basePath()` targets, fluent aliases and plain-JS Fastify
  // plugins resolve regardless of file ordering.
  const processedHelpers = new Set<HelperCall>();

  /** Resolves an options argument span to its `{ ... }` span (direct literal, scoped constant, or module constant). */
  const resolveOptsSpan = (file: NodeFile, span: Span): Span | null => {
    const trimmed = trimSpan(file.code, span);
    if (file.code[trimmed[0]] === "{") return trimmed;
    const name = file.code.slice(trimmed[0], trimmed[1]);
    if (/^[A-Za-z_$][\w$]*$/.test(name)) {
      const scoped = findScopedConstant(file, name, trimmed[0]);
      if (scoped && file.code[scoped[0]] === "{") return scoped;
      const init = file.constants.get(name);
      if (init && file.code[init[0]] === "{") return init;
    }
    return null;
  };

  for (let round = 0; round < 6; round++) {
    let progressed = false;

    // 1. Helper calls `registerUsers(app)`
    for (const file of files) {
      for (const hc of file.helperCalls) {
        if (processedHelpers.has(hc)) continue;
        const parent = resolveObject(file, hc.arg0, hc.offset);
        if (!parent) continue;
        const target = resolveFunc(file, hc.callee);
        if (!target?.fn.param0) continue;
        processedHelpers.add(hc);
        let paramObj = funcParamObjects.get(target.fn);
        if (
          !paramObj &&
          (parent.kind === "ExpressApp" ||
            parent.kind === "ExpressRouter" ||
            parent.kind === "Fastify" ||
            parent.kind === "KoaRouter" ||
            parent.kind === "Hono")
        ) {
          paramObj = createRuntimeObject(
            target.file,
            target.fn.param0.name,
            parent.kind,
            target.fn.body,
            target.fn.body[0],
          );
          funcParamObjects.set(target.fn, paramObj);
          progressed = true;
        }
        if (paramObj && linkParent(paramObj, parent, [""])) progressed = true;
      }
    }

    // 2. Call chains (each chain's routes and child objects are emitted once; mounts are queued in `pendingMounts`).
    for (const file of files) {
      for (const chain of file.chains) {
        if (processedChains.has(chain)) continue;
        const origRoot: WebObject | undefined =
          chain.rootObject ?? resolveObject(file, chain.rootExpr, chain.rootOffset);
        if (!origRoot) continue;
        let current = origRoot;
        processedChains.add(chain);
        progressed = true;

        for (let stepIdx = 0; stepIdx < chain.steps.length; stepIdx++) {
          const step = chain.steps[stepIdx]!;
          const { method, args, offset } = step;
          // For the first step on the same line as the receiver, anchor at the receiver start; otherwise at the method name.
          const sameLine =
            stepIdx === 0 && !file.code.slice(chain.rootOffset, offset).includes("\n") && !chain.rootObject;
          const routeOffset = sameLine ? chain.rootOffset : offset;

          // --- NestJS `app.setGlobalPrefix(prefix, opts?)` ---
          if (current.kind === "NestApp" && method === "setGlobalPrefix") {
            if (!args.length) continue;
            const vals = valueOf(file, args[0]!);
            const prefix = vals?.length === 1 ? vals[0]! : null;
            const exclude: Array<{ path: string; method: string | null }> = [];
            if (args[1] && file.code[args[1][0]] === "{") {
              const exSpan = objectProps(file.code, file.strings, args[1][0]).get("exclude");
              if (exSpan && file.code[exSpan[0]] === "[") {
                for (const item of listArgs(file.code, exSpan[0])) {
                  const s = valueOf(file, item);
                  if (s) for (const p of s) exclude.push({ path: normalizePath(p), method: null });
                  else if (file.code[item[0]] === "{") {
                    const itemProps = objectProps(file.code, file.strings, item[0]);
                    const pSpan = itemProps.get("path");
                    const ps = pSpan ? valueOf(file, pSpan) : null;
                    const exMethod = parseExcludeMethod(file, itemProps.get("method"));
                    if (ps) for (const p of ps) exclude.push({ path: normalizePath(p), method: exMethod });
                  }
                }
              }
            }
            nestGlobalPrefixes.push({ appRoot: nestAppRoot(file.source.path), prefix, exclude });
            continue;
          }

          // --- Express ---
          if (current.kind === "ExpressApp" || current.kind === "ExpressRouter") {
            if (method === "route" && args.length === 1) {
              const builder = createRuntimeObject(
                file,
                "",
                "ExpressRoute",
                current.scope,
                offset,
                { parent: current, prefix: null },
                args[0]!,
              );
              current = builder;
              continue;
            }
            if (method === "use" && args.length >= 1) {
              pendingMounts.push({ file, parent: current, kind: "express-use", args });
              continue;
            }
            if (HTTP_VERBS.has(method) && args.length >= 2) {
              const paths = valueOf(file, args[0]!);
              if (paths?.length) {
                pendingRoutes.push({
                  file,
                  target: current,
                  framework: "Express",
                  methods: [method === "all" ? "*" : method.toUpperCase()],
                  paths,
                  handler: handlerName(file, args[args.length - 1]),
                  offset: routeOffset,
                });
              }
              continue;
            }
            continue;
          }

          if (current.kind === "ExpressRoute") {
            if (HTTP_VERBS.has(method) && args.length >= 1 && current.routePath && current.directParent) {
              const paths = valueOf(file, current.routePath);
              if (paths?.length) {
                pendingRoutes.push({
                  file,
                  target: current.directParent.parent,
                  framework: "Express",
                  methods: [method === "all" ? "*" : method.toUpperCase()],
                  paths,
                  handler: handlerName(file, args[args.length - 1]),
                  offset: routeOffset,
                });
              }
            }
            continue;
          }

          // --- Fastify ---
          if (current.kind === "Fastify") {
            if (method === "register" && args.length >= 1) {
              // Create inline callback plugin scopes eagerly (using pure `createParamObject = false`)
              // so nested routes with shadowed parameter names (`fastify` -> `fastify`) never bind to the outer instance.
              const inline = parseFunctionExpr(file, args[0]![0], "", null, false);
              if (inline?.fn.param0) {
                let prefixes: Array<string | null> = [""];
                if (args[1]) {
                  const optsSpan = resolveOptsSpan(file, args[1]);
                  if (optsSpan && file.code[optsSpan[0]] === "{") {
                    const pSpan = objectProps(file.code, file.strings, optsSpan[0]).get("prefix");
                    if (pSpan) prefixes = evalPrefix(file, pSpan);
                  }
                }
                const child = createRuntimeObject(
                  file,
                  inline.fn.param0.name,
                  "Fastify",
                  inline.fn.body,
                  inline.fn.body[0],
                );
                linkParent(child, current, prefixes);
                progressed = true;
              } else {
                pendingMounts.push({ file, parent: current, kind: "fastify-register", args });
              }
              continue;
            }
            if (method === "route" && args.length >= 1 && file.code[args[0]![0]] === "{") {
              const props = objectProps(file.code, file.strings, args[0]![0]);
              const urlSpan = props.get("url");
              const methodSpan = props.get("method");
              const paths = urlSpan ? valueOf(file, urlSpan) : null;
              const rawMethods = methodSpan ? valueOf(file, methodSpan) : null;
              if (paths?.length && rawMethods?.length) {
                pendingRoutes.push({
                  file,
                  target: current,
                  framework: "Fastify",
                  methods: rawMethods.map((m) => (m.toUpperCase() === "ALL" ? "*" : m.toUpperCase())),
                  paths,
                  handler: handlerName(file, props.get("handler")),
                  offset: routeOffset,
                });
              }
              continue;
            }
            if (HTTP_VERBS.has(method) && args.length >= 2) {
              const paths = valueOf(file, args[0]!);
              if (paths?.length) {
                let handler = handlerName(file, args[args.length - 1]);
                if (!handler && args.length === 2 && file.code[args[1]![0]] === "{") {
                  handler = handlerName(file, objectProps(file.code, file.strings, args[1]![0]).get("handler"));
                }
                pendingRoutes.push({
                  file,
                  target: current,
                  framework: "Fastify",
                  methods: [method === "all" ? "*" : method.toUpperCase()],
                  paths,
                  handler,
                  offset: routeOffset,
                });
              }
              continue;
            }
            continue;
          }

          // --- Koa (`@koa/router` / `koa-router` / `koa`) ---
          if (current.kind === "KoaRouter" || current.kind === "KoaApp") {
            if (method === "prefix" && current.kind === "KoaRouter" && args.length >= 1) {
              const list = extraOwnPrefixes.get(current) ?? [];
              list.push(args[0]!);
              extraOwnPrefixes.set(current, list);
              continue;
            }
            if (method === "use" && args.length >= 1) {
              pendingMounts.push({ file, parent: current, kind: "koa-use", args });
              continue;
            }
            if (current.kind === "KoaRouter" && method === "register" && args.length >= 3) {
              const paths = valueOf(file, args[0]!);
              const methods = valueOf(file, args[1]!);
              if (paths?.length && methods?.length) {
                pendingRoutes.push({
                  file,
                  target: current,
                  framework: "Koa",
                  methods: methods.map((m) => (m.toUpperCase() === "ALL" ? "*" : m.toUpperCase())),
                  paths,
                  handler: handlerName(file, args[args.length - 1]),
                  offset: routeOffset,
                });
              }
              continue;
            }
            if (current.kind === "KoaRouter" && KOA_VERBS.has(method) && args.length >= 2) {
              // Koa supports optional route name as arg 0: `router.get("user-show", "/users/:id", showUser)`.
              let pathArg = args[0]!;
              if (args.length >= 3) {
                const v0 = valueOf(file, args[0]!);
                if (v0?.length === 1 && !v0[0]!.startsWith("/")) {
                  const v1 = valueOf(file, args[1]!);
                  if (v1?.length || looksLikeDynamicPath(file, args[1]!)) pathArg = args[1]!;
                }
              }
              const paths = valueOf(file, pathArg);
              if (paths?.length) {
                const verb = method === "all" ? "*" : method === "del" ? "DELETE" : method.toUpperCase();
                pendingRoutes.push({
                  file,
                  target: current,
                  framework: "Koa",
                  methods: [verb],
                  paths,
                  handler: handlerName(file, args[args.length - 1]),
                  offset: routeOffset,
                });
              }
              continue;
            }
            continue;
          }

          // --- Hono ---
          if (current.kind === "Hono") {
            if (method === "basePath" && args.length >= 1) {
              const child = createRuntimeObject(file, "", "Hono", current.scope, offset, {
                parent: current,
                prefix: null,
              });
              child.ownPrefixes.push(args[0]!);
              current = child;
              continue;
            }
            if (method === "route" && args.length >= 2) {
              pendingMounts.push({ file, parent: current, kind: "hono-route", args });
              continue;
            }
            if (method === "on" && args.length >= 3) {
              const rawMethods = valueOf(file, args[0]!);
              const paths = valueOf(file, args[1]!);
              if (rawMethods?.length && paths?.length) {
                pendingRoutes.push({
                  file,
                  target: current,
                  framework: "Hono",
                  methods: rawMethods.map((m) => (m.toUpperCase() === "ALL" ? "*" : m.toUpperCase())),
                  paths,
                  handler: handlerName(file, args[args.length - 1]),
                  offset: routeOffset,
                });
              }
              continue;
            }
            if (HTTP_VERBS.has(method) && args.length >= 2) {
              const paths = valueOf(file, args[0]!);
              if (paths?.length) {
                pendingRoutes.push({
                  file,
                  target: current,
                  framework: "Hono",
                  methods: [method === "all" ? "*" : method.toUpperCase()],
                  paths,
                  handler: handlerName(file, args[args.length - 1]),
                  offset: routeOffset,
                });
              }
              continue;
            }
          }
        }

        // Bind assigned variable to the chain's final object without mutating cached `NodeFile` state.
        if (chain.assignedTo && chain.assignedScope) {
          if (current !== origRoot) {
            if (chain.rootObject && nameOf(chain.rootObject) === chain.assignedTo) {
              reboundNames.set(chain.rootObject, "");
            }
            current.name = chain.assignedTo;
            current.scope = chain.assignedScope;
            progressed = true;
          } else if (chainReturnsReceiver(origRoot.kind, chain.steps)) {
            // Bind directly to `origRoot` so fluent aliases work for local, anonymous and imported receivers alike.
            const list = runtimeObjectAliases.get(file) ?? [];
            if (!list.some((a) => a.name === chain.assignedTo && a.obj === origRoot)) {
              list.push({ name: chain.assignedTo, obj: origRoot, scope: chain.assignedScope });
              runtimeObjectAliases.set(file, list);
              progressed = true;
            }
          }
        }
      }
    }

    // 3. Link mounts (`use`, `register`, `route`) — retried across rounds so cross-file order never drops a prefix.
    for (const mount of pendingMounts) {
      const { file, parent, kind, args } = mount;
      if (kind === "express-use") {
        let prefixes: Array<string | null> = [""];
        let startArg = 0;
        const firstVal = valueOf(file, args[0]!);
        if (firstVal) {
          prefixes = firstVal;
          startArg = 1;
        } else if (args.length >= 2 && looksLikeDynamicPath(file, args[0]!)) {
          prefixes = [null];
          startArg = 1;
        }
        for (let k = startArg; k < args.length; k++) {
          const argText = file.code.slice(args[k]![0], args[k]![1]).trim();
          const child = resolveObject(file, argText, args[k]![0]);
          if (child && (child.kind === "ExpressRouter" || child.kind === "ExpressApp")) {
            if (linkParent(child, parent, prefixes)) progressed = true;
          }
        }
      } else if (kind === "koa-use") {
        let prefixes: Array<string | null> = [""];
        let startArg = 0;
        if (parent.kind === "KoaRouter") {
          const firstVal = valueOf(file, args[0]!);
          if (firstVal) {
            prefixes = firstVal;
            startArg = 1;
          } else if (args.length >= 2 && looksLikeDynamicPath(file, args[0]!)) {
            prefixes = [null];
            startArg = 1;
          }
        }
        for (let k = startArg; k < args.length; k++) {
          const argText = file.code.slice(args[k]![0], args[k]![1]).trim();
          const child = resolveObject(file, argText, args[k]![0]);
          if (child && child.kind === "KoaRouter") {
            if (linkParent(child, parent, prefixes)) progressed = true;
          }
        }
      } else if (kind === "hono-route") {
        const prefixes = evalPrefix(file, args[0]!);
        const argText = file.code.slice(args[1]![0], args[1]![1]).trim();
        const child = resolveObject(file, argText, args[1]![0]);
        if (child && child.kind === "Hono") {
          if (linkParent(child, parent, prefixes)) progressed = true;
        }
      } else if (kind === "fastify-register") {
        let prefixes: Array<string | null> = [""];
        if (args[1]) {
          const optsSpan = resolveOptsSpan(file, args[1]);
          if (optsSpan && file.code[optsSpan[0]] === "{") {
            const pSpan = objectProps(file.code, file.strings, optsSpan[0]).get("prefix");
            if (pSpan) prefixes = evalPrefix(file, pSpan);
          }
        }
        const fpRef = matchFastifyPluginRef(file, args[0]![0]);
        const argText = fpRef ? fpRef.target : file.code.slice(args[0]![0], args[0]![1]).trim();
        let foundFn = resolveFunc(file, argText);
        if (!foundFn && !fpRef) {
          const req = readRequire(file.code, file.strings, args[0]![0]);
          if (req) {
            const target = resolveModule(file, req.specifier);
            const exp = target ? resolveExportTarget(target, req.member ?? "default", 0) : null;
            if (exp && exp.local !== "*") foundFn = resolveFunc(exp.file, exp.local);
          }
        }
        if (foundFn?.fn.param0) {
          let child = funcParamObjects.get(foundFn.fn);
          if (!child) {
            child = createRuntimeObject(
              foundFn.file,
              foundFn.fn.param0.name,
              "Fastify",
              foundFn.fn.body,
              foundFn.fn.body[0],
            );
            funcParamObjects.set(foundFn.fn, child);
            progressed = true;
          }
          if (linkParent(child, parent, prefixes)) progressed = true;
        }
      }
    }

    if (!progressed) break;
  }

  /** Evaluates an object's own prefixes (and any Hono `.basePath()` ancestor prefixes in each ancestor's own file). */
  const ownPrefixesOf = (o: WebObject, visited = new Set<WebObject>()): Array<string | null> => {
    if (visited.has(o)) return [""];
    const nextVisited = new Set(visited).add(o);
    let acc: Array<string | null> =
      o.kind === "Hono" && o.directParent ? ownPrefixesOf(o.directParent.parent, nextVisited) : [""];
    const spans = [...o.ownPrefixes, ...(extraOwnPrefixes.get(o) ?? [])];
    for (const span of spans) {
      const next = evalPrefix(o.file, span);
      acc = acc.flatMap((a) => next.map((b) => (a === null || b === null ? null : joinPath(a, b))));
    }
    return acc;
  };

  /** Full prefix chain(s) for `o`, walking up registered mount parents (or Hono `.basePath()` origin's mount parents). */
  const fullPrefixes = (o: WebObject, seen: Set<WebObject>): Array<string | null> => {
    const own = ownPrefixesOf(o);
    // Find mount parents on `o`, or on its `.basePath()` origin chain when `o` itself wasn't directly mounted.
    let mountOwner: WebObject | undefined = o;
    let mounts: Array<{ parent: WebObject; prefixes: Array<string | null> }> | undefined;
    const walked = new Set<WebObject>();
    while (mountOwner && !walked.has(mountOwner)) {
      walked.add(mountOwner);
      const found = parentsOf.get(mountOwner)?.filter((p) => !seen.has(p.parent));
      if (found?.length) {
        mounts = found;
        break;
      }
      mountOwner = mountOwner.kind === "Hono" ? mountOwner.directParent?.parent : undefined;
    }
    if (!mounts?.length) return own;
    const nextSeen = new Set(seen);
    for (const w of walked) nextSeen.add(w);
    const out: Array<string | null> = [];
    for (const { parent, prefixes: mountPrefixes } of mounts) {
      for (const up of fullPrefixes(parent, nextSeen)) {
        for (const mp of mountPrefixes) {
          for (const op of own) {
            if (up === null || mp === null || op === null) out.push(null);
            else out.push(joinPath(joinPath(up, mp), op));
          }
        }
      }
    }
    return out;
  };

  // Emit Express / Fastify / Koa / Hono routes.
  const routes: NodeRoute[] = [];
  const lineCache = new Map<NodeFile, number[]>();
  const linesOf = (f: NodeFile) => {
    let starts = lineCache.get(f);
    if (!starts) {
      starts = lineStarts(f.source.text);
      lineCache.set(f, starts);
    }
    return starts;
  };

  for (const r of pendingRoutes) {
    const at = position(linesOf(r.file), r.offset);
    for (const prefix of new Set(fullPrefixes(r.target, new Set()))) {
      if (prefix === null) continue;
      for (const path of r.paths) {
        const url = normalizePath(joinPath(prefix, path), r.framework);
        for (const method of r.methods) {
          routes.push({
            framework: r.framework,
            method,
            url,
            controller: r.file.module,
            handler: r.handler,
            path: r.file.source.path,
            rel: r.file.source.rel,
            ...at,
          });
        }
      }
    }
  }

  // Emit NestJS controller routes (with inheritance and `setGlobalPrefix`).
  const resolveNestBase = (file: NodeFile, baseName: string): { file: NodeFile; cls: NestClass } | undefined => {
    const [head, member] = baseName.split(".");
    if (!head) return undefined;
    if (!member) {
      const own = file.nestClasses.find((c) => c.name === head);
      if (own) return { file, cls: own };
      const bound = file.imports.get(head);
      if (!bound || bound.typeOnly) return undefined;
      const target = resolveModule(file, bound.specifier);
      if (!target) return undefined;
      const exp = resolveExportTarget(target, bound.imported, 0);
      const cls = exp?.file.nestClasses.find((c) => c.name === exp.local);
      return exp && cls ? { file: exp.file, cls } : undefined;
    }
    return undefined;
  };

  const controllerPaths = (file: NodeFile, cls: NestClass): string[] | null => {
    const ctrl = cls.decorators.find((d) => d.name === "Controller");
    if (!ctrl) return null;
    if (!ctrl.args.length) return [""];
    const arg0 = ctrl.args[0]!;
    if (file.code[arg0[0]] === "{") {
      const pathSpan = objectProps(file.code, file.strings, arg0[0]).get("path");
      if (!pathSpan) return [""];
      return valueOf(file, pathSpan);
    }
    return valueOf(file, arg0);
  };

  const inheritedMethods = (
    file: NodeFile,
    cls: NestClass,
    seen: Set<NestClass>,
  ): Array<{ ownerFile: NodeFile; method: NestMethod }> => {
    if (seen.has(cls)) return [];
    const next = new Set(seen).add(cls);
    const out = cls.methods.map((method) => ({ ownerFile: file, method }));
    if (cls.base) {
      const base = resolveNestBase(file, cls.base);
      if (base) {
        const overridden = new Set(cls.methods.map((m) => m.name));
        for (const item of inheritedMethods(base.file, base.cls, next)) {
          if (!overridden.has(item.method.name)) out.push(item);
        }
      }
    }
    return out;
  };

  const globalPrefixFor = (path: string): GlobalPrefix | null => {
    let best: GlobalPrefix | null = null;
    for (const gp of nestGlobalPrefixes) {
      if (path === gp.appRoot || path.startsWith(`${gp.appRoot}/`)) {
        if (!best || gp.appRoot.length > best.appRoot.length) best = gp;
      }
    }
    return best;
  };

  for (const file of files) {
    for (const cls of file.nestClasses) {
      if (cls.abstract) continue;
      if (!cls.decorators.some((d) => d.name === "Controller")) continue;
      const classPaths = controllerPaths(file, cls);
      if (!classPaths?.length) continue;
      const gp = globalPrefixFor(file.source.path);
      if (gp && gp.prefix === null) continue;

      for (const { ownerFile, method } of inheritedMethods(file, cls, new Set())) {
        const ownerLines = linesOf(ownerFile);
        for (const dec of method.decorators) {
          const httpMethod = NEST_HTTP_DECORATORS[dec.name];
          if (!httpMethod) continue;
          const methodPaths = dec.args.length ? valueOf(ownerFile, dec.args[0]!) : [""];
          if (!methodPaths?.length) continue;
          const at = position(ownerLines, dec.offset);
          for (const cp of classPaths) {
            for (const mp of methodPaths) {
              const localUrl = normalizePath(joinPath(cp, mp));
              const excluded = gp?.exclude.some(
                (ex) => ex.path === localUrl && (ex.method === null || ex.method === "*" || ex.method === httpMethod),
              );
              const prefixed = gp?.prefix && !excluded ? normalizePath(joinPath(gp.prefix, localUrl)) : localUrl;
              routes.push({
                framework: "NestJS",
                method: httpMethod,
                url: prefixed,
                controller: cls.name,
                handler: method.name,
                path: ownerFile.source.path,
                rel: ownerFile.source.rel,
                ...at,
              });
            }
          }
        }
      }
    }
  }

  // Deduplicate identical routes and keep deterministic file/line/column order regardless of resolution round.
  const fileOrder = new Map(files.map((f, idx) => [f.source.path, idx]));
  const seen = new Set<string>();
  return routes
    .filter((r) => {
      const key = `${r.framework}\0${r.method}\0${r.url}\0${r.path}\0${r.line}\0${r.col}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => {
      const fa = fileOrder.get(a.path) ?? 0;
      const fb = fileOrder.get(b.path) ?? 0;
      return fa - fb || a.line - b.line || a.col - b.col;
    });
}

/** True when a chain on a freshly constructed object yields a derived child object (e.g. `.basePath()` or Express `.route(path)`). */
function chainCreatesDerivedObject(kind: ObjectKind, steps: readonly ChainStep[]): boolean {
  if (kind === "Hono") return steps.some((s) => s.method === "basePath" && s.args.length >= 1);
  if (kind === "ExpressApp" || kind === "ExpressRouter") {
    return steps.some((s) => s.method === "route" && s.args.length === 1);
  }
  return false;
}

/** True when a chain's final step returns the fluent receiver (never a 1-arg Express `app.get("port")`). */
function chainReturnsReceiver(kind: ObjectKind, steps: readonly ChainStep[]): boolean {
  const last = steps[steps.length - 1];
  if (!last) return false;
  if (kind === "ExpressApp" || kind === "ExpressRouter") {
    return last.method === "use" || (HTTP_VERBS.has(last.method) && last.args.length >= 2);
  }
  if (kind === "KoaRouter") {
    return (
      last.method === "prefix" ||
      last.method === "use" ||
      last.method === "register" ||
      (KOA_VERBS.has(last.method) && last.args.length >= 2)
    );
  }
  if (kind === "Hono") {
    return last.method === "route" || last.method === "on" || (HTTP_VERBS.has(last.method) && last.args.length >= 2);
  }
  if (kind === "Fastify") {
    return (
      last.method === "register" || last.method === "route" || (HTTP_VERBS.has(last.method) && last.args.length >= 2)
    );
  }
  return false;
}

/** Splits `code.slice(a, b)` on top-level `+` operators. */
function splitTopLevelPlus(code: string, a: number, b: number): Span[] {
  const parts: Span[] = [];
  let depth = 0;
  let from = a;
  for (let i = a; i < b; i++) {
    const c = code[i]!;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "+" && depth === 0 && code[i - 1] !== "+" && code[i + 1] !== "+") {
      parts.push([from, i]);
      from = i + 1;
    }
  }
  parts.push([from, b]);
  return parts;
}

/** App root for a NestJS `main.ts` calling `setGlobalPrefix`: parent of `/src/` when under `src`, else its folder. */
function nestAppRoot(path: string): string {
  const norm = path.replaceAll("\\", "/");
  const srcAt = norm.lastIndexOf("/src/");
  if (srcAt >= 0) return norm.slice(0, srcAt);
  const slash = norm.lastIndexOf("/");
  return slash >= 0 ? norm.slice(0, slash) : "";
}

function lineStarts(text: string): number[] {
  const out = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) out.push(i + 1);
  return out;
}

function position(starts: number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo, col: offset - starts[lo]! };
}
