/**
 * Django routes read from URLconfs: the `path()` / `re_path()` / `url()` entries of each
 * `urlpatterns`, under the prefixes of the `include()`s that lead to it from a `ROOT_URLCONF`,
 * and the routes of Django REST Framework routers wired into them. Django passes a request of
 * any method to a plain view, so its method is `*`; a DRF ViewSet action has its own methods.
 */
import { createDrf } from "./drf";
import {
  callArgs,
  closing,
  expression,
  importRoot,
  lineStarts,
  moduleFinder,
  normalizePath,
  position,
  statementEnd,
  type FindModule,
  type PythonFile,
  type PythonRoute,
  type Span,
} from "./routes";

const PATTERNS = "urlpatterns";
const ROUTE_CALL = /\b(?:path|re_path|url)\s*\(/;
const REGISTER_CALL = /\.register[ \t]*\(/;
const ACTION_DECORATOR = /^[ \t]*@[ \t]*(?:[\w.]+\.)?action\b/m;
const ACTION_METHOD = /^[ \t]+(?:async[ \t]+)?def[ \t]+(?:list|create|retrieve|update|partial_update|destroy)[ \t]*\(/m;

/** Whether `file` might hold a Django or DRF route attributed to it. */
export function mayOwnDjangoRoute(file: PythonFile): boolean {
  const { code, imports } = file;
  if (
    ROUTE_CALL.test(code) ||
    REGISTER_CALL.test(code) ||
    code.includes(PATTERNS) ||
    ACTION_DECORATOR.test(code) ||
    ACTION_METHOD.test(code)
  )
    return true;
  for (const bound of imports.values()) {
    if (bound.name === "path" || bound.name === "re_path" || bound.name === "url" || bound.name === "action")
      return true;
  }
  return false;
}

/** The paths a URLconf gives by name (`path(API_PREFIX, …)`): the scan may not return the module that has it. */
export function djangoPaths(file: PythonFile): Span[] {
  if (!file.code.includes(PATTERNS)) return [];
  return [...file.code.matchAll(/\b(?:path|re_path|url)\s*\(\s*([\w.]+)\s*,/g)].map((m) => {
    const at = m.index + m[0].lastIndexOf(m[1]!);
    return [at, at + m[1]!.length];
  });
}

/** The lists of patterns being read (file and name), each with the offset of the assignment it is at. */
type Reading = ReadonlyMap<string, number>;
const keyOf = (file: PythonFile, name: string) => `${file.source.path}\0${name}`;

/**
 * Every Django route of the parsed `files`; `valueOf` is the string a span evaluates to, null when
 * unknown. With `only`, only routes attributed to that file are extracted.
 */
export function djangoRoutes(
  files: readonly PythonFile[],
  valueOf: (file: PythonFile, span: Span) => string | null,
  valuesOf: (file: PythonFile, span: Span) => string[] | null = (file, span) => {
    const value = valueOf(file, span);
    return value === null ? null : [value];
  },
  only?: string,
  modules?: FindModule,
): PythonRoute[] {
  const onlyFile = only === undefined ? undefined : files.find((f) => f.source.path === only);
  if (only !== undefined && (!onlyFile || !mayOwnDjangoRoute(onlyFile))) return [];
  const urlconfs = files.filter((f) => f.code.includes(PATTERNS));
  if (!urlconfs.length) return [];
  const lines = new Map<PythonFile, number[]>();
  let routes: PythonRoute[] = [];
  /** URLconfs another one takes its patterns from. */
  const included = new Set<PythonFile>();
  /** What was read already: the same list under the same prefix gives the same routes. */
  let read = new Set<string>();
  /** Files with an `include()`, and whether one of them names its module only at runtime. */
  const including = new Set<PythonFile>();
  let computed = false;

  const finder = modules ?? moduleFinder(files);
  const fileOf = (module: string, user: PythonFile) => finder(module, user).files.at(0);
  let drf: ReturnType<typeof createDrf> | undefined;
  const drfRoutes = () => (drf ??= createDrf(files, valueOf, valuesOf, only, finder));

  /** What `name` is called where it is defined: `from django.urls import path as p`. */
  const original = (file: PythonFile, dotted: string) =>
    dotted.includes(".") ? dotted.slice(dotted.lastIndexOf(".") + 1) : (file.imports.get(dotted)?.name ?? dotted);

  /** The string a span evaluates to; that of a regular expression keeps its escapes. */
  const stringOf = (file: PythonFile, span: Span, regex = false): string | null => {
    const parts = literals(file, span);
    if (!parts) return valueOf(file, span);
    return parts.some((p) => p.value === null) ? null : parts.map((p) => (regex ? p.regex : p.value)).join("");
  };

  /** The patterns `name` holds in `file`, as of the offset `end`. */
  const named = (file: PythonFile, name: string, prefix: string | null, reading: Reading, end = Infinity) => {
    const key = `${keyOf(file, name)}\0${end}\0${prefix}`;
    if (read.has(key)) return;
    read.add(key);
    const changes = assignments(file.code, name).filter((c) => c.offset < end);
    // One inside an `if` may not run, so what was there before counts too.
    const last = changes.findLastIndex((c) => c.kind === "=" && !c.nested);
    if (last < 0) imported(file, name, prefix, new Map(reading).set(keyOf(file, name), 0));
    for (const { kind, offset, at } of changes.slice(Math.max(0, last))) {
      const next = new Map(reading).set(keyOf(file, name), offset);
      if (kind === "=" || kind === "+=") list(file, [at, statementEnd(file.code, at)], prefix, next);
      else {
        const arg = callArgs(file.code, at).positional[kind === "insert" ? 1 : 0];
        if (arg) (kind === "extend" ? list : item)(file, arg, prefix, next);
      }
    }
  };

  /** The patterns `name` holds in another file; none when that is being read (URLconfs that include each other). */
  const foreign = (file: PythonFile, name: string, prefix: string | null, reading: Reading) => {
    if (name === PATTERNS) included.add(file);
    if (!reading.has(keyOf(file, name))) named(file, name, prefix, reading);
  };

  /** The patterns of an imported list or URLconf module. */
  const imported = (file: PythonFile, dotted: string, prefix: string | null, reading: Reading) => {
    const [head, ...rest] = dotted.split(".");
    const bound = file.imports.get(head!);
    if (!bound) {
      if (rest.length) return;
      for (const [key, { module }] of file.imports) {
        const owner = key.startsWith("*") && fileOf(module, file);
        if (owner) foreign(owner, dotted, prefix, reading);
      }
      return;
    }
    const parts = [bound.module, bound.name, ...rest].filter((part) => !!part) as string[];
    const module = fileOf(parts.join("."), file);
    if (module) return foreign(module, PATTERNS, prefix, reading);
    const owner = parts.length > 1 && fileOf(parts.slice(0, -1).join("."), file);
    if (owner) foreign(owner, parts.at(-1)!, prefix, reading);
  };

  /** An expression for a list of patterns: `[path(…), *more] + other`. */
  const list = (file: PythonFile, span: Span, prefix: string | null, reading: Reading): void => {
    const { code } = file;
    const terms = operands(code, span);
    if (terms.length > 1) return terms.forEach((term) => list(file, term, prefix, reading));
    const at = start(code, span);
    let end = span[1];
    while (end > at && /[\s\\]/.test(code[end - 1]!)) end--;
    const text = code.slice(at, end);
    const router = /^([\w.]+)\.urls$/.exec(text);
    if (router) {
      const found = drfRoutes().routesFor(file, router[1]!, prefix);
      if (found) {
        routes.push(...found);
        return;
      }
    }
    if (/^[\w.]+$/.test(text)) {
      if (text.includes(".")) return imported(file, text, prefix, reading);
      // In `urlpatterns = [path("app/", include(urlpatterns))]`, what it held until then.
      return named(file, text, prefix, reading, reading.get(keyOf(file, text)));
    }
    if (text.startsWith("[") || text.startsWith("(")) {
      const items = callArgs(code, at).positional;
      // `(patterns)` is the list itself, `(path(…),)` a tuple.
      const only = text.startsWith("(") && items.length === 1 ? items[0]! : null;
      if (only && code[start(code, only)] !== "*" && !route(file, only)) return list(file, only, prefix, reading);
      return items.forEach((i) => item(file, i, prefix, reading));
    }
    const call = /^([\w.]+)\s*\(/.exec(text);
    if (!call) return;
    const { positional, named: options } = callArgs(code, at + call[0].length - 1);
    const name = original(file, call[1]!);
    if (name === "format_suffix_patterns" && positional[0]) list(file, positional[0], prefix, reading);
    if (name !== "i18n_patterns") return;
    // The default language's URLs may do without the prefix; the active language is a parameter otherwise.
    const bare = options.get("prefix_default_language");
    const language = bare && expression(code, bare) === "False" ? "" : "{language_code}/";
    for (const i of positional) item(file, i, prefix === null ? null : prefix + language, reading);
  };

  /** The `path(…)`, `re_path(…)` or `url(…)` call a span is. */
  const route = (file: PythonFile, span: Span) => {
    const call = /^([\w.]+)\s*\(/.exec(expression(file.code, span));
    const name = call && original(file, call[1]!);
    if (name !== "path" && name !== "re_path" && name !== "url") return null;
    return { regex: name !== "path", open: start(file.code, span) + call![0].length - 1 };
  };

  /** One element of a list of patterns. */
  const item = (file: PythonFile, span: Span, prefix: string | null, reading: Reading): void => {
    const { code, source } = file;
    const at = start(code, span);
    if (code[at] === "*") return list(file, [at + 1, span[1]], prefix, reading);
    const call = route(file, span);
    if (!call) return;
    const { positional, named: args } = callArgs(code, call.open);
    const pattern = positional[0] ?? args.get("route") ?? args.get("regex");
    const view = positional[1] ?? args.get("view");
    if (!pattern || !view) return;
    const target = expression(code, view);
    const callee = /^([\w.]+)\s*\(/.exec(target);
    const include = callee && original(file, callee[1]!) === "include" ? callee : null;
    let part = stringOf(file, pattern, call.regex);
    if (part !== null && call.regex) {
      // Nothing follows `$`, so `url(r"^$", include(…))` leads nowhere.
      part = include && /(?:^|[^\\])\$$/.test(part) ? null : regexPath(part);
    }
    const url = prefix === null || part === null ? null : prefix + part;

    if (include) {
      including.add(file);
      let conf = callArgs(code, start(code, view) + include[0].length - 1).positional[0];
      // `include((patterns, "app_name"))`
      if (conf && code[start(code, conf)] === "(") conf = callArgs(code, start(code, conf)).positional[0];
      if (!conf) return;
      const module = stringOf(file, conf);
      if (module === null) {
        // `f"{app}.urls"`
        if (/^[^[]*["']/.test(expression(code, conf))) computed = true;
        return list(file, conf, url, reading);
      }
      const urlconf = fileOf(module, file);
      if (urlconf) foreign(urlconf, PATTERNS, url, reading);
      return;
    }
    // `admin.site.urls` and `([…], "app", "namespace")` are more patterns, not a view.
    if (url === null || /^[[(]|\.urls$/.test(target)) return;
    if (only !== undefined && source.path !== only) return;
    if (!lines.has(file)) lines.set(file, lineStarts(source.text));
    routes.push({
      framework: "Django",
      method: "*",
      // Concatenated as Django does, a missing or doubled `/` included.
      url: normalizePath(`/${url}`),
      ...viewOf(file, view),
      path: source.path,
      rel: source.rel,
      ...position(lines.get(file)!, at),
    });
  };

  /** The import folders of the projects whose settings name a `ROOT_URLCONF`. */
  const settled = new Set<string>();
  for (const file of files) {
    for (const scope of [file.constants, ...file.classes.values()]) {
      const span = scope.get("ROOT_URLCONF");
      const module = span && stringOf(file, span);
      const root = module && fileOf(module, file);
      if (!root) continue;
      settled.add(importRoot(root, module)!);
      foreign(root, PATTERNS, "", new Map());
    }
  }
  const settledRoutes = routes;
  // An include the scan can't follow (in a comprehension) still names its module.
  for (const file of urlconfs) {
    const names = [...file.strings.values()].filter((s) => s !== null && /^\w+(?:\.\w+)+$/.test(s)) as string[];
    for (const { module, name } of file.imports.values()) names.push([module, name].filter(Boolean).join("."));
    for (const name of new Set(names)) {
      const urlconf = fileOf(name, file);
      if (urlconf && urlconf !== file) included.add(urlconf);
    }
  }
  // Elsewhere nothing says where the URLs start (a reusable app): at the URLconfs no other one includes.
  const others = urlconfs
    .filter((file) => ![...settled].some((folder) => file.source.path.startsWith(folder)))
    .map((file) => {
      routes = [];
      read = new Set();
      named(file, PATTERNS, "", new Map());
      return { file, routes };
    })
    // With a module only named at runtime, that could be any URLconf without includes of its own.
    .filter(({ file }) => !included.has(file) && (!computed || including.has(file)));
  return unique([...settledRoutes, ...others.flatMap((o) => o.routes)]);
}

/** Two settings modules may lead to the same route. */
function unique(routes: PythonRoute[]): PythonRoute[] {
  return [...new Map(routes.map((r) => [`${r.path}\0${r.line}\0${r.col}\0${r.url}\0${r.method}`, r])).values()];
}

interface Assignment {
  kind: "=" | "+=" | "append" | "extend" | "insert";
  offset: number;
  /** Where the value starts, or the `(` of the call. */
  at: number;
  /** Inside an `if` or another block. */
  nested: boolean;
}

/** What a module does to its variable `name`, outside functions and classes. */
function assignments(code: string, name: string): Assignment[] {
  const change = new RegExp(
    String.raw`^([ \t]*)${name}(?:[ \t]*(?::[^=\n]*)?(\+?=)(?!=)[ \t]*|\.(append|extend|insert)[ \t]*(?=\())`,
    "gm",
  );
  return [...code.matchAll(change)]
    .map((m) => ({
      kind: (m[2] ?? m[3]) as Assignment["kind"],
      offset: m.index,
      at: m.index + m[0].length,
      nested: m[1] !== "",
    }))
    .filter((c) => !c.nested || !inDefinition(code, c.offset));
}

/** Whether the line at `offset` is in the body of a function or class. */
function inDefinition(code: string, offset: number): boolean {
  const indentOf = (line: string) => line.length - line.trimStart().length;
  let indent = indentOf(code.slice(offset).split("\n", 1)[0]!);
  for (const line of code.slice(0, offset).split("\n").reverse()) {
    // A line that closes a bracket goes on with the one that opened it: `):` of a `def` over several lines.
    if (/^\s*(?:$|[)\]}])/.test(line) || indentOf(line) >= indent) continue;
    if (/^\s*(?:async\s+def|def|class)\b/.test(line)) return true;
    indent = indentOf(line);
    if (!indent) return false;
  }
  return false;
}

/** The adjacent string literals a span consists of (`"a" "b"` is one string), null for anything else. */
function literals(file: PythonFile, [a, b]: Span): Array<{ value: string | null; regex: string }> | null {
  const { code, strings, source } = file;
  const out: Array<{ value: string | null; regex: string }> = [];
  const literal = /[\s\\]*([A-Za-z]{0,2})("""|'''|"|')/y;
  let i = a;
  for (;;) {
    literal.lastIndex = i;
    const m = literal.exec(code);
    if (!m || literal.lastIndex > b) break;
    const from = literal.lastIndex;
    const to = code.indexOf(m[2]!, from);
    if (to < 0) return null;
    const written = source.text.slice(from, to);
    out.push({
      value: strings.get(from - m[2]!.length) ?? null,
      regex: /r/i.test(m[1]!) ? written : written.replace(/\\\\/g, "\\"),
    });
    i = to + m[2]!.length;
  }
  return out.length && !expression(code, [i, b]) ? out : null;
}

/** Offset of the first character of a span that is not a space or a line continuation. */
const start = (code: string, [a, b]: Span) => a + /^[\s\\]*/.exec(code.slice(a, b))![0].length;

/** The lists a top-level `a + b` or `a if … else b` may consist of. */
function operands(code: string, [a, b]: Span): Span[] {
  const out: Span[] = [];
  let from = a;
  let condition = false;
  for (let i = a; i < b; i++) {
    if ("([{".includes(code[i]!)) i = closing(code, i);
    else if (code[i] === "+" && !condition) {
      out.push([from, i]);
      from = i + 1;
    } else if (/\w/.test(code[i]!)) {
      const word = /^\w+/.exec(code.slice(i, Math.min(b, i + 80)))![0];
      if (word === "if") {
        out.push([from, i]);
        condition = true;
      } else if (word === "else") {
        from = i + word.length;
        condition = false;
      }
      i += word.length - 1;
    }
  }
  return [...out, [from, b]];
}

/** The view function or class a URL leads to, inside `as_view()` and decorators, and the module it comes from. */
function viewOf(file: PythonFile, span: Span): { module: string; handler: string } {
  const { code, imports, module } = file;
  const text = expression(code, span);
  const dotted = /([\w.]+)\.as_view\b/.exec(text)?.[1] ?? /^[\w.]+$/.exec(text)?.[0];
  if (dotted) {
    const parts = dotted.split(".");
    const bound = imports.get(parts[0]!);
    if (bound) parts.splice(0, 1, ...bound.module.split("."), ...(bound.name ? [bound.name] : []));
    const handler = parts.pop()!;
    return { module: parts.filter(Boolean).join(".") || module, handler };
  }
  const callee = /^([\w.]+)\s*\(/.exec(text);
  if (!callee) return { module, handler: "" };
  // `cache_page(60)(view)`: the last call's argument.
  const at = start(code, span);
  let open = at + callee[0].length - 1;
  for (let next = closing(code, open) + 1; code[next] === "("; next = closing(code, open) + 1) open = next;
  const view = callArgs(code, open).positional[0];
  return view ? viewOf(file, view) : viewOf(file, [at, at + callee[1]!.length]);
}

/**
 * A path the regular expression matches, its groups as `{name}` (`{var}` for an unnamed one);
 * null when it has no single form (`a|b`, `[0-9]+` outside a group).
 */
export function regexPath(regex: string): string | null {
  let out = "";
  for (let i = 0; i < regex.length;) {
    const c = regex[i]!;
    if (c === "^" || c === "$") {
      i++;
      continue;
    }
    if (c === "\\") {
      const escaped = regex[i + 1] ?? "";
      if (!/^(?:[AZbB]|\W)$/.test(escaped)) return null;
      if (/\W/.test(escaped)) out += escaped;
      i += 2;
    } else if (c === "(") {
      const end = groupEnd(regex, i);
      const group = regex.slice(i + 1, end);
      const name = /^\?P<(\w+)>/.exec(group)?.[1];
      if (name) out += `{${name}}`;
      else if (/^\?[^:]/.test(group)) return null;
      else {
        // `(page-(\d+)/)?` groups more of the path, `(\d+)` is a parameter.
        const inner = regexPath(group.replace(/^\?:/, ""));
        if (inner === null && /^\?:|\(\?P</.test(group)) return null;
        out += inner ?? "{var}";
      }
      i = end + 1;
    } else if ("|*+?[]{})".includes(c) || (c === "." && /[*+?]/.test(regex[i + 1] ?? ""))) return null;
    else {
      out += c;
      i++;
    }
    // One copy matches `?`, `*` and `+`, greedy or not.
    i += /^[?*+][?+]?/.exec(regex.slice(i, i + 2))?.[0].length ?? 0;
  }
  return out;
}

/** Index of the `)` closing the group at `open`. */
function groupEnd(regex: string, open: number): number {
  let depth = 0;
  for (let i = open; i < regex.length; i++) {
    const c = regex[i];
    if (c === "\\") i++;
    else if (c === "[") {
      // A `]` first in a class is a literal.
      i += /^\[\^?\]?/.exec(regex.slice(i, i + 3))![0].length;
      while (i < regex.length && regex[i] !== "]") i += regex[i] === "\\" ? 2 : 1;
    } else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return regex.length;
}
