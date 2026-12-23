/**
 * Laravel and Symfony routes read from a project's sources: Laravel's `Route::get(…)` calls
 * with the prefixes and controllers of the groups around them, Symfony's `#[Route]`
 * attributes (and `@Route` annotations) on controllers and their methods, and the routes of
 * Symfony's `config/routes*.yaml`. A text scan, not a PHP parser: comments are blanked first
 * and strings are skipped as wholes, so brackets and keywords inside them don't count. A
 * route whose path is only known at runtime (a variable, a concatenation) is left out rather
 * than shown under a wrong URL, and so is a prefix another file adds (a `Route::prefix()` in
 * a service provider, a YAML `resource:` import), except Laravel's `/api` for `routes/api.php`.
 */

export interface PhpSource {
  /** Absolute path. */
  path: string;
  /** Path relative to its project folder, `/`-separated. */
  rel: string;
  text: string;
}

export interface PhpRoute {
  framework: "Laravel" | "Symfony";
  /** `GET`, `POST`, …; `*` for any. */
  method: string;
  /** The full path, path parameters as `{name}`. */
  url: string;
  /** The controller class, without its namespace; empty for a closure. */
  controller: string;
  /** The controller's method; empty for a closure. */
  handler: string;
  path: string;
  rel: string;
  /** 0-based line and UTF-16 column of the declaration. */
  line: number;
  col: number;
}

/** The words the backend picks route sources by: a file with none of them declares no route. */
export const mentionsRoutes = (text: string) =>
  text.includes("Route::") || text.includes("#[Route") || text.includes("@Route") || text.includes("controller:");

export function parsePhpRoutes(source: PhpSource): PhpRoute[] {
  if (/\.ya?ml$/i.test(source.rel)) return isSymfonyRouteFile(source.rel) ? yamlRoutes(source) : [];
  const code = blankComments(source.text);
  return [...laravelRoutes(source, code), ...attributeRoutes(source, code), ...annotationRoutes(source, code)];
}

// ------------------------------------------------------------------ the text

/** `text` with its comments as spaces (offsets kept); `#[` starts an attribute, not a comment. */
function blankComments(text: string): string {
  let out = "";
  let i = 0;
  const blank = (to: number) => {
    out += text.slice(i, to).replace(/[^\n]/g, " ");
    i = to;
  };
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (ch === "'" || ch === '"') {
      const end = stringEnd(text, i);
      out += text.slice(i, end);
      i = end;
    } else if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      blank(end < 0 ? text.length : end + 2);
    } else if ((ch === "/" && next === "/") || (ch === "#" && next !== "[")) {
      const end = text.indexOf("\n", i);
      blank(end < 0 ? text.length : end);
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/** `code` with the text of its strings as spaces (offsets kept): where to look for keywords. */
function blankStrings(code: string): string {
  let out = "";
  for (let i = 0; i < code.length;) {
    const ch = code[i]!;
    if (ch === "'" || ch === '"') {
      const end = stringEnd(code, i);
      out += ch + code.slice(i + 1, end).replace(/[^\n]/g, " ");
      i = end;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/** The offset after the string that starts at `at`. */
function stringEnd(text: string, at: number): number {
  const quote = text[at];
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i + 1;
  }
  return text.length;
}

const CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

/** The offset of the bracket closing the one at `open`; -1 when it is never closed. */
function closing(code: string, open: number): number {
  const stack: string[] = [];
  for (let i = open; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "'" || ch === '"') i = stringEnd(code, i) - 1;
    else if (CLOSERS[ch]) stack.push(CLOSERS[ch]);
    else if (ch === stack[stack.length - 1]) {
      stack.pop();
      if (!stack.length) return i;
    }
  }
  return -1;
}

/** The comma-separated parts of `code` between `from` and `to`, nested brackets and strings whole. */
function parts(code: string, from: number, to: number): string[] {
  const out: string[] = [];
  let start = from;
  for (let i = from; i < to; i++) {
    const ch = code[i]!;
    if (ch === "'" || ch === '"') i = stringEnd(code, i) - 1;
    else if (CLOSERS[ch]) {
      const end = closing(code, i);
      if (end < 0 || end >= to) break;
      i = end;
    } else if (ch === ",") {
      out.push(code.slice(start, i));
      start = i + 1;
    }
  }
  const last = code.slice(start, to);
  if (last.trim()) out.push(last);
  return out;
}

/** The value of a plain string literal; null for anything else (a variable, a concatenation). */
function literal(arg: string | undefined): string | null {
  const m = /^\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\$]|\\.)*)")\s*$/s.exec(arg ?? "");
  return m ? (m[1] ?? m[2] ?? "").replace(/\\(['"\\])/g, "$1") : null;
}

/** The string literals in `arg`: one, or those of an array. */
const literals = (arg: string | undefined): string[] =>
  [...(arg ?? "").matchAll(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\$]|\\.)*)"/g)].map((m) => m[1] ?? m[2] ?? "");

/** The HTTP methods in `arg`: strings, and constants of Symfony's `Request` such as `Request::METHOD_POST`. */
const httpMethods = (arg: string | undefined): string[] =>
  literals(
    (arg ?? "").replace(/::\s*METHOD_(HEAD|GET|POST|PUT|PATCH|DELETE|PURGE|OPTIONS|TRACE|CONNECT|QUERY)\b/g, "'$1'"),
  ).map((m) => m.toUpperCase());

/** `App\Http\Controllers\OrderController::class` as `OrderController`. */
const className = (arg: string | undefined) => /([A-Za-z_]\w*)\s*::\s*class\b/.exec(arg ?? "")?.[1] ?? null;

/** Path segments joined into one path; `{id?}` and `{post:slug}` as `{id}` and `{post}`. */
function joinPath(...segments: string[]): string {
  const joined = segments
    .flatMap((s) => s.split("/"))
    .filter(Boolean)
    .join("/");
  return `/${joined}`.replace(/\{(\w+)[?:][^}]*\}/g, "{$1}");
}

function position(text: string, offset: number): { line: number; col: number } {
  const before = text.slice(0, offset);
  const line = before.split("\n").length - 1;
  return { line, col: offset - (before.lastIndexOf("\n") + 1) };
}

// ------------------------------------------------------------------- Laravel

interface Call {
  name: string;
  args: string[];
  /** The span of the arguments, inside the parentheses. */
  from: number;
  to: number;
}

interface Group {
  from: number;
  to: number;
  prefix: string;
  controller: string | null;
}

const VERBS: Record<string, string> = {
  get: "GET",
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  delete: "DELETE",
  options: "OPTIONS",
  any: "*",
  view: "GET",
};

/** A resource controller's actions: method, the path after the resource's, and whether it has an id. */
const RESOURCE: Record<string, [method: string, tail: string, member: boolean]> = {
  index: ["GET", "", false],
  create: ["GET", "create", false],
  store: ["POST", "", false],
  show: ["GET", "", true],
  edit: ["GET", "edit", true],
  update: ["PUT", "", true],
  destroy: ["DELETE", "", true],
};
const API_ACTIONS = ["index", "store", "show", "update", "destroy"];

/** `Route::a(…)->b(…)` starting at `at`, the offset of `Route`. */
function chainAt(code: string, at: number): Call[] {
  const calls: Call[] = [];
  const next = /\s*(?:::|->)\s*([A-Za-z_]\w*)\s*\(/y;
  let pos = at + "Route".length;
  for (;;) {
    next.lastIndex = pos;
    const m = next.exec(code);
    if (!m) break;
    const open = next.lastIndex - 1;
    const close = closing(code, open);
    if (close < 0) break;
    calls.push({ name: m[1]!, args: parts(code, open + 1, close), from: open + 1, to: close });
    pos = close + 1;
  }
  return calls;
}

function laravelRoutes(source: PhpSource, code: string): PhpRoute[] {
  // Laravel's facade, not another class of that name: a routes file, or one that imports it.
  const routesFile = /(^|\/)routes\//.test(source.rel);
  if (!routesFile && !code.includes("Illuminate\\Support\\Facades\\Route")) return [];
  // The character before is matched, not looked behind at: WebKit has no lookbehind.
  const chains = [...blankStrings(code).matchAll(/(^|[^\w\\$>:])Route\s*::/g)].map((m) => {
    const at = m.index + m[1]!.length;
    return { at, calls: chainAt(code, at) };
  });
  const groups: Group[] = [];
  for (const { calls } of chains) {
    const group = calls.find((c) => c.name === "group");
    if (!group) continue;
    // `Route::group(['prefix' => 'admin'], function () { … })`, or the calls before `->group(…)`.
    const options = group.args.length > 1 ? group.args[0]! : "";
    const prefix = [
      ...calls.filter((c) => c.name === "prefix").map((c) => literal(c.args[0]) ?? ""),
      /['"]prefix['"]\s*=>\s*(?:'([^']*)'|"([^"$]*)")/
        .exec(options)
        ?.slice(1)
        .find((v) => v !== undefined) ?? "",
    ];
    const controller =
      className(calls.find((c) => c.name === "controller")?.args[0]) ??
      className(/['"]controller['"]\s*=>\s*([^,\]]+)/.exec(options)?.[1]);
    groups.push({ from: group.from, to: group.to, prefix: joinPath(...prefix), controller });
  }
  // Laravel puts the routes of `routes/api.php` under `/api`.
  const filePrefix = /(^|\/)routes\/api\.php$/.test(source.rel) ? "api" : "";
  const out: PhpRoute[] = [];
  for (const { at, calls } of chains) {
    const around = groups.filter((g) => g.from < at && at < g.to).sort((a, b) => a.from - b.from);
    const base = [filePrefix, ...around.map((g) => g.prefix)];
    const own = calls.filter((c) => c.name === "prefix").map((c) => literal(c.args[0]) ?? "");
    const groupController =
      className(calls.find((c) => c.name === "controller")?.args[0]) ??
      around.findLast((g) => g.controller)?.controller;
    const where = { path: source.path, rel: source.rel, ...position(source.text, at) };
    const add = (method: string, uri: string, controller: string, handler: string) =>
      out.push({ framework: "Laravel", method, url: joinPath(...base, ...own, uri), controller, handler, ...where });
    for (const call of calls) {
      const verb = call.name === "match" ? "match" : VERBS[call.name];
      if (verb) {
        const [uriArg, action] = call.name === "match" ? call.args.slice(1) : call.args;
        const uri = literal(uriArg);
        if (uri === null) break;
        const { controller, handler } = call.name === "view" ? NO_ACTION : actionOf(action, groupController ?? null);
        const methods = call.name === "match" ? httpMethods(call.args[0]) : [verb];
        for (const method of methods) add(method, uri, controller, handler);
        break;
      }
      if (call.name === "resource" || call.name === "apiResource") {
        const name = literal(call.args[0]);
        if (name === null) break;
        const listed = (option: string) => {
          const found = calls.find((c) => c.name === option);
          return found ? literals(found.args.join(",")) : null;
        };
        const [only, except] = [listed("only"), listed("except")];
        const actions = (call.name === "apiResource" ? API_ACTIONS : Object.keys(RESOURCE)).filter(
          (a) => (!only || only.includes(a)) && !except?.includes(a),
        );
        const controller = className(call.args[1]) ?? "";
        for (const action of actions) {
          const [method, tail, member] = RESOURCE[action]!;
          add(method, resourcePath(name, member, tail), controller, action);
        }
        break;
      }
    }
  }
  return out;
}

const NO_ACTION = { controller: "", handler: "" };

/** `[OrderController::class, 'show']`, `'OrderController@show'`, `OrderController::class`, or `'show'` in a controller group. */
function actionOf(action: string | undefined, groupController: string | null): { controller: string; handler: string } {
  if (!action || /^\s*(?:static\s+)?(?:function\b|fn\b)/.test(action)) return NO_ACTION;
  const controller = className(action);
  const [name] = literals(action);
  if (controller) return { controller, handler: name ?? "__invoke" };
  if (name?.includes("@")) {
    const [cls, method] = name.split("@");
    return { controller: cls!.split("\\").pop()!, handler: method ?? "" };
  }
  return name && groupController ? { controller: groupController, handler: name } : NO_ACTION;
}

/** `photos.comments` as `photos/{photo}/comments`, then `/{comment}` and the action's tail. */
function resourcePath(name: string, member: boolean, tail: string): string {
  const names = name.split(".");
  const parameter = (segment: string) => {
    const word = segment.split("/").pop()!.replace(/-/g, "_");
    return `{${word.replace(/ies$/, "y").replace(/s$/, "")}}`;
  };
  const path = names.flatMap((segment, i) =>
    i < names.length - 1 || member ? [segment, parameter(segment)] : [segment],
  );
  return [...path, tail].filter(Boolean).join("/");
}

// ------------------------------------------------------------------- Symfony

interface Declared {
  at: number;
  kind: "class" | "function";
  name: string;
}

/** A route's path under `""`, or its localized paths by locale. */
type Paths = Map<string, string>;

/** A `Route` attribute or annotation: its paths (null when not plain strings), its methods, and where it ends. */
interface Mapping {
  at: number;
  end: number;
  paths: Paths | null;
  methods: string[];
}

/** Symfony's own pattern for `{page<\d+>?1}`, `{!page}` and `{slug:post.slug}`, from its `Route` class. */
const PLACEHOLDER = /\{!?([\w\x80-\uffff]+)(?::[\w\x80-\uffff]+(?:\.[\w\x80-\uffff]+)?)?(?:<.*?>)?(?:\?[^}]*)?\}/g;

/** The path under `prefix`, its placeholders by name only. */
const symfonyPath = (prefix: string, path: string) =>
  joinPath(prefix.replace(PLACEHOLDER, "{$1}"), path.replace(PLACEHOLDER, "{$1}"));

/** `'/about'`, or the localized `['en' => '/about', 'nl' => '/over-ons']`. */
function attributePaths(arg: string): Paths | null {
  const path = literal(arg);
  if (path !== null) return new Map([["", path]]);
  const open = arg.search(/\S/);
  if (arg[open] !== "[") return null;
  const paths: Paths = new Map();
  for (const entry of parts(arg, open + 1, closing(arg, open))) {
    const m = /^\s*(['"])([\w.@-]+)\1\s*=>([\s\S]+)$/.exec(entry);
    // The options array of Symfony 5, `['path' => '/about', 'name' => 'about']`, not a path per locale.
    if (/^(?:path|value|name)$/.test(m?.[2] ?? "")) return null;
    const localized = literal(m?.[3]);
    if (m && localized !== null) paths.set(m[2]!, localized);
  }
  return paths.size ? paths : null;
}

/** The URLs of a route in a class with `prefixes`: localized ones go with the same locale's. */
function symfonyUrls(prefixes: Paths, paths: Paths): string[] {
  const urls = new Set<string>();
  for (const [locale, path] of paths)
    for (const [prefixLocale, prefix] of prefixes)
      if (!locale || !prefixLocale || locale === prefixLocale) urls.add(symfonyPath(prefix, path));
  return [...urls];
}

/** The classes and functions of the file, in order. */
function declarations(source: string): Declared[] {
  const code = blankStrings(source);
  const found = [
    ...[...code.matchAll(/(^|[^\w$:>])(?:class|interface|trait|enum)\s+(?!extends\b|implements\b)([A-Za-z_]\w*)/g)].map(
      (m) => ({ at: m.index + m[1]!.length, kind: "class" as const, name: m[2]! }),
    ),
    ...[...code.matchAll(/(^|[^\w$])function\s+&?\s*([A-Za-z_]\w*)\s*\(/g)].map((m) => ({
      at: m.index + m[1]!.length,
      kind: "function" as const,
      name: m[2]!,
    })),
  ];
  return found.sort((a, b) => a.at - b.at);
}

function attributeRoutes(source: PhpSource, code: string): PhpRoute[] {
  const mappings: Mapping[] = [];
  for (const attribute of blankStrings(code).matchAll(/#\[/g)) {
    const end = closing(code, attribute.index + 1);
    if (end < 0) continue;
    const route = /(?:^|[\s,\\[])Route\s*\(/g;
    route.lastIndex = attribute.index + 1;
    const m = route.exec(code);
    if (!m || m.index > end) continue;
    const open = route.lastIndex - 1;
    const close = closing(code, open);
    if (close < 0 || close > end) continue;
    const args = parts(code, open + 1, close);
    const named = (name: string) =>
      args.map((a) => new RegExp(`^\\s*${name}\\s*:(?!:)([\\s\\S]*)$`).exec(a)?.[1]).find((v) => v !== undefined);
    const first = args[0] !== undefined && !/^\s*\w+\s*:(?!:)/.test(args[0]) ? args[0] : undefined;
    mappings.push({
      at: attribute.index,
      end,
      paths: attributePaths(named("path") ?? first ?? "''"),
      methods: httpMethods(named("methods")),
    });
  }
  return symfonyRoutes(source, code, mappings);
}

/** `@Route("/blog", methods={"GET"})` in a docblock (Symfony before PHP attributes). */
function annotationRoutes(source: PhpSource, code: string): PhpRoute[] {
  const mappings: Mapping[] = [];
  for (const m of source.text.matchAll(/@Route\s*\(/g)) {
    // Only in a comment: the code has spaces there.
    if (code.slice(m.index, m.index + 6) === "@Route") continue;
    const close = closing(source.text, m.index + m[0].length - 1);
    const end = source.text.indexOf("*/", m.index);
    if (close < 0 || end < 0 || close > end) continue;
    const args = source.text.slice(m.index + m[0].length, close);
    const path =
      literal(/^\s*(?:path\s*=\s*)?("(?:[^"\\]|\\.)*")/.exec(args)?.[1]) ??
      (/^\s*(?!path\b)\w+\s*=/.test(args) ? "" : null);
    mappings.push({
      at: m.index,
      end,
      paths: path === null ? null : new Map([["", path]]),
      methods: literals(/methods\s*=\s*\{([^}]*)\}/.exec(args)?.[1]).map((v) => v.toUpperCase()),
    });
  }
  return symfonyRoutes(source, code, mappings);
}

const NO_PREFIX: Paths = new Map([["", ""]]);

/** Each mapping with what it is on: a class gives its methods a prefix, a method is a route. */
function symfonyRoutes(source: PhpSource, code: string, mappings: Mapping[]): PhpRoute[] {
  if (!mappings.length) return [];
  const declared = declarations(code);
  const classes = declared.filter((d) => d.kind === "class");
  const classOf = (at: number) => classes.findLast((c) => c.at < at);
  const onClass = new Map<Declared, Mapping>();
  const onMethod: { mapping: Mapping; method: Declared }[] = [];
  for (const mapping of mappings) {
    const target = declared.find((d) => d.at > mapping.end);
    if (target?.kind === "class") onClass.set(target, mapping);
    else if (target) onMethod.push({ mapping, method: target });
  }
  const out: PhpRoute[] = [];
  const add = (mapping: Mapping, prefix: Mapping | undefined, controller: string, handler: string) => {
    if (mapping.paths === null || prefix?.paths === null) return;
    const methods = mapping.methods.length ? mapping.methods : prefix?.methods.length ? prefix.methods : ["*"];
    const where = { path: source.path, rel: source.rel, ...position(source.text, mapping.at) };
    for (const url of symfonyUrls(prefix?.paths ?? NO_PREFIX, mapping.paths))
      for (const method of methods) out.push({ framework: "Symfony", method, url, controller, handler, ...where });
  };
  for (const { mapping, method } of onMethod) {
    const cls = classOf(method.at);
    add(mapping, cls && onClass.get(cls), cls?.name ?? "", method.name);
  }
  // An invokable controller: the class's route is the route.
  for (const [cls, mapping] of onClass) {
    const next = classes.find((c) => c.at > cls.at)?.at ?? Infinity;
    const methods = declared.filter((d) => d.kind === "function" && d.at > cls.at && d.at < next);
    const routed = onMethod.some(({ method }) => methods.includes(method));
    if (!routed && methods.some((m) => m.name === "__invoke")) add(mapping, undefined, cls.name, "__invoke");
  }
  return out.sort((a, b) => a.line - b.line);
}

/** `config/routes.yaml`, `config/routes/*.yaml`, and a bundle's `Resources/config/routing*.yaml`. */
const isSymfonyRouteFile = (rel: string) => /(^|\/)config\/(routes[^/]*|routes\/[^/]+|routing[^/]*)\.ya?ml$/i.test(rel);

/**
 * The routes a YAML file gives a path and a controller:
 *
 *     blog_show:
 *         path: /blog/{slug}
 *         controller: App\Controller\BlogController::show
 *         methods: GET|HEAD
 *
 * `path` may also hold a path for each locale, on lines of their own.
 */
function yamlRoutes(source: PhpSource): PhpRoute[] {
  const out: PhpRoute[] = [];
  const lines = source.text.split("\n");
  const scalar = (value: string) =>
    value
      .replace(/\s+#.*$/, "")
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2");
  for (let i = 0; i < lines.length; i++) {
    const name = /^([A-Za-z_][\w.-]*):\s*(?:#.*)?$/.exec(lines[i]!.trimEnd());
    if (!name) continue;
    const entry: Record<string, string> = {};
    const methods: string[] = [];
    const paths: Paths = new Map();
    /** The route's key the line is under, and the indentation of those keys. */
    let under = "";
    let indent = -1;
    for (let j = i + 1; j < lines.length && /^(\s+\S|\s*$)/.test(lines[j]!); j++) {
      const line = lines[j]!;
      const key = /^(\s+)(['"]?)([\w.@-]+)\2\s*:(\s.*)?$/.exec(line);
      const item = /^\s+-\s*(.+)$/.exec(line);
      if (key) {
        const [, space, , name, value = ""] = key;
        if (indent < 0) indent = space!.length;
        if (space!.length <= indent) {
          under = name!;
          // Braces are a YAML map: localized paths in one, `{ en: /about }`, aren't read.
          if (under !== "path" || !/^\s*\{/.test(value)) entry[under] = scalar(value);
        } else if (under === "path" && !entry.path) paths.set(name!, scalar(value));
      } else if (item && under === "methods" && !entry.methods) methods.push(scalar(item[1]!));
    }
    const controller = entry.controller ?? "";
    if (entry.path === undefined || !controller || entry.resource !== undefined) continue;
    if (!paths.size) paths.set("", entry.path);
    const listed = methods.length ? methods : (entry.methods ?? "").split(/[^A-Za-z]+/).filter(Boolean);
    const [cls, handler] = controller.split("::");
    for (const url of symfonyUrls(NO_PREFIX, paths))
      for (const method of listed.length ? listed : ["*"])
        out.push({
          framework: "Symfony",
          method: method.toUpperCase(),
          url,
          controller: cls!.split("\\").pop()!,
          handler: handler ?? "__invoke",
          path: source.path,
          rel: source.rel,
          line: i,
          col: 0,
        });
  }
  return out;
}
