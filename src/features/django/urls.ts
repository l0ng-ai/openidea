/**
 * URL names in Python code: in `reverse("shop:product")` (and `reverse_lazy`, `redirect`,
 * `resolve_url`) the name completes from the project's `urls.py` files and Go to Declaration
 * opens its `path(..., name=...)` entry.
 */
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorDocContext } from "@/editor/api";
import { invalidateNavigationProviders, type NavigationMatch } from "@/editor/navigationProviders";
import { call, commands, type Range } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { callArgs, masks, position, pyCalls, pyString, pyStringLiteral, type PyArg } from "./pyscan";

/** One argument a route takes, in the order of its path converters or regex capturing groups. */
export interface UrlArgument {
  /** Converter or group name; null for an unnamed regex group (positional only). */
  name: string | null;
  /** Regular expression the value must match, when known; null for custom converters and complex groups. */
  pattern: string | null;
  /** Optional regex group (`?` quantifier or inside an optional group) or one with a default kwarg. */
  optional: boolean;
}

/** What a named route accepts: its arguments in order and the keys of a literal `kwargs` dict. */
export interface UrlParams {
  args: UrlArgument[];
  /** Extra keyword arguments the view accepts; not required in `{% url %}`. */
  defaults: string[];
}

export interface UrlName {
  /** With its namespaces: `shop:product`, `shop:api:item`. */
  name: string;
  path: string;
  /** The name inside its quotes (0-based line, UTF-16 column). */
  range: Range;
  /** The route's arguments; null when its pattern or kwargs cannot be read statically. */
  params: UrlParams | null;
}

/** What a urls.py says: its `app_name`, its named patterns and the URL modules it includes. */
export interface UrlModule {
  path: string;
  app: string | null;
  /** With the namespaces given in this file: `ns:item` in `include(([path(…, name="item")], "ns"))`. */
  names: Array<{ name: string; range: Range; params: UrlParams | null }>;
  /**
   * `include("x.urls", namespace=…)`, `include("x.urls", "ns")`, `include(("x.urls", "app"))`.
   * `within`: the namespaces given in this file around it.
   */
  includes: Array<{ module: string; namespace: string | null; app: string | null; within?: string }>;
  /**
   * Namespace prefixes within this file where patterns were built by code: a non-literal `name=`,
   * a dynamic `include()` target, or `urlpatterns` or a pattern list that is not a plain list
   * literal. `""` is the file's top level.
   */
  open: string[];
}

/** A pattern list of the file and the `include()` calls that take it. */
interface PatternList {
  from: number;
  to: number;
  uses: Array<{ at: number; spaces: string[] }>;
  /** Also used outside those calls: its names count without their namespaces too. */
  bare: boolean;
  /** Contains or gains patterns not read from its literal (`*` unpacking, a comprehension, `append()`…). */
  open: boolean;
}

/** The namespaces of an include: `""` for none. */
const namespaces = (namespace: string | null, app: string | null) => [
  ...new Set([namespace || app || "", app || namespace || ""]),
];

const joined = (...parts: Array<string | null | undefined>) => parts.filter(Boolean).join(":");

/**
 * The namespaces each node is reached under from `tops`, shortest ways first. At most 20 a node:
 * lists and modules that include each other have too many.
 */
function spread<T>(tops: Array<[T, string]>, below: Map<T, Array<{ to: T; space: string }>>): Map<T, Set<string>> {
  const ways = new Map<T, Set<string>>();
  const queue: Array<{ node: T; way: string; seen: T[] }> = [];
  const add = (node: T, way: string, seen: T[]) => {
    const known = ways.get(node) ?? new Set();
    if (known.size >= 20 || known.has(way)) return;
    ways.set(node, known.add(way));
    queue.push({ node, way, seen: [...seen, node] });
  };
  for (const [node, way] of tops) add(node, way, []);
  for (const { node, way, seen } of queue)
    for (const { to, space } of below.get(node) ?? []) if (!seen.includes(to)) add(to, joined(way, space), seen);
  return ways;
}

/** Up to the name: `reverse(`, `reverse(viewname=`, `redirect(to=`. */
const CALL = /\b(?:(?:reverse|reverse_lazy)\(\s*(?:viewname\s*=\s*)?|(?:redirect|resolve_url)\(\s*(?:to\s*=\s*)?)$/;

/** Offset of the `close` bracket closing the one at `open` in the masked source, else -1. */
function bracketEnd(bare: string, open: number, close = "]"): number {
  let depth = 0;
  for (let i = open; i < bare.length; i++) {
    const c = bare[i];
    if (c === "[" || c === "(" || c === "{") depth++;
    else if (c === "]" || c === ")" || c === "}") {
      depth--;
      if (depth === 0) return c === close ? i : -1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/**
 * Whether only whitespace follows the list literal at `from` up to `limit` (the end of its
 * argument), or, without `limit`, nothing but `+ static(…)` up to the end of its logical line.
 */
function listOnly(bare: string, from: number, limit?: number): boolean {
  const end = bracketEnd(bare, from);
  if (end < 0 || (limit !== undefined && end >= limit)) return false;
  let i = end + 1;
  if (limit !== undefined) {
    for (; i < limit; i++) if (!/\s/.test(bare[i]!)) return false;
    return true;
  }
  return onlyStaticFiles(bare, i);
}

const LINE_GAP = String.raw`(?:[ \t\r]|\\\r?\n)*`;
/** `static(…)` and `staticfiles_urlpatterns()`: their patterns have no names. */
const STATIC_FILES = new RegExp(`${LINE_GAP}(?:[\\w.]+\\.)?(?:static|staticfiles_urlpatterns)[ \\t]*\\(`, "y");
const PLUS = new RegExp(`${LINE_GAP}\\+`, "y");
const LINE_END = new RegExp(`${LINE_GAP}(?:\\n|$)`, "y");

/** Offset after the match of the sticky `pattern` at `at`, else -1. */
function matchEnd(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : -1;
}

/** Whether the logical line goes on from `at` with nothing but `+ static(…)`. */
function onlyStaticFiles(bare: string, at: number): boolean {
  for (;;) {
    if (matchEnd(LINE_END, bare, at) >= 0) return true;
    const plus = matchEnd(PLUS, bare, at);
    const end = plus < 0 ? -1 : staticFilesEnd(bare, plus);
    if (end < 0) return false;
    at = end;
  }
}

/** Offset after the `static(…)` call at `at`, else -1. */
function staticFilesEnd(bare: string, at: number): number {
  const open = matchEnd(STATIC_FILES, bare, at) - 1;
  const end = open < 0 ? -1 : bracketEnd(bare, open, ")");
  return end < 0 ? -1 : end + 1;
}

/** A call the names are read from: any other (`crud_urls("item")`, `htmx_path(…)`) may define names of its own. */
const ROUTE = /^(?:path|re_path|url)\s*\(/;

/** A list literal of route calls and nothing else: no `*` unpacking, comprehension or other calls inside. */
function plainList(code: string, bare: string, from: number, limit?: number): boolean {
  if (bare[from] !== "[" || !listOnly(bare, from, limit)) return false;
  return callArgs(code, bare, from).every(
    (arg) => ROUTE.test(arg.value) && !/\bfor\b/.test(bare.slice(arg.from, arg.from + arg.value.length)),
  );
}

/** Whether code calls a method on the list variable, assigns into it, or uses an augmented assignment. */
function mutatesList(bare: string, variable: string): boolean {
  const token = String.raw`(?:^|[^\w.])${variable}`;
  return (
    new RegExp(`${token}\\s*\\.\\s*\\w+\\s*\\(`).test(bare) ||
    new RegExp(`${token}\\s*\\[[^\\]\\n]*\\]\\s*=(?!=)`).test(bare) ||
    new RegExp(`${token}\\s*[*/%|&^@-]=(?!=)`).test(bare)
  );
}

const IDENTIFIER = /^[A-Za-z_]\w*$/;

/** Django's built-in path converters (`django.urls.converters`). */
const CONVERTER_PATTERNS: Record<string, string> = {
  str: "[^/]+",
  int: "[0-9]+",
  slug: "[-a-zA-Z0-9_]+",
  uuid: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",
  path: ".+",
};

/** Arguments of a `path()` route from its converters: `<int:pk>`, `<slug>`, `<custom:value>`. */
function pathArguments(route: string): UrlArgument[] | null {
  const args: UrlArgument[] = [];
  for (let i = 0; i < route.length;) {
    const open = route.indexOf("<", i);
    const closeBefore = route.indexOf(">", i);
    if (open < 0) return closeBefore < 0 ? args : null;
    if (closeBefore >= 0 && closeBefore < open) return null;
    const close = route.indexOf(">", open + 1);
    if (close < 0) return null;
    const tag = route.slice(open + 1, close);
    if (tag.includes("<")) return null;
    const colon = tag.indexOf(":");
    const converter = colon < 0 ? "str" : tag.slice(0, colon);
    const name = colon < 0 ? tag : tag.slice(colon + 1);
    if (!IDENTIFIER.test(converter) || !IDENTIFIER.test(name)) return null;
    args.push({ name, pattern: CONVERTER_PATTERNS[converter] ?? null, optional: false });
    i = close + 1;
  }
  if (new Set(args.map((arg) => arg.name)).size !== args.length) return null;
  return args;
}

/** Top-level comma-separated entries of a Python dict literal's contents, else null (unclosed quotes or brackets). */
function dictEntries(inner: string): string[] | null {
  const entries: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "[" || c === "(" || c === "{") depth++;
    else if (c === "]" || c === ")" || c === "}") {
      if (--depth < 0) return null;
    } else if (c === "," && depth === 0) {
      entries.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || depth !== 0) return null;
  entries.push(inner.slice(start));
  return entries;
}

/** The literal string keys of a Python dict literal (`{"a": 1, "b": x}`), else null. */
function dictKeys(value: string): string[] | null {
  const s = value.trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  const entries = dictEntries(s.slice(1, -1));
  if (!entries) return null;
  const keys: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    let colon = -1;
    let quote: string | null = null;
    let depth = 0;
    for (let i = 0; i < entry.length; i++) {
      const c = entry[i]!;
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === "[" || c === "(" || c === "{") depth++;
      else if (c === "]" || c === ")" || c === "}") depth--;
      else if (c === ":" && depth === 0) {
        colon = i;
        break;
      }
    }
    if (colon < 0) return null;
    const key = pyStringLiteral(entry.slice(0, colon));
    if (key === null) return null;
    keys.push(key);
  }
  return keys;
}

/** Whether the quantifier after a group in `pattern` at `at` allows the group to match nothing. */
function optionalQuantifier(pattern: string, at: number): boolean {
  const c = pattern[at];
  if (c === "?" || c === "*") return true;
  if (c === "{") {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(at));
    return m?.[1] === "0";
  }
  return false;
}

interface RegexGroup {
  parent: number | null;
  optional: boolean;
  /** Inline regex flags whose matching semantics are not carried into the group's pattern. */
  flagged: boolean;
}

/**
 * Arguments of a `re_path()` / `url()` regex: its capturing groups (named or not), in order.
 * Null when the regex uses a construct whose groups are not read statically.
 */
function regexArguments(pattern: string): UrlArgument[] | null {
  const groups: RegexGroup[] = [];
  const args: UrlArgument[] = [];
  const argumentNodes: number[] = [];
  const names = new Set<string>();
  const open: Array<{ node: number; content: number; argument: number | null }> = [];
  const push = (name: string | null, content: number, capturing: boolean, flagged = false) => {
    const node = groups.length;
    groups.push({ parent: open.at(-1)?.node ?? null, optional: false, flagged });
    let argument: number | null = null;
    if (capturing) {
      argument = args.length;
      args.push({ name, pattern: null, optional: false });
      argumentNodes.push(node);
    }
    open.push({ node, content, argument });
  };
  let globalFlags = false;
  const withinFlags = (node: number | null): boolean => {
    for (let n = node; n !== null; n = groups[n]!.parent) if (groups[n]!.flagged) return true;
    return false;
  };
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i]!;
    if (c === "\\") {
      if (i + 1 >= pattern.length) return null;
      i += 2;
      continue;
    }
    if (c === "[") {
      i++;
      if (pattern[i] === "^") i++;
      if (pattern[i] === "]") i++;
      while (i < pattern.length && pattern[i] !== "]") i += pattern[i] === "\\" ? 2 : 1;
      if (i >= pattern.length) return null;
      i++;
      continue;
    }
    if (c === "(") {
      if (pattern.startsWith("(?P<", i)) {
        const gt = pattern.indexOf(">", i + 4);
        if (gt < 0) return null;
        const name = pattern.slice(i + 4, gt);
        if (!IDENTIFIER.test(name) || names.has(name)) return null;
        names.add(name);
        push(name, gt + 1, true);
        i = gt + 1;
        continue;
      }
      if (pattern.startsWith("(?P=", i)) {
        const close = pattern.indexOf(")", i + 4);
        if (close < 0) return null;
        i = close + 1;
        continue;
      }
      if (pattern.startsWith("(?#", i)) {
        let j = i + 3;
        while (j < pattern.length && pattern[j] !== ")") j += pattern[j] === "\\" ? 2 : 1;
        if (j >= pattern.length) return null;
        i = j + 1;
        continue;
      }
      if (pattern[i + 1] === "?") {
        const rest = pattern.slice(i + 2);
        const flags = /^([aiLmsux-]+)([:)])/.exec(rest);
        if (flags) {
          if (flags[1]!.includes("x")) return null;
          const end = i + 2 + flags[0].length;
          if (flags[2] === ":") push(null, end, false, true);
          else globalFlags = true;
          i = end;
          continue;
        }
        if (rest.startsWith(":") || rest.startsWith("=") || rest.startsWith("!")) {
          push(null, i + 3, false);
          i += 3;
          continue;
        }
        if (rest.startsWith("<=") || rest.startsWith("<!")) {
          push(null, i + 4, false);
          i += 4;
          continue;
        }
        return null;
      }
      push(null, i + 1, true);
      i++;
      continue;
    }
    if (c === ")") {
      const entry = open.pop();
      if (!entry) return null;
      if (optionalQuantifier(pattern, i + 1)) groups[entry.node]!.optional = true;
      if (entry.argument !== null)
        args[entry.argument]!.pattern = globalFlags || withinFlags(entry.node) ? null : pattern.slice(entry.content, i);
      i++;
      continue;
    }
    i++;
  }
  if (open.length) return null;
  if (globalFlags) for (const arg of args) arg.pattern = null;
  for (const [index, node] of argumentNodes.entries()) {
    let optional = false;
    for (let n: number | null = node; n !== null; n = groups[n]!.parent) optional ||= groups[n]!.optional;
    args[index]!.optional = optional;
  }
  return args;
}

/** The arguments of a route call, or null when its route or kwargs are not static. */
function routeParams(
  name: string,
  route: PyArg | undefined,
  kwargs: PyArg | undefined,
  unknownKwargs: boolean,
): UrlParams | null {
  if (!route || unknownKwargs) return null;
  const pattern = pyStringLiteral(route.value);
  if (pattern === null) return null;
  let defaults: string[];
  if (!kwargs || kwargs.value.trim() === "None") defaults = [];
  else {
    const keys = dictKeys(kwargs.value);
    if (!keys) return null;
    defaults = keys;
  }
  const args = name === "path" ? pathArguments(pattern) : regexArguments(pattern);
  if (!args) return null;
  for (const arg of args) if (arg.name !== null && defaults.includes(arg.name)) arg.optional = true;
  return { args, defaults };
}

export function parseUrls(path: string, text: string): UrlModule {
  const { code, bare } = masks(text);
  const app = /^app_name\s*(?::[^=\n]+)?=\s*["']([^"'\n]+)["']/m.exec(code)?.[1] ?? null;
  const names: UrlModule["names"] = [];
  const includes: UrlModule["includes"] = [];
  const open: UrlModule["open"] = [];
  const lists: PatternList[] = [];
  const variables = new Map<string, PatternList["uses"]>();
  const found: Array<{ at: number; add: (within: string) => void }> = [];
  const openAt = (spaces: readonly string[]) => (within: string) => {
    for (const space of spaces) open.push(joined(within, space));
  };
  for (const c of pyCalls(text, ["path", "re_path", "url", "include"])) {
    // `*args` may stand for any number of arguments: positions from it on are unknown.
    const star = c.args.findIndex((a) => !a.key && a.value.startsWith("*"));
    const param = (key: string, index: number) =>
      c.args.find((a) => a.key === key) ?? c.args.find((a, i) => !a.key && i === index && (star < 0 || i < star));
    if (c.name === "include") {
      const first = c.args[0];
      const nsArg = param("namespace", 1);
      const namespace = nsArg ? pyString(nsArg.value) : null;
      if (!first || first.key) {
        // `include(*args)`, `include(arg=…)`: what it includes is not known.
        found.push({ at: c.from, add: openAt(namespaces(namespace, null)) });
        continue;
      }
      const tuple = first.value.startsWith("(") ? callArgs(code, bare, first.from) : null;
      const target = tuple ? tuple[0] : first;
      if (!target) continue;
      const app = tuple?.[1] ? pyString(tuple[1].value) : null;
      const spaces = namespaces(namespace, app);
      const module = pyString(target.value);
      if (module !== null)
        found.push({
          at: c.from,
          add: (within) => includes.push({ module, namespace, app, ...(within && { within }) }),
        });
      else if (target.value.startsWith("[")) {
        const from = target.from;
        const list: PatternList = {
          from,
          to: target.from + target.value.length,
          uses: [{ at: c.from, spaces }],
          bare: false,
          open: false,
        };
        if (!plainList(code, bare, from, target.from + target.value.length)) list.open = true;
        lists.push(list);
      } else if (/^[^\W\d]\w*$/.test(target.value))
        variables.set(target.value, [...(variables.get(target.value) ?? []), { at: c.from, spaces }]);
      else found.push({ at: c.from, add: openAt(spaces) });
      continue;
    }
    // `path(route, view, kwargs=None, name=None)`
    const arg = param("name", 3);
    const name = arg ? pyString(arg.value) : null;
    if (name !== null) {
      if (!name) continue;
      const from = arg!.from + arg!.value.search(/["']/) + 1;
      const start = position(text, from);
      const range = { start, end: { line: start.line, col: start.col + name.length } };
      const route = param(c.name === "url" ? "regex" : "route", 0);
      const kwargs = param("kwargs", 2);
      const params = routeParams(c.name, route, kwargs, star >= 0 && star <= 2 && !kwargs);
      found.push({ at: c.from, add: (within) => names.push({ name: joined(within, name), range, params }) });
      continue;
    }
    // A non-literal name, or arguments after `*args` that may name the pattern.
    if (arg || star >= 0) found.push({ at: c.from, add: (within) => open.push(within) });
  }
  // Only a list assigned once at the margin and included from such an assignment: elsewhere (functions,
  // branches, a variable used again) it is not certain which list an include takes.
  const assigning = (at: number) =>
    /^\w+\s*(?::[^=]+)?\+?=/.test(
      bare
        .slice(0, at)
        .match(/^[^\s)\]}].*/gm)
        ?.at(-1) ?? "",
    );
  for (const [variable, uses] of variables) {
    // `api_patterns = [`, `api_patterns: list = [`, `api_patterns += [`
    const head = new RegExp(`^([ \\t]*)${variable}[ \\t]*(?::[^=\\n]+)?(\\+?)=(?!=)[ \\t]*(\\[?)`, "gm");
    const assigned = [...bare.matchAll(head)];
    const mentions = [...bare.matchAll(new RegExp(`(?:^|[^\\w.])${variable}(?!\\w)`, "g"))].length;
    const elsewhere = variable === "urlpatterns" || mentions > assigned.length + uses.length;
    const tracked =
      assigned.filter((m) => !m[2]).length === 1 &&
      !assigned.some((m) => m[1] || !m[3]) &&
      uses.every((use) => assigning(use.at));
    if (!tracked) {
      // The include takes an unknown pattern list: names may lie under the namespaces it is included with.
      for (const use of uses) found.push({ at: use.at, add: openAt(use.spaces) });
      if (elsewhere && assigned[0]) found.push({ at: assigned[0].index!, add: (within) => open.push(within) });
      continue;
    }
    const pushed: PatternList[] = [];
    let dynamic = mutatesList(bare, variable);
    for (const m of assigned) {
      const from = m.index! + m[0].length - 1;
      if (!plainList(code, bare, from)) dynamic = true;
      const last = callArgs(code, bare, from).at(-1);
      if (last) {
        const list: PatternList = { from, to: last.from + last.value.length, uses, bare: elsewhere, open: false };
        lists.push(list);
        pushed.push(list);
      }
    }
    if (dynamic) {
      if (pushed.length) for (const list of pushed) list.open = true;
      else {
        for (const use of uses) found.push({ at: use.at, add: openAt(use.spaces) });
        if (elsewhere && assigned[0]) found.push({ at: assigned[0].index!, add: (within) => open.push(within) });
      }
    }
  }
  // `urlpatterns` itself: every assignment must be a plain list literal, and nothing may build on it.
  if (/(?:^|[^\w.])urlpatterns(?!\w)/.test(bare)) {
    const urlHead = /^([ \t]*)urlpatterns[ \t]*(?::[^=\n]+)?(\+?)=(?!=)[ \t]*(\[?)/gm;
    const assigned = [...bare.matchAll(urlHead)];
    const dynamic =
      !assigned.some((m) => !m[2]) ||
      assigned.some((m) => {
        const from = m.index! + m[0].length;
        if (m[3]) return !plainList(code, bare, from - 1);
        const end = staticFilesEnd(bare, from);
        return end < 0 || !onlyStaticFiles(bare, end);
      }) ||
      mutatesList(bare, "urlpatterns");
    if (dynamic) open.push("");
  }
  const listAt = (at: number) =>
    lists
      .filter((l) => l.from < at && at < l.to)
      .reduce<PatternList | null>((a, b) => (a && a.from > b.from ? a : b), null);
  const below = new Map<PatternList | null, Array<{ to: PatternList | null; space: string }>>();
  for (const to of lists)
    for (const { at, spaces } of to.uses) {
      const from = listAt(at);
      below.set(from, [...(below.get(from) ?? []), ...spaces.map((space) => ({ to, space }))]);
    }
  const tops = [null, ...lists.filter((l) => l.bare)].map((l): [PatternList | null, string] => [l, ""]);
  const ways = spread(tops, below);
  const withinOf = (list: PatternList | null) => ways.get(list) ?? [""];
  for (const { at, add } of found) for (const within of withinOf(listAt(at))) add(within);
  for (const list of lists) if (list.open) for (const within of withinOf(list)) open.push(within);
  return { path, app, names, includes, open };
}

interface UrlResolution {
  names: UrlName[];
  openNamespaces: string[];
  openBare: boolean;
}

/**
 * Full URL names: a module's names under the namespaces of the includes that reach it, nested
 * (`shop:api:item`). An include's namespace is its instance namespace (`namespace=`) or the
 * application namespace (the tuple's, else the included module's `app_name`); `reverse` takes
 * either. A module no other one includes keeps its own `app_name`. `manageDirs`: the folders with a
 * manage.py, which Python imports from. `openNamespaces` and `openBare` hold where unread names
 * may exist: an include of a module outside the project and a dynamic `name=` or `include()`.
 */
function resolveUrls(modules: readonly UrlModule[], manageDirs: readonly string[] = []): UrlResolution {
  // `api.urls` may match several files (`api/urls.py`, `shop/api/urls.py`): the one imported is in the
  // folder of the including file's manage.py. Without one there, the first.
  const byModule = (dotted: string, from: UrlModule) => {
    const tail = `/${dotted.replace(/\./g, "/")}.py`;
    const found = modules.filter((m) => m.path.endsWith(tail));
    const roots = manageDirs.filter((d) => from.path.startsWith(`${d}/`)).sort((a, b) => b.length - a.length);
    for (const root of roots) {
      const module = found.find((m) => m.path === root + tail);
      if (module && module !== from) return module;
    }
    return found[0] && found[0] !== from ? found[0] : null;
  };
  const included = new Set<UrlModule>();
  const below = new Map<UrlModule, Array<{ to: UrlModule; space: string }>>();
  for (const m of modules)
    for (const inc of m.includes) {
      const to = byModule(inc.module, m);
      if (!to) continue;
      included.add(to);
      const spaces = namespaces(inc.namespace, inc.app ?? to.app).map((s) => ({ to, space: joined(inc.within, s) }));
      below.set(m, [...(below.get(m) ?? []), ...spaces]);
    }
  const tops = modules.filter((m) => !included.has(m)).map((m): [UrlModule, string] => [m, m.app ?? ""]);
  const ways = spread(tops, below);
  const moduleWays = (m: UrlModule) => ways.get(m) ?? [m.app ?? ""];
  const out = new Map<string, UrlName>();
  for (const m of modules)
    for (const way of moduleWays(m))
      for (const { name, range, params } of m.names) {
        const full = joined(way, name);
        out.set(`${full}\0${m.path}\0${range.start.line}`, { name: full, path: m.path, range, params });
      }
  const opened = new Set<string>();
  let openBare = false;
  const openWithin = (m: UrlModule, within: string) => {
    for (const way of moduleWays(m)) {
      const full = joined(way, within);
      if (full) opened.add(full);
      else openBare = true;
    }
  };
  for (const m of modules) {
    for (const inc of m.includes) {
      if (byModule(inc.module, m)) continue;
      // A module outside the project (`django.contrib.auth.urls`, `admin.site.urls`): its names may
      // appear under the namespaces the include gives it, else at the enclosing level.
      for (const space of namespaces(inc.namespace, inc.app)) openWithin(m, joined(inc.within, space));
    }
    for (const within of m.open) openWithin(m, within);
  }
  return { names: [...out.values()], openNamespaces: [...opened].sort(), openBare };
}

/** All URL names of the project and what may have been left unread. */
export interface UrlIndex {
  names: UrlName[];
  /** Namespace prefixes (`shop`, `shop:api`) where an unread or dynamic configuration may define names. */
  openNamespaces: string[];
  /** Whether names without a namespace may be defined beyond those read. */
  openBare: boolean;
  /** A URL file could not be read: names under any namespace may be missing. */
  readFailed: boolean;
  /** Whether `names` is every URL name: nothing is open and no read failed. */
  complete: boolean;
}

/**
 * Resolves URL names and tracks the places where the static reading cannot prove which names exist.
 * `manageDirs`: the folders with a manage.py. `readFailed`: a URL file could not be read.
 */
export function resolveUrlIndex(
  modules: readonly UrlModule[],
  manageDirs: readonly string[] = [],
  readFailed = false,
): UrlIndex {
  const { names, openNamespaces, openBare } = resolveUrls(modules, manageDirs);
  return {
    names,
    openNamespaces,
    openBare,
    readFailed,
    complete: !readFailed && !openBare && !openNamespaces.length,
  };
}

export function resolveUrlNames(modules: readonly UrlModule[], manageDirs: readonly string[] = []): UrlName[] {
  return resolveUrls(modules, manageDirs).names;
}

/**
 * The URL name string under `offset`, when it is the first argument of `reverse(` and the like
 * (the call may start on an earlier line of `text`).
 */
export function urlNameAt(text: string, offset: number): { name: string; from: number; to: number } | null {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  const end = text.indexOf("\n", offset);
  const line = text.slice(start, end < 0 ? text.length : end);
  for (const m of line.matchAll(/(["'])([\w:.-]*)\1/g)) {
    const from = start + m.index + 1;
    const to = from + m[2]!.length;
    if (offset >= from && offset <= to && CALL.test(text.slice(Math.max(0, from - 201), from - 1)))
      return { name: m[2]!, from, to };
  }
  return null;
}

const folder = (path: string) => path.slice(0, path.lastIndexOf("/"));

let cache: Promise<UrlIndex> | null = null;
/** Whether names were read since they were last forgotten: navigation answered from them. */
let used = false;
const forgotten = new Set<() => void>();

/** Calls `listener` whenever the URL names are forgotten (a URL file changed, indexing ended, the project switched). */
export function onUrlNamesForgotten(listener: () => void): () => void {
  forgotten.add(listener);
  return () => forgotten.delete(listener);
}

/** URL names of the project's own urls.py files and whether anything there could not be read. */
export function projectUrlIndex(): Promise<UrlIndex> {
  used = true;
  const read = (cache ??= (async () => {
    const [urls, manage, ...beside] = await Promise.all(
      ["urls.py", "manage.py", "wsgi.py", "asgi.py", "settings.py"].map((n) => call(commands.findFilesNamed(n))),
    );
    const manageDirs = manage!.map((p) => folder(String(p)));
    const paths = urls!.map(String).filter((p) => !/\/(?:site-packages|node_modules|\.venv|venv)\//.test(p));
    const texts = await Promise.all(
      paths.map((p) =>
        call(commands.fsReadText(p)).then(
          (text) => (typeof text === "string" ? text : null),
          () => null,
        ),
      ),
    );
    const readFailed = texts.some((text) => text === null);
    const index = resolveUrlIndex(
      paths.map((p, i) => parseUrls(p, texts[i] ?? "")),
      manageDirs,
      readFailed,
    );
    // A root URLconf in a file of another name (`urls/__init__.py`, `routes.py`) is not read, nor what it includes.
    const siteDirs = new Set(beside.flat().map((p) => folder(String(p))));
    const roots = paths.map(folder).filter((dir) => siteDirs.has(dir));
    const rootsRead =
      roots.length > 0 && manageDirs.every((dir) => roots.some((r) => r === dir || r.startsWith(`${dir}/`)));
    return rootsRead ? index : { ...index, openBare: true, complete: false };
  })().catch((): UrlIndex => ({
    names: [],
    openNamespaces: [],
    openBare: false,
    readFailed: true,
    complete: false,
  })));
  // Nothing found (the index may still be building): ask again next time.
  void read.then((index) => !index.names.length && cache === read && (cache = null));
  return read;
}

/** Every URL name of the project's own urls.py files (read once, until one changes or indexing ends). */
export function projectUrlNames(): Promise<UrlName[]> {
  return projectUrlIndex().then((index) => index.names);
}

/** Drops the names read, and what navigation remembers of them (if it was answered from them). */
export function forgetUrlNames() {
  cache = null;
  for (const listener of [...forgotten]) listener();
  if (!used) return;
  used = false;
  invalidateNavigationProviders();
}

/** `text`: the document from `base` on, around `offset` (with the lines before it, for a call that starts there). */
export async function urlNavigation(text: string, base: number, offset: number): Promise<NavigationMatch | null> {
  const at = urlNameAt(text, offset - base);
  if (!at?.name) return null;
  const names = (await projectUrlNames()).filter((u) => u.name === at.name);
  if (!names.length) return null;
  const targets = names.map(({ path, range, name }) => ({ path, range, name }));
  return { from: base + at.from, to: base + at.to, targets };
}

function where(path: string): string {
  const root = useProject.getState().project?.root;
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

export async function urlCompletion(ctx: CompletionContext): Promise<CompletionResult | null> {
  const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - 200), ctx.pos);
  const m = /(["'])([\w:.-]*)$/.exec(before);
  if (!m || !CALL.test(before.slice(0, m.index))) return null;
  const names = await projectUrlNames();
  if (ctx.aborted || !names.length) return null;
  return {
    from: ctx.pos - m[2]!.length,
    validFor: /^[\w:.-]*$/,
    // Above what the language server offers in the string (parameter names).
    options: names.map((u) => ({ label: u.name, type: "constant", typeText: where(u.path), boost: 50 })),
  };
}

export function urlCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "python" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: urlCompletion }])
    : [];
}
