/**
 * ASP.NET Core routes read from a project's sources: controllers' attribute routes (`[Route]`,
 * `[HttpGet("…")]`, … with the `[controller]` / `[action]` / `[area]` tokens), conventionally
 * routed controllers through the app's `MapControllerRoute` patterns, Minimal APIs (`MapGet`,
 * …, under the prefixes of `MapGroup`) and Razor Pages' `@page`. A text scan, not a C# parser:
 * comments and the contents of string literals are blanked first so brackets and keywords inside
 * them don't count. A template may be a `const string` (or a `+` of literals and constants); a
 * route whose template is only known at runtime (an interpolated string, a computed value) is
 * left out rather than shown under a wrong URL.
 */

export interface AspnetSource {
  /** Absolute path. */
  path: string;
  /** Path relative to its project folder, `/`-separated. */
  rel: string;
  text: string;
}

export interface AspnetRoute {
  framework: "ASP.NET Core";
  /** `GET`, `POST`, …; `*` for any. */
  method: string;
  /** The full path, route parameters as `{name}`. */
  url: string;
  /** The controller, the class holding a Minimal API call (`Program` for top-level statements), or the page's model. */
  controller: string;
  /** The action, a Minimal API's method group; empty for a lambda or a page. */
  handler: string;
  path: string;
  rel: string;
  /** 0-based line and UTF-16 column of the action's name, the `Map…` call or the `@page` directive. */
  line: number;
  col: number;
}

/** The words the backend picks route sources by: a file with none of them declares no route. */
const WORDS = [
  // A conventionally routed controller names no route attribute.
  "Controller",
  "Route",
  "HttpGet",
  "HttpPost",
  "HttpPut",
  "HttpDelete",
  "HttpPatch",
  "HttpHead",
  "HttpOptions",
  "AcceptVerbs",
  "MapGet",
  "MapPost",
  "MapPut",
  "MapDelete",
  "MapPatch",
  "MapMethods",
  "MapGroup",
  "@page",
  // A project file: the conventional routes of a project apply to its own controllers.
  "<Project",
];
export const mentionsRoutes = (text: string) => WORDS.some((w) => text.includes(w));

type Span = [number, number];

interface Attribute {
  name: string;
  positional: Span[];
  named: Map<string, Span>;
}

interface Method {
  name: string;
  modifiers: Set<string>;
  generic: boolean;
  attributes: Attribute[];
  /** Offset of the name. */
  offset: number;
}

interface ClassDecl {
  name: string;
  modifiers: Set<string>;
  generic: boolean;
  base: string | null;
  attributes: Attribute[];
  methods: Method[];
  /** The body, `{` to `}`. */
  body: Span;
}

/** A parsed source; `parseAspnet` makes one, `aspnetRoutes` reads many. */
export interface AspnetFile {
  source: AspnetSource;
  code: string;
  /** Each string literal by its first character: its end, and its value (`null`: interpolated). */
  strings: Map<number, { end: number; value: string | null }>;
  classes: ClassDecl[];
  /** `const string` / `static readonly string` fields: `Class.Name` and the value expression. */
  constants: Array<{ cls: string; name: string; value: Span }>;
  /** `@page` of a Razor Page: the template (`""` without one) and the offset. */
  page: { template: string; offset: number; model: string } | null;
  /** A `.csproj`: its folder is a project's. */
  csproj: boolean;
}

// ------------------------------------------------------------------ the text

/**
 * `text` with comments, preprocessor lines and the contents of string and character literals
 * as spaces (newlines and offsets kept), and each string literal's value.
 */
export function maskCSharp(text: string): Pick<AspnetFile, "code" | "strings"> {
  const out = text.split("");
  const strings: AspnetFile["strings"] = new Map();
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  let i = 0;
  let lineStart = true;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\n") {
      lineStart = true;
      i++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    const wasLineStart = lineStart;
    lineStart = false;
    if (c === "#" && wasLineStart) {
      const end = eol(text, i);
      blank(i, end);
      i = end;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      const end = eol(text, i);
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
    if (c === "'") {
      let k = i + 1;
      while (k < text.length && text[k] !== "'" && text[k] !== "\n") k += text[k] === "\\" ? 2 : 1;
      blank(i + 1, k);
      i = k + 1;
      continue;
    }
    const literal = /^(\$*)(@?)(\$*)"/.exec(text.slice(i, i + 8));
    if (literal && (c === '"' || c === "$" || c === "@")) {
      const interpolated = (literal[1] || literal[3]) !== "";
      const verbatim = literal[2] === "@";
      const quote = i + literal[0].length - 1;
      const end = stringEnd(text, quote, verbatim, interpolated);
      const raw = text.startsWith('"""', quote);
      let value: string | null = null;
      if (!interpolated) {
        const body = raw ? /^"{3,}/.exec(text.slice(quote))![0].length : 1;
        const inner = text.slice(quote + body, end - body);
        value = raw
          ? inner.includes("\n")
            ? null
            : inner
          : verbatim
            ? inner.replace(/""/g, '"')
            : inner.replace(/\\(.)/g, "$1");
      }
      strings.set(i, { end, value });
      blank(quote + 1, end - 1);
      i = end;
      continue;
    }
    i++;
  }
  return { code: out.join(""), strings };
}

const eol = (text: string, from: number) => {
  const end = text.indexOf("\n", from);
  return end < 0 ? text.length : end;
};

/** The offset after the string literal whose (first) `"` is at `quote`. */
function stringEnd(text: string, quote: number, verbatim: boolean, interpolated: boolean): number {
  const fence = /^"{3,}/.exec(text.slice(quote))?.[0];
  if (fence) {
    const close = text.indexOf(fence, quote + fence.length);
    return close < 0 ? text.length : close + fence.length;
  }
  let depth = 0;
  for (let k = quote + 1; k < text.length; k++) {
    const ch = text[k];
    if (interpolated && ch === "{") {
      if (text[k + 1] === "{" && depth === 0) k++;
      else depth++;
    } else if (interpolated && ch === "}" && depth > 0) depth--;
    else if (depth > 0) continue;
    else if (!verbatim && ch === "\\") k++;
    else if (ch === '"') {
      if (verbatim && text[k + 1] === '"') k++;
      else return k + 1;
    } else if (!verbatim && ch === "\n") return k;
  }
  return text.length;
}

/** Index of the bracket closing the one at `open` in masked code, or the end of the code. */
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

/** The top-level arguments between the brackets at `open` and `close`: positional, and named (`name:` / `Name =`). */
function args(code: string, open: number, close = closing(code, open)): Pick<Attribute, "positional" | "named"> {
  const positional: Span[] = [];
  const named = new Map<string, Span>();
  let depth = 0;
  let from = open + 1;
  const take = (to: number) => {
    let a = from;
    while (a < to && /\s/.test(code[a]!)) a++;
    let b = to;
    while (b > a && /\s/.test(code[b - 1]!)) b--;
    if (a >= b) return;
    const name = /^(\w+)\s*(?::(?!:)|=(?![=>]))\s*/.exec(code.slice(a, b));
    if (name) named.set(name[1]!, [a + name[0].length, b]);
    else positional.push([a, b]);
  };
  for (let i = open + 1; i < close; i++) {
    const c = code[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) {
      take(i);
      from = i + 1;
    }
  }
  take(close);
  return { positional, named };
}

/** The attributes of the `[…]` sections at `from` (whitespace allowed between), and the offset after them. */
function attributesAt(code: string, from: number): { attributes: Attribute[]; end: number } {
  const attributes: Attribute[] = [];
  let i = from;
  for (;;) {
    while (i < code.length && /\s/.test(code[i]!)) i++;
    if (code[i] !== "[") return { attributes, end: i };
    const close = closing(code, i);
    const section = code.slice(i + 1, close);
    // `[return: …]`, `[assembly: …]`: not the declaration's own.
    if (!/^\s*\w+\s*:(?!:)/.test(section)) {
      const { positional } = args(code, i, close);
      for (const [a, b] of positional) {
        const m = /^([\w.]+)\s*(?:<[^>]*>)?\s*(\()?/.exec(code.slice(a, b));
        if (!m) continue;
        const name = m[1]!
          .split(".")
          .pop()!
          .replace(/Attribute$/, "");
        const parsed = m[2] ? args(code, a + m[0].length - 1) : { positional: [], named: new Map<string, Span>() };
        attributes.push({ name, ...parsed });
      }
    }
    i = close + 1;
  }
}

const MODIFIERS = new Set([
  "public",
  "internal",
  "private",
  "protected",
  "sealed",
  "abstract",
  "static",
  "partial",
  "unsafe",
  "new",
  "file",
  "virtual",
  "override",
  "async",
  "extern",
  "readonly",
]);

/** The attributes and modifiers in front of the declaration keyword at `at`. */
function declarationPrefix(code: string, at: number): { attributes: Attribute[]; modifiers: Set<string> } {
  const modifiers = new Set<string>();
  let i = at;
  for (;;) {
    const before = /(\w+)\s*$/.exec(code.slice(Math.max(0, i - 40), i));
    if (!before || !MODIFIERS.has(before[1]!)) break;
    modifiers.add(before[1]!);
    i -= before[0].length;
  }
  // The `[…]` sections right before, walked back to the first of them.
  let start = i;
  for (;;) {
    let k = start - 1;
    while (k >= 0 && /\s/.test(code[k]!)) k--;
    if (code[k] !== "]") break;
    let depth = 0;
    for (; k >= 0; k--) {
      if (code[k] === "]") depth++;
      else if (code[k] === "[" && --depth === 0) break;
    }
    if (k < 0) break;
    start = k;
  }
  return { attributes: attributesAt(code, start).attributes, modifiers };
}

/** The members of a class body: its methods (not those of nested types). */
function methodsOf(code: string, body: Span): Method[] {
  const methods: Method[] = [];
  let depth = 0;
  let from = body[0] + 1;
  const member = (to: number) => {
    const { attributes, end } = attributesAt(code, from);
    const text = code.slice(end, to);
    let h = 0;
    for (;;) {
      const stop = text.slice(h).search(/[({=;]/);
      if (stop < 0) return;
      h += stop;
      // A tuple return type: `(int, string) Pair(`.
      const before = text.slice(0, h).trim();
      if (text[h] === "(" && before.split(/\s+/).every((w) => !w || MODIFIERS.has(w)) && h + 1 < text.length) {
        h = closing(text, h) + 1;
        continue;
      }
      break;
    }
    const head = text.slice(0, h);
    if (text[h] !== "(" || /\b(?:class|struct|interface|record|enum|delegate|event|operator)\b/.test(head)) return;
    const m = /([\w.]+)\s*(<[^<>]*(?:<[^<>]*>[^<>]*)*>)?\s*$/.exec(head);
    if (!m) return;
    const words = head.slice(0, m.index).trim().split(/\s+/).filter(Boolean);
    const modifiers = new Set(words.filter((w) => MODIFIERS.has(w)));
    // A constructor has no return type.
    if (words.length === modifiers.size) return;
    methods.push({ name: m[1]!, modifiers, generic: !!m[2], attributes, offset: end + m.index });
  };
  for (let i = body[0] + 1; i < body[1]; i++) {
    const c = code[i];
    if (c === "{" || c === "(" || c === "[") depth++;
    else if (c === "}" || c === ")" || c === "]") {
      depth--;
      if (c === "}" && depth === 0) {
        member(i);
        from = i + 1;
      }
    } else if (c === ";" && depth === 0) {
      member(i);
      from = i + 1;
    }
  }
  return methods;
}

function parseClasses(code: string): ClassDecl[] {
  const classes: ClassDecl[] = [];
  for (const m of code.matchAll(/\bclass\s+(\w+)\s*(<[^{]*?>)?/g)) {
    // `where T : class`: a constraint, not a declaration.
    if (/[:,]\s*$/.test(code.slice(Math.max(0, m.index - 20), m.index))) continue;
    const open = code.indexOf("{", m.index);
    if (open < 0) continue;
    let header = code.slice(m.index + m[0].length, open);
    if (header.includes(";")) continue;
    // A primary constructor's parameters.
    if (header.trimStart().startsWith("(")) {
      const at = code.indexOf("(", m.index + m[0].length);
      header = code.slice(closing(code, at) + 1, open);
    }
    const base =
      /^\s*:\s*([\w.]+)/
        .exec(header.split(/\bwhere\b/)[0]!)?.[1]
        ?.split(".")
        .pop() ?? null;
    const { attributes, modifiers } = declarationPrefix(code, m.index);
    const body: Span = [open, closing(code, open)];
    classes.push({ name: m[1]!, modifiers, generic: !!m[2], base, attributes, methods: methodsOf(code, body), body });
  }
  return classes;
}

/** Parses one source for `aspnetRoutes`. */
export function parseAspnet(source: AspnetSource): AspnetFile {
  const empty = { source, code: "", strings: new Map(), classes: [], constants: [], page: null, csproj: false };
  if (/\.csproj$/i.test(source.rel)) return { ...empty, csproj: true };
  if (/\.cshtml$/i.test(source.rel)) {
    const page = /^[ \t]*@page\b[ \t]*(?:"([^"\n]*)")?[ \t]*\r?$/m.exec(source.text);
    const model = /^[ \t]*@model[ \t]+([\w.]+)/m.exec(source.text)?.[1]?.split(".").pop();
    return {
      ...empty,
      page: page ? { template: page[1] ?? "", offset: page.index + page[0].indexOf("@"), model: model ?? "" } : null,
    };
  }
  const { code, strings } = maskCSharp(source.text);
  const classes = parseClasses(code);
  const constants: AspnetFile["constants"] = [];
  for (const m of code.matchAll(/\b(?:const|static\s+readonly)\s+string\s+(\w+)\s*=\s*([^;]*);/g)) {
    const at = m.index + m[0].length - 1 - m[2]!.length;
    constants.push({ cls: enclosing(classes, m.index)?.name ?? "", name: m[1]!, value: [at, at + m[2]!.length] });
  }
  return { source, code, strings, classes, constants, page: null, csproj: false };
}

/** The innermost class whose body holds `offset`. */
function enclosing(classes: readonly ClassDecl[], offset: number): ClassDecl | undefined {
  return classes.filter((c) => c.body[0] < offset && offset < c.body[1]).sort((a, b) => b.body[0] - a.body[0])[0];
}

// ------------------------------------------------------------------ values

class Project {
  /** Each class by name, the parts of a partial class merged. */
  readonly classes = new Map<string, ClassDecl>();
  /** Every class once (a partial class merged), with the project folder it belongs to. */
  readonly declared: Array<{ scope: string; decl: ClassDecl }> = [];
  /** The file each attribute and method was read from. */
  readonly fileOf = new Map<Attribute | Method, AspnetFile>();
  /** Memo of `prefixesOf`, and of the calls to each method name. */
  readonly prefixMemo = new Map<string, Array<string | null>>();
  readonly callMemo = new Map<string, Array<{ file: AspnetFile; index: number; length: number }>>();
  private readonly scopes: string[];

  constructor(readonly files: readonly AspnetFile[]) {
    this.scopes = files
      .filter((f) => f.csproj)
      .map((f) => f.source.path.replace(/\/[^/]*$/, ""))
      .sort((a, b) => b.length - a.length);
    const partials = new Map<string, ClassDecl>();
    for (const file of files) {
      const scope = this.scope(file);
      for (const decl of file.classes) {
        for (const a of decl.attributes) this.fileOf.set(a, file);
        for (const m of decl.methods) {
          this.fileOf.set(m, file);
          for (const a of m.attributes) this.fileOf.set(a, file);
        }
        const key = `${scope}\0${decl.name}`;
        const merged = decl.modifiers.has("partial") ? partials.get(key) : undefined;
        if (merged) {
          for (const m of decl.modifiers) merged.modifiers.add(m);
          merged.attributes.push(...decl.attributes);
          merged.methods.push(...decl.methods);
          merged.base ??= decl.base;
          merged.generic ||= decl.generic;
          continue;
        }
        const copy = {
          ...decl,
          modifiers: new Set(decl.modifiers),
          attributes: [...decl.attributes],
          methods: [...decl.methods],
        };
        if (decl.modifiers.has("partial")) partials.set(key, copy);
        this.declared.push({ scope, decl: copy });
        this.classes.set(decl.name, copy);
      }
    }
  }

  /** The folder of the `.csproj` a file belongs to; `""` when the sources name none. */
  scope(file: AspnetFile): string {
    return this.scopes.find((dir) => file.source.path.startsWith(`${dir}/`)) ?? "";
  }

  /** The calls `name(` (and `.name(`) in the project's sources: the offset of the name. */
  calls(name: string): Array<{ file: AspnetFile; index: number; length: number }> {
    let found = this.callMemo.get(name);
    if (!found) {
      found = [];
      const call = new RegExp(`\\b${name}\\s*(?:<[^<>()]*>)?\\s*\\(`, "g");
      for (const file of this.files)
        for (const m of file.code.matchAll(call)) found.push({ file, index: m.index, length: m[0].length });
      this.callMemo.set(name, found);
    }
    return found;
  }

  /** The string an expression is: a literal, a constant, or a `+` of them; null when only known at runtime. */
  value(file: AspnetFile, [a, b]: Span, depth = 0): string | null {
    if (depth > 8) return null;
    const parts: Span[] = [];
    let from = a;
    let nest = 0;
    for (let i = a; i < b; i++) {
      const c = file.code[i];
      if (c === "(" || c === "[") nest++;
      else if (c === ")" || c === "]") nest--;
      else if (c === "+" && nest === 0) {
        parts.push([from, i]);
        from = i + 1;
      }
    }
    parts.push([from, b]);
    let out = "";
    for (let [x, y] of parts) {
      while (x < y && /\s/.test(file.code[x]!)) x++;
      while (y > x && /\s/.test(file.code[y - 1]!)) y--;
      const literal = file.strings.get(x);
      if (literal) {
        if (literal.end !== y || literal.value === null) return null;
        out += literal.value;
        continue;
      }
      const name = /^(?:([\w.]+)\.)?(\w+)$/.exec(file.code.slice(x, y));
      const found = name && this.constant(file, x, name[1]?.split(".").pop() ?? null, name[2]!);
      const value = found ? this.value(found.file, found.value, depth + 1) : null;
      if (value === null) return null;
      out += value;
    }
    return out;
  }

  private constant(file: AspnetFile, at: number, cls: string | null, name: string) {
    const own = cls ?? enclosing(file.classes, at)?.name ?? "";
    for (const f of [file, ...this.files]) {
      const c = f.constants.find((k) => k.name === name && k.cls === own);
      if (c) return { file: f, value: c.value };
    }
    return null;
  }

  /** The class `decl` and its bases among the project's sources, nearest first. */
  lineage(decl: ClassDecl): ClassDecl[] {
    const out = [decl];
    for (let base = decl.base; base && out.length < 16;) {
      const next = this.classes.get(base);
      if (!next || out.includes(next)) break;
      out.push(next);
      base = next.base;
    }
    return out;
  }
}

/** Route parameters as `{name}`: `{id:int}`, `{id?}`, `{id=5}`, `{*path}` and `{**path}` become `{id}` / `{path}`. */
export function normalizeTemplate(path: string): string {
  // A parameter's constraint may hold escaped braces: `{code:regex(^\\d{{3}}$)}`.
  const out = `/${path}`
    .replace(/\{(?!\{)\*{0,2}(\w+)(?:[^{}]|\{\{|\}\})*\}/g, "{$1}")
    .replace(/\/{2,}/g, "/")
    .replace(/(.)\/$/, "$1");
  return out;
}

/** A template under a prefix; one starting with `/` or `~/` replaces it. */
function combine(prefix: string, template: string): string {
  if (template.startsWith("/") || template.startsWith("~/")) return template.replace(/^~/, "");
  prefix = prefix.replace(/^~/, "");
  if (!template) return prefix;
  return `${prefix.replace(/\/+$/, "")}/${template}`;
}

/** A group's prefix and a template under it: one `/` between them. */
function join(prefix: string, template: string): string {
  if (!template) return prefix;
  return `${prefix.replace(/\/+$/, "")}/${template.replace(/^\/+/, "")}`;
}

const VERBS: Record<string, string> = {
  HttpGet: "GET",
  HttpPost: "POST",
  HttpPut: "PUT",
  HttpDelete: "DELETE",
  HttpPatch: "PATCH",
  HttpHead: "HEAD",
  HttpOptions: "OPTIONS",
};

/** The verbs a `MapMethods` / `[AcceptVerbs]` argument names: string literals, `HttpMethods.Get`. */
function verbsIn(file: AspnetFile, [a, b]: Span): string[] {
  const out: string[] = [];
  for (const [at, s] of file.strings) if (at >= a && s.end <= b && s.value) out.push(s.value.toUpperCase());
  for (const m of file.code.slice(a, b).matchAll(/\bHttpMethods\.(\w+)/g)) out.push(m[1]!.toUpperCase());
  return out;
}

const position = (text: string, offset: number) => {
  const before = text.slice(0, offset);
  const line = before.split("\n").length - 1;
  return { line, col: offset - (before.lastIndexOf("\n") + 1) };
};

// ------------------------------------------------------------------ routes

/** Every ASP.NET Core route of `files`. */
export function aspnetRoutes(files: readonly AspnetFile[]): AspnetRoute[] {
  const project = new Project(files);
  return [
    ...controllerRoutes(project),
    ...files.flatMap((f) => minimalApiRoutes(project, f)),
    ...files.flatMap(pageRoutes),
  ];
}

interface Conventional {
  pattern: string;
  area: string | null;
  /** The project folder whose controllers it routes. */
  scope: string;
  /** Route values the pattern doesn't name, from its `defaults` (`controller`, `action`, `area`). */
  defaults: Record<string, string>;
}

/** The string properties of an anonymous object: `new { controller = "Blog", action = "Article" }`. */
function anonymousValues(file: AspnetFile, [a, b]: Span): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of file.code.slice(a, b).matchAll(/\b(\w+)\s*=\s*/g)) {
    const value = file.strings.get(a + m.index + m[0].length)?.value;
    if (value) out[m[1]!.toLowerCase()] = value;
  }
  return out;
}

/** The app's conventional routes: `MapControllerRoute`, `MapAreaControllerRoute`, `MapDefaultControllerRoute`. */
function conventionalRoutes(project: Project): Conventional[] {
  const out: Conventional[] = [];
  for (const file of project.files) {
    const scope = project.scope(file);
    for (const m of file.code.matchAll(
      /\.(MapControllerRoute|MapAreaControllerRoute|MapDefaultControllerRoute)\s*\(/g,
    )) {
      const { positional, named } = args(file.code, m.index + m[0].length - 1);
      if (m[1] === "MapDefaultControllerRoute") {
        out.push({ pattern: "{controller=Home}/{action=Index}/{id?}", area: null, scope, defaults: {} });
        continue;
      }
      const area = m[1] === "MapAreaControllerRoute";
      const patternArg = named.get("pattern") ?? positional[area ? 2 : 1];
      const pattern = patternArg ? project.value(file, patternArg) : null;
      const areaArg = area ? (named.get("areaName") ?? positional[1]) : undefined;
      const areaName = areaArg ? project.value(file, areaArg) : null;
      const defaultsArg = named.get("defaults") ?? positional[area ? 3 : 2];
      const defaults = defaultsArg ? anonymousValues(file, defaultsArg) : {};
      if (pattern !== null && (!area || areaName !== null)) out.push({ pattern, area: areaName, scope, defaults });
    }
  }
  return out;
}

/** Whether a conventional route reaches an action: its project, its area, its controller and action named or defaulted. */
function reaches(c: Conventional, scope: string, area: string | null, controller: string, action: string): boolean {
  if (c.scope !== scope) return false;
  const names = (key: string) => new RegExp(`\\{\\*{0,2}${key}\\b`, "i").test(c.pattern);
  const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
  const areaOk =
    area === null
      ? c.area === null && !names("area") && !c.defaults.area
      : c.area === area || (c.area === null && (names("area") || same(c.defaults.area, area)));
  return (
    areaOk &&
    (names("controller") || same(c.defaults.controller, controller)) &&
    (names("action") || same(c.defaults.action, action))
  );
}

/** A conventional pattern filled in for one action; null when the pattern doesn't reach it. */
function fillPattern(pattern: string, values: Record<string, string>): string | null {
  let missing = false;
  const filled = pattern.replace(/\{([^{}]*)\}/g, (whole, inner: string) => {
    const name = /^\*{0,2}(\w+)/.exec(inner)?.[1] ?? "";
    const key = name.toLowerCase();
    if (key in values) return values[key]!;
    if (key === "area") missing = true;
    // An optional, defaulted or catch-all parameter is left out of the URL.
    return /[?=]|^\*/.test(inner) ? "" : whole;
  });
  return missing ? null : filled;
}

function controllerRoutes(project: Project): AspnetRoute[] {
  const conventional = conventionalRoutes(project);
  const out: AspnetRoute[] = [];
  for (const { scope, decl } of project.declared) {
    const lineage = project.lineage(decl);
    const attrs = (name: string) =>
      lineage.map((l) => l.attributes.filter((a) => a.name === name)).find((a) => a.length) ?? [];
    const valueOf = (a: Attribute | Method, span: Span) => project.value(project.fileOf.get(a)!, span);
    const isController =
      decl.modifiers.has("public") &&
      !decl.modifiers.has("abstract") &&
      !decl.modifiers.has("static") &&
      !decl.generic &&
      // `[NonController]` is inherited.
      !lineage.some((l) => l.attributes.some((a) => a.name === "NonController")) &&
      (decl.name.endsWith("Controller") ||
        lineage.some(
          (l) =>
            /^Controller(?:Base)?$/.test(l.base ?? "") ||
            l.attributes.some((a) => a.name === "ApiController" || a.name === "Controller"),
        ));
    if (!isController) continue;
    const controller = decl.name.replace(/(.)Controller$/, "$1");
    const areaArg = attrs("Area")[0];
    const area = areaArg?.positional[0] ? valueOf(areaArg, areaArg.positional[0]) : null;
    const prefixes = attrs("Route").map((route) => {
      const arg = route.positional[0] ?? route.named.get("template");
      return arg ? valueOf(route, arg) : "";
    });
    if (prefixes.includes(null)) continue;
    // Actions: the public methods of the class and of its bases, an override once.
    const own = new Set(decl.methods.map((m) => m.name));
    for (const cls of lineage) {
      for (const method of cls.methods) {
        const owner = project.fileOf.get(method)!;
        if (
          !method.modifiers.has("public") ||
          method.modifiers.has("static") ||
          method.modifiers.has("abstract") ||
          method.generic ||
          method.name === "Dispose" ||
          method.attributes.some((a) => a.name === "NonAction")
        )
          continue;
        if (cls !== decl && own.has(method.name)) continue;
        // An override without route attributes keeps those of the method it overrides.
        const routed = (m: Method) =>
          m.attributes.some((a) => a.name in VERBS || a.name === "Route" || a.name === "AcceptVerbs");
        const attributes =
          method.modifiers.has("override") && !routed(method)
            ? (lineage
                .slice(lineage.indexOf(cls) + 1)
                .flatMap((l) => l.methods)
                .find((m) => m.name === method.name && routed(m))?.attributes ?? method.attributes)
            : method.attributes;
        const actionNameArg = attributes.find((a) => a.name === "ActionName");
        const action =
          (actionNameArg?.positional[0] && valueOf(actionNameArg, actionNameArg.positional[0])) ||
          method.name.replace(/(.)Async$/, "$1");
        const tokens = (t: string) =>
          t
            .replace(/\[controller\]/gi, controller)
            .replace(/\[action\]/gi, action)
            .replace(/\[area\]/gi, area ?? "")
            .replace(/\[\[/g, "[")
            .replace(/\]\]/g, "]");
        // Templates of the action, each with its verbs; verbs of template-less attributes apply to the rest.
        const templated: Array<{ template: string; verbs: string[] | null }> = [];
        const bare: string[] = [];
        let unknown = false;
        for (const a of attributes) {
          const verb = VERBS[a.name];
          const templateArg =
            a.name === "AcceptVerbs"
              ? a.named.get("Route")
              : verb || a.name === "Route"
                ? (a.positional[0] ?? a.named.get("template"))
                : undefined;
          const verbs =
            a.name === "AcceptVerbs"
              ? a.positional.flatMap((s) => verbsIn(project.fileOf.get(a)!, s))
              : verb
                ? [verb]
                : a.name === "Route"
                  ? null
                  : undefined;
          if (verbs === undefined) continue;
          if (!templateArg) {
            bare.push(...(verbs ?? []));
            continue;
          }
          const template = valueOf(a, templateArg);
          if (template === null) unknown = true;
          else templated.push({ template, verbs });
        }
        // `[HttpGet("a")] [HttpPost]`: the template-less verb routes the class's template.
        if (templated.length && bare.length && prefixes.length && !templated.some((t) => t.verbs === null))
          templated.push({ template: "", verbs: [...bare] });
        const methods = (verbs: string[] | null) => (verbs?.length ? verbs : bare.length ? bare : ["*"]);
        if (unknown) continue;
        const urls: Array<{ url: string; methods: string[] }> = [];
        if (templated.length || prefixes.length) {
          const entries = templated.length ? templated : [{ template: "", verbs: null }];
          for (const { template, verbs } of entries) {
            for (const prefix of prefixes.length ? (prefixes as string[]) : [""]) {
              urls.push({ url: tokens(combine(prefix, template)), methods: methods(verbs) });
            }
          }
        } else {
          // The first of the project's patterns that reaches the action.
          const route = conventional.find((c) => reaches(c, scope, area, controller, action));
          const filled =
            route &&
            fillPattern(route.pattern, {
              controller,
              action,
              ...(area !== null ? { area } : {}),
            });
          if (filled) urls.push({ url: filled, methods: methods(null) });
        }
        const at = position(owner.source.text, method.offset);
        for (const { url, methods: verbs } of urls) {
          for (const method_ of verbs) {
            out.push({
              framework: "ASP.NET Core",
              method: method_,
              url: normalizeTemplate(url),
              controller: decl.name,
              handler: method.name,
              path: owner.source.path,
              rel: owner.source.rel,
              ...at,
            });
          }
        }
      }
    }
  }
  return out;
}

const MAP_VERBS: Record<string, string> = {
  MapGet: "GET",
  MapPost: "POST",
  MapPut: "PUT",
  MapDelete: "DELETE",
  MapPatch: "PATCH",
};

/**
 * The receiver of the member access whose `.` is at `dot`: `app.MapGroup("/api")` in
 * `app.MapGroup("/api").MapGet(…)`; -1 when it is not a plain chain.
 */
function receiverStart(code: string, dot: number): number {
  let i = dot;
  for (;;) {
    let k = i - 1;
    if (code[k] === "?") k--;
    while (k >= 0 && /\s/.test(code[k]!)) k--;
    // A call's or an indexer's arguments, then generic arguments, then the name.
    while (code[k] === ")" || code[k] === "]" || code[k] === "!") {
      if (code[k] === "!") {
        k--;
        continue;
      }
      const close = code[k] === ")" ? "(" : "[";
      let depth = 0;
      for (; k >= 0; k--) {
        if (code[k] === ")" || code[k] === "]") depth++;
        else if ((code[k] === "(" || code[k] === "[") && --depth === 0) break;
      }
      if (code[k] !== close) return -1;
      k--;
      while (k >= 0 && /\s/.test(code[k]!)) k--;
    }
    if (code[k] === ">") {
      const open = code.lastIndexOf("<", k);
      if (open < 0) return -1;
      k = open - 1;
    }
    let start = k + 1;
    while (start > 0 && /\w/.test(code[start - 1]!)) start--;
    if (start > k) return -1;
    let before = start - 1;
    while (before >= 0 && /\s/.test(code[before]!)) before--;
    if (code[before] !== ".") return start;
    i = before;
  }
}

/** The calls of a chain `root.A(…).B(…)`: its root name, and each call's name and argument span. */
function chain(code: string, [a, b]: Span): { root: string; calls: Array<{ name: string; open: number }> } | null {
  const root = /^\s*(\w+)/.exec(code.slice(a, b));
  if (!root) return null;
  const calls: Array<{ name: string; open: number }> = [];
  const step = /\??\.\s*(\w+)\s*(?:<[^<>()]*>)?\s*(\()?/y;
  for (let i = a + root[0].length; ;) {
    while (i < b && /[\s!]/.test(code[i]!)) i++;
    if (i >= b) break;
    step.lastIndex = i;
    const m = step.exec(code);
    // An indexer, an operator: not a builder chain.
    if (!m) return null;
    if (m[2]) {
      const open = i + m[0].length - 1;
      calls.push({ name: m[1]!, open });
      i = closing(code, open) + 1;
    } else i += m[0].length;
  }
  return { root: root[1]!, calls };
}

/**
 * The route prefixes of a builder expression: its root's (a local assigned earlier, or the
 * argument a method's callers pass for the parameter it is) plus each `MapGroup` of the chain.
 * Null entries are prefixes only known at runtime. `before`: where the root's assignment is
 * looked up from (the expression's own offset, or that of the assignment it is the value of).
 */
function prefixesOf(project: Project, file: AspnetFile, span: Span, depth = 0, before = span[0]): Array<string | null> {
  const key = `${file.source.path}\0${span[0]}\0${span[1]}\0${before}`;
  const memo = project.prefixMemo.get(key);
  if (memo) return memo;
  const parsed = chain(file.code, span);
  let prefixes: Array<string | null> = [null];
  if (parsed && depth <= 8) {
    prefixes = rootPrefixes(project, file, parsed.root, before, depth);
    for (const call of parsed.calls) {
      if (call.name !== "MapGroup") continue;
      const arg = args(file.code, call.open).positional[0];
      const value = arg ? project.value(file, arg) : null;
      prefixes = prefixes.map((p) => (p === null || value === null ? null : join(p, value)));
    }
  }
  project.prefixMemo.set(key, prefixes);
  return prefixes;
}

const STATEMENTS = new Set([
  "if",
  "while",
  "for",
  "foreach",
  "switch",
  "using",
  "lock",
  "catch",
  "fixed",
  "return",
  "when",
]);

function rootPrefixes(
  project: Project,
  file: AspnetFile,
  root: string,
  before: number,
  depth: number,
): Array<string | null> {
  const { code } = file;
  // The latest assignment before `before`.
  let assignment: RegExpExecArray | null = null;
  const assign = new RegExp(`\\b${root}\\s*=(?![=>])\\s*`, "g");
  for (let m = assign.exec(code); m && m.index < before; m = assign.exec(code)) assignment = m;
  if (assignment) {
    const from = assignment.index + assignment[0].length;
    let end = from;
    let nest = 0;
    for (; end < code.length; end++) {
      const c = code[end];
      if (c === "(" || c === "[" || c === "{") nest++;
      else if (c === ")" || c === "]" || c === "}") nest--;
      else if (c === ";" && nest === 0) break;
      if (nest < 0) break;
    }
    return prefixesOf(project, file, [from, end], depth + 1, assignment.index);
  }
  // A parameter of the latest method declared before: what its callers pass for it.
  let declared: { name: string; index: number; at: number; param: string; extension: boolean } | null = null;
  const declaration = /\b(\w+)\s*(?:<[^<>()]*>)?\s*\(([^()]*)\)\s*(?:\{|=>|where\b)/g;
  for (let m = declaration.exec(code); m && m.index < before; m = declaration.exec(code)) {
    if (STATEMENTS.has(m[1]!)) continue;
    const params = m[2]!.split(",").map((p) => p.replace(/=.*$/, "").trim());
    const index = params.findIndex((p) => new RegExp(`\\s${root}$`).test(p));
    if (index < 0) continue;
    declared = { name: m[1]!, index, at: m.index, param: params[index]!, extension: /^this\s/.test(params[index]!) };
  }
  if (!declared) return [""];
  const out: Array<string | null> = [];
  for (const call of project.calls(declared.name)) {
    if (call.file === file && call.index === declared.at) continue;
    const { code: callerCode } = call.file;
    const open = call.index + call.length - 1;
    if (declared.extension) {
      // `receiver.Name(…)`: the receiver is the `this` argument.
      let dot = call.index - 1;
      while (dot >= 0 && /\s/.test(callerCode[dot]!)) dot--;
      if (callerCode[dot] !== ".") continue;
      const start = receiverStart(callerCode, dot);
      if (start >= 0) out.push(...prefixesOf(project, call.file, [start, dot], depth + 1));
    } else {
      const arg = args(callerCode, open).positional[declared.index];
      if (arg) out.push(...prefixesOf(project, call.file, arg, depth + 1));
    }
  }
  if (out.length) return [...new Set(out)];
  // Not called from the sources: the framework passes the app (`Configure(WebApplication app)`), not a group.
  return [/\bRouteGroupBuilder\b/.test(declared.param) ? null : ""];
}

function minimalApiRoutes(project: Project, file: AspnetFile): AspnetRoute[] {
  const out: AspnetRoute[] = [];
  const { code } = file;
  for (const m of code.matchAll(/\.\s*(MapGet|MapPost|MapPut|MapDelete|MapPatch|MapMethods)\s*(?:<[^<>()]*>)?\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const { positional, named } = args(code, open);
    const patternArg = named.get("pattern") ?? positional[0];
    const pattern = patternArg ? project.value(file, patternArg) : null;
    if (pattern === null) continue;
    const isMethods = m[1] === "MapMethods";
    const verbsArg = isMethods ? (named.get("httpMethods") ?? positional[1]) : undefined;
    const verbs = isMethods ? (verbsArg ? verbsIn(file, verbsArg) : []) : [MAP_VERBS[m[1]!]!];
    const handlerArg = named.get("handler") ?? positional[isMethods ? 2 : 1];
    const group = handlerArg && /^(?:([\w.]+)\.)?(\w+)$/.exec(code.slice(handlerArg[0], handlerArg[1]));
    const start = receiverStart(code, m.index);
    const prefixes = start < 0 ? [""] : prefixesOf(project, file, [start, m.index]);
    const nameAt = m.index + m[0].indexOf(m[1]!);
    const at = position(file.source.text, nameAt);
    for (const prefix of prefixes) {
      if (prefix === null) continue;
      for (const verb of verbs) {
        out.push({
          framework: "ASP.NET Core",
          method: verb,
          url: normalizeTemplate(join(prefix, pattern)),
          controller: group?.[1]?.split(".").pop() ?? enclosing(file.classes, m.index)?.name ?? "Program",
          handler: group ? group[2]! : "",
          path: file.source.path,
          rel: file.source.rel,
          ...at,
        });
      }
    }
  }
  return out;
}

/** A Razor Page's route: its path under `Pages` (under `/area` in `Areas/<area>/Pages`), `Index` its folder's. */
function pageRoutes(file: AspnetFile): AspnetRoute[] {
  if (!file.page) return [];
  const m = /(?:^|\/)(?:Areas\/([^/]+)\/)?Pages\/(.+)\.cshtml$/i.exec(file.source.rel);
  if (!m || /(?:^|\/)_/.test(m[2]!)) return [];
  const base = `${m[1] ? `/${m[1]}` : ""}/${m[2]!}`.replace(/(?:^|\/)Index$/i, "");
  const name = m[2]!.split("/").pop()!;
  return [
    {
      framework: "ASP.NET Core",
      method: "GET",
      url: normalizeTemplate(combine(base || "/", file.page.template)),
      controller: file.page.model || `${name}Model`,
      handler: "",
      path: file.source.path,
      rel: file.source.rel,
      ...position(file.source.text, file.page.offset),
    },
  ];
}
