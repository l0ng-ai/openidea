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
import { callArgs, masks, position, pyCalls, pyString } from "./pyscan";

export interface UrlName {
  /** With its namespaces: `shop:product`, `shop:api:item`. */
  name: string;
  path: string;
  /** The name inside its quotes (0-based line, UTF-16 column). */
  range: Range;
}

/** What a urls.py says: its `app_name`, its named patterns and the URL modules it includes. */
export interface UrlModule {
  path: string;
  app: string | null;
  /** With the namespaces given in this file: `ns:item` in `include(([path(…, name="item")], "ns"))`. */
  names: Array<{ name: string; range: Range }>;
  /**
   * `include("x.urls", namespace=…)`, `include("x.urls", "ns")`, `include(("x.urls", "app"))`.
   * `within`: the namespaces given in this file around it.
   */
  includes: Array<{ module: string; namespace: string | null; app: string | null; within?: string }>;
}

/** A pattern list of the file and the `include()` calls that take it. */
interface PatternList {
  from: number;
  to: number;
  uses: Array<{ at: number; spaces: string[] }>;
  /** Also used outside those calls: its names count without their namespaces too. */
  bare: boolean;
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

export function parseUrls(path: string, text: string): UrlModule {
  const { code, bare } = masks(text);
  const app = /^app_name\s*(?::[^=\n]+)?=\s*["']([^"'\n]+)["']/m.exec(code)?.[1] ?? null;
  const names: UrlModule["names"] = [];
  const includes: UrlModule["includes"] = [];
  const lists: PatternList[] = [];
  const variables = new Map<string, PatternList["uses"]>();
  const found: Array<{ at: number; add: (within: string) => void }> = [];
  for (const c of pyCalls(text, ["path", "re_path", "url", "include"])) {
    // `*args` may stand for any number of arguments: positions from it on are unknown.
    const star = c.args.findIndex((a) => !a.key && a.value.startsWith("*"));
    const param = (key: string, index: number) =>
      c.args.find((a) => a.key === key) ?? c.args.find((a, i) => !a.key && i === index && (star < 0 || i < star));
    if (c.name === "include") {
      const first = c.args[0];
      if (!first || first.key) continue;
      const tuple = first.value.startsWith("(") ? callArgs(code, bare, first.from) : null;
      const target = tuple ? tuple[0] : first;
      if (!target) continue;
      const ns = param("namespace", 1);
      const namespace = ns ? pyString(ns.value) : null;
      const app = tuple?.[1] ? pyString(tuple[1].value) : null;
      const module = pyString(target.value);
      const use = { at: c.from, spaces: namespaces(namespace, app) };
      if (module)
        found.push({
          at: c.from,
          add: (within) => includes.push({ module, namespace, app, ...(within && { within }) }),
        });
      else if (target.value.startsWith("["))
        lists.push({ from: target.from, to: target.from + target.value.length, uses: [use], bare: false });
      else if (/^[^\W\d]\w*$/.test(target.value))
        variables.set(target.value, [...(variables.get(target.value) ?? []), use]);
      continue;
    }
    // `path(route, view, kwargs=None, name=None)`
    const arg = param("name", 3);
    const name = arg && pyString(arg.value);
    if (!arg || !name) continue;
    const from = arg.from + arg.value.search(/["']/) + 1;
    const start = position(text, from);
    const range = { start, end: { line: start.line, col: start.col + name.length } };
    found.push({ at: c.from, add: (within) => names.push({ name: joined(within, name), range }) });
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
    if (assigned.filter((m) => !m[2]).length !== 1 || assigned.some((m) => m[1] || !m[3])) continue;
    if (!uses.every((use) => assigning(use.at))) continue;
    const mentions = [...bare.matchAll(new RegExp(`(?:^|[^\\w.])${variable}(?!\\w)`, "g"))].length;
    const elsewhere = variable === "urlpatterns" || mentions > assigned.length + uses.length;
    for (const m of assigned) {
      const from = m.index + m[0].length - 1;
      const last = callArgs(code, bare, from).at(-1);
      if (last) lists.push({ from, to: last.from + last.value.length, uses, bare: elsewhere });
    }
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
  for (const { at, add } of found) (ways.get(listAt(at)) ?? [""]).forEach(add);
  return { path, app, names, includes };
}

/**
 * Full URL names: a module's names under the namespaces of the includes that reach it, nested
 * (`shop:api:item`). An include's namespace is its instance namespace (`namespace=`) or the
 * application namespace (the tuple's, else the included module's `app_name`); `reverse` takes
 * either. A module no other one includes keeps its own `app_name`. `manageDirs`: the folders with a
 * manage.py, which Python imports from.
 */
export function resolveUrlNames(modules: readonly UrlModule[], manageDirs: readonly string[] = []): UrlName[] {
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
  const out = new Map<string, UrlName>();
  for (const m of modules)
    for (const way of ways.get(m) ?? [m.app ?? ""])
      for (const { name, range } of m.names) {
        const full = joined(way, name);
        out.set(`${full}\0${m.path}\0${range.start.line}`, { name: full, path: m.path, range });
      }
  return [...out.values()];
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

let cache: Promise<UrlName[]> | null = null;
/** Whether names were read since they were last forgotten: navigation answered from them. */
let used = false;

/** Every URL name of the project's own urls.py files (read once, until one changes or indexing ends). */
export function projectUrlNames(): Promise<UrlName[]> {
  used = true;
  const read = (cache ??= (async () => {
    const [urls, manage] = await Promise.all(["urls.py", "manage.py"].map((n) => call(commands.findFilesNamed(n))));
    const manageDirs = manage!.map((p) => String(p).slice(0, -"/manage.py".length));
    const paths = urls!.map(String).filter((p) => !/\/(?:site-packages|node_modules|\.venv|venv)\//.test(p));
    const texts = await Promise.all(paths.map((p) => call(commands.fsReadText(p)).catch(() => "")));
    return resolveUrlNames(
      paths.map((p, i) => parseUrls(p, texts[i]!)),
      manageDirs,
    );
  })().catch(() => []));
  // Nothing found (the index may still be building): ask again next time.
  void read.then((names) => !names.length && cache === read && (cache = null));
  return read;
}

/** Drops the names read, and what navigation remembers of them (if it was answered from them). */
export function forgetUrlNames() {
  cache = null;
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
