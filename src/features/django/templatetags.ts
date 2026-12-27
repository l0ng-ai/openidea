/**
 * Django template libraries: Django's bundled libraries (`cache`, `humanize`, `i18n`, `l10n`,
 * `static`, `tz`), and the project's `templatetags` libraries (`templatetags/<name>.py` modules
 * and `templatetags/<name>/` packages) with the tags and filters their Python source registers
 * and the modules the settings list as `builtins`. Reading is static (no Django import):
 * `Library()` aliases, decorators and direct calls with literal names are recognised; dynamic
 * registrations are left out.
 */
import { editorsFor } from "@/editor/api";
import { call, commands } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { callArgs, masks, pyString, type PyArg } from "./pyscan";
import { settingsFiles } from "./settings";

const LIMIT = 5000;
const EXCLUDED = /\/(?:site-packages|node_modules|\.venv|venv|__pycache__)\//;
const IDENTIFIER = /^[A-Za-z_]\w*$/;
const DECORATOR_METHODS = new Set(["filter", "tag", "simple_tag", "simple_block_tag", "inclusion_tag"]);
const DIRECT_METHODS = new Set([
  "filter",
  "tag",
  "tag_function",
  "filter_function",
  "simple_tag",
  "simple_block_tag",
  "inclusion_tag",
]);

export interface TemplateLibrary {
  name: string;
  /** The file the library was first found in (`templatetags/<name>.py` or a package file). */
  path: string;
  tags: Set<string>;
  filters: Set<string>;
}

export interface TemplateLibraryContents {
  tags: Set<string>;
  filters: Set<string>;
}

/** A library Django ships: loaded with `{% load <name> %}` or listed in the settings' `builtins`. */
export interface BundledTemplateLibrary {
  name: string;
  tags: readonly string[];
  filters: readonly string[];
}

/** Django's bundled template tag libraries (`django.templatetags` and `django.contrib.humanize`). */
export const DJANGO_BUNDLED_LIBRARIES: readonly BundledTemplateLibrary[] = [
  { name: "cache", tags: ["cache"], filters: [] },
  {
    name: "humanize",
    tags: [],
    filters: ["apnumber", "intcomma", "intword", "naturalday", "naturaltime", "ordinal"],
  },
  {
    name: "i18n",
    tags: [
      "blocktrans",
      "blocktranslate",
      "get_available_languages",
      "get_current_language",
      "get_current_language_bidi",
      "get_language_info",
      "get_language_info_list",
      "language",
      "trans",
      "translate",
    ],
    filters: ["language_bidi", "language_name", "language_name_local", "language_name_translated"],
  },
  { name: "l10n", tags: ["localize"], filters: ["localize", "unlocalize"] },
  { name: "static", tags: ["get_media_prefix", "get_static_prefix", "static"], filters: [] },
  { name: "tz", tags: ["get_current_timezone", "localtime", "timezone"], filters: ["localtime", "timezone", "utc"] },
];

/** Whether a `{% load %}` token or a settings `builtins` module names the library `name` (whole or dotted). */
export function matchesLibrary(token: string, name: string): boolean {
  return token === name || token.endsWith(`.${name}`);
}

/** The name and normalized path a `.py` file under a `templatetags` folder belongs to. */
function libraryFile(path: string): { name: string; path: string } | null {
  if (!path.endsWith(".py") || EXCLUDED.test(path)) return null;
  const marker = "/templatetags/";
  const at = path.lastIndexOf(marker);
  if (at < 0) return null;
  const rest = path.slice(at + marker.length);
  const parts = rest.split("/");
  if (parts.some((part) => !part)) return null;
  if (parts.length === 1) {
    const name = rest.slice(0, -3);
    return name !== "__init__" && IDENTIFIER.test(name) ? { name, path } : null;
  }
  const name = parts[0]!;
  return IDENTIFIER.test(name) ? { name, path } : null;
}

async function readTexts(paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const disk: string[] = [];
  for (const path of new Set(paths)) {
    const open = editorsFor(path)[0];
    if (open) out.set(path, open.view.state.doc.toString());
    else disk.push(path);
  }
  if (!disk.length) return out;
  const batch = await call(commands.fsReadTexts(disk)).catch(() => null);
  if (Array.isArray(batch)) {
    disk.forEach((path, i) => {
      const text = batch[i];
      if (typeof text === "string") out.set(path, text);
    });
    return out;
  }
  const single = await Promise.all(disk.map((path) => call(commands.fsReadText(path)).catch(() => null)));
  disk.forEach((path, i) => {
    const text = single[i];
    if (typeof text === "string") out.set(path, text);
  });
  return out;
}

let cache: Promise<TemplateLibrary[]> | null = null;
let builtinsCache: Promise<string[]> | null = null;

/**
 * Every project templatetags library that a template has to load, and what it registers; installed
 * packages and the settings' `builtins` are left out.
 */
export function templateLibraries(): Promise<TemplateLibrary[]> {
  const read = (cache ??= loadTemplateLibraries().catch(() => []));
  // Nothing found (the index may still be building): ask again next time.
  void read.then((libraries) => {
    if (!libraries.length && cache === read) cache = null;
  });
  return read;
}

/** Drops the cached libraries and settings builtins so the next read scans the project again. */
export function forgetTemplateLibraries() {
  cache = null;
  builtinsCache = null;
}

/** The modules a settings file lists as `"builtins"` in `TEMPLATES`, which every template has loaded. */
export function builtinLibraryModules(src: string): string[] {
  const { code } = masks(src);
  return [...code.matchAll(/["']builtins["']\s*:\s*[[(]([^\])]*)[\])]/g)].flatMap((m) =>
    [...m[1]!.matchAll(/["']([\w.]+)["']/g)].map((name) => name[1]!),
  );
}

async function readProjectBuiltinModules(): Promise<string[]> {
  const files = await settingsFiles().catch(() => []);
  if (!files.length) return [];
  return [...(await readTexts(files)).values()].flatMap(builtinLibraryModules);
}

/** The modules the project's settings files list as `"builtins"` in `TEMPLATES`, which every template has loaded. */
export function projectBuiltinModules(): Promise<string[]> {
  const read = (builtinsCache ??= readProjectBuiltinModules().catch(() => []));
  // Nothing found (the index may still be building): ask again next time.
  void read.then((modules) => {
    if (!modules.length && builtinsCache === read) builtinsCache = null;
  });
  return read;
}

async function loadTemplateLibraries(): Promise<TemplateLibrary[]> {
  const matches = await call(commands.findFiles("templatetags/", LIMIT)).catch(() => []);
  const files: Array<{ name: string; path: string }> = [];
  for (const match of matches) {
    const path = ipcPath(String(match.path));
    const file = libraryFile(path);
    if (file) files.push(file);
  }
  if (!files.length) return [];
  const [texts, builtins] = await Promise.all([
    readTexts([...new Set(files.map((file) => file.path))]),
    projectBuiltinModules(),
  ]);
  const byName = new Map<string, TemplateLibrary>();
  for (const file of files) {
    let library = byName.get(file.name);
    if (!library) {
      library = { name: file.name, path: file.path, tags: new Set(), filters: new Set() };
      byName.set(file.name, library);
    }
    const source = texts.get(file.path);
    if (source === undefined) continue;
    const found = parseTemplateLibrary(source);
    for (const tag of found.tags) library.tags.add(tag);
    for (const filter of found.filters) library.filters.add(filter);
  }
  return [...byName.values()].filter(({ name }) => !builtins.some((module) => matchesLibrary(module, name)));
}

// --- static registration scan ------------------------------------------------

const LIBRARY_ASSIGN =
  /(?:^|[^\w.])[ \t]*([A-Za-z_]\w*)[ \t]*=(?!=)[ \t]*(?:[A-Za-z_]\w*[ \t]*\.[ \t]*)*Library[ \t]*\([ \t]*\)/gm;
const DEF = /^[ \t]*(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)(?:\[[^\]\n]*\])?[ \t]*\(/gm;
const DECORATOR = /^[ \t]*@[ \t]*([A-Za-z_]\w*)[ \t]*\.[ \t]*([A-Za-z_]\w*)/gm;
const DIRECT_CALL = /(^|[^\w.])([A-Za-z_]\w*)[ \t]*\.[ \t]*([A-Za-z_]\w*)[ \t]*\(/g;

/** The index of the `)` closing the `(` at `open` in the masked source. */
function closeParen(bare: string, open: number): number {
  let depth = 0;
  for (let i = open; i < bare.length; i++) {
    const c = bare[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return bare.length;
}

/** Skips one decorator expression starting at `@` to the start of the next line. */
function skipDecorator(bare: string, at: number): number {
  let i = at + 1;
  while (i < bare.length) {
    while (i < bare.length && /[\w.]/.test(bare[i]!)) i++;
    while (i < bare.length && /[ \t]/.test(bare[i]!)) i++;
    if (bare[i] === "(") {
      i = closeParen(bare, i) + 1;
      continue;
    }
    break;
  }
  const newline = bare.indexOf("\n", i);
  return newline < 0 ? bare.length : newline + 1;
}

/** The name of the `def` a decorator at `pos` decorates, other decorators in between skipped. */
function followingDef(bare: string, pos: number): string | null {
  let i = pos;
  for (;;) {
    while (i < bare.length && /\s/.test(bare[i]!)) i++;
    if (bare[i] === "@") {
      i = skipDecorator(bare, i);
      continue;
    }
    break;
  }
  const m = /^(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)(?:\[[^\]\n]*\])?[ \t]*\(/.exec(bare.slice(i));
  return m ? m[1]! : null;
}

function literalString(arg: PyArg | undefined): string | null {
  if (!arg) return null;
  const value = pyString(arg.value);
  return value ? value : null;
}

function localDefName(arg: PyArg | undefined, defs: ReadonlySet<string>): string | null {
  if (!arg) return null;
  const value = arg.value.trim();
  return IDENTIFIER.test(value) && defs.has(value) ? value : null;
}

function isDecorator(bare: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && /[ \t]/.test(bare[i]!)) i--;
  if (bare[i] !== "@") return false;
  i--;
  while (i >= 0 && /[ \t]/.test(bare[i]!)) i--;
  return i < 0 || bare[i] === "\n" || bare[i] === "\r";
}

function directCall(
  method: string,
  args: readonly PyArg[],
  defs: ReadonlySet<string>,
): { kind: "tag" | "filter"; name: string } | null {
  const positionals = args.filter((arg) => arg.key === null);
  const keyword = (keys: readonly string[]) => args.find((arg) => arg.key !== null && keys.includes(arg.key));

  if (method === "filter_function" || method === "tag_function") {
    const func = positionals[0] ?? keyword(["func"]);
    const name = localDefName(func, defs);
    return name ? { kind: method === "filter_function" ? "filter" : "tag", name } : null;
  }

  if (method === "tag" || method === "filter") {
    const kind = method === "tag" ? "tag" : "filter";
    const funcKeyword = keyword(method === "tag" ? ["compile_function", "func"] : ["filter_func", "func"]);
    const nameArg = keyword(["name"]);
    if (nameArg) {
      const name = literalString(nameArg);
      if (!name) return null;
      const func = positionals[0] ?? funcKeyword;
      return func ? { kind, name } : null;
    }
    if (positionals.length) {
      const first = positionals[0]!;
      const literal = pyString(first.value);
      if (literal !== null) {
        if (!literal) return null;
        const func = positionals[1] ?? funcKeyword;
        return func ? { kind, name: literal } : null;
      }
      if (positionals.length > 1) return null;
      const name = localDefName(first, defs);
      return name ? { kind, name } : null;
    }
    // `tag()` / `filter()` with only keyword function: Django rejects these without a name.
    return null;
  }

  if (method === "simple_tag" || method === "simple_block_tag") {
    const nameArg = keyword(["name"]) ?? positionals[2];
    if (nameArg) {
      const name = literalString(nameArg);
      if (!name) return null;
      const func = positionals[0] ?? keyword(["func"]);
      if (!func || pyString(func.value) !== null) return null;
      return { kind: "tag", name };
    }
    const func = positionals[0] ?? keyword(["func"]);
    const name = localDefName(func, defs);
    return name ? { kind: "tag", name } : null;
  }

  // inclusion_tag(filename, func=None, takes_context=None, name=None)
  const nameArg = keyword(["name"]) ?? positionals[3];
  if (nameArg) {
    const name = literalString(nameArg);
    if (!name) return null;
    const func = positionals[1] ?? keyword(["func"]);
    if (!func || pyString(func.value) !== null) return null;
    return { kind: "tag", name };
  }
  const func = positionals[1] ?? keyword(["func"]);
  const name = localDefName(func, defs);
  return name ? { kind: "tag", name } : null;
}

/** The tags and filters a `templatetags` Python source registers statically. */
export function parseTemplateLibrary(src: string): TemplateLibraryContents {
  const { code, bare } = masks(src);
  const aliases = new Set(["register"]);
  for (const m of bare.matchAll(LIBRARY_ASSIGN)) aliases.add(m[1]!);
  const defs = new Set<string>();
  for (const m of bare.matchAll(DEF)) defs.add(m[1]!);
  const tags = new Set<string>();
  const filters = new Set<string>();
  const add = (kind: "tag" | "filter", name: string | null) => {
    if (!name) return;
    (kind === "tag" ? tags : filters).add(name);
  };

  for (const m of bare.matchAll(DECORATOR)) {
    const alias = m[1]!;
    const method = m[2]!;
    if (!aliases.has(alias) || !DECORATOR_METHODS.has(method)) continue;
    const methodEnd = m.index + m[0].length;
    let i = methodEnd;
    while (i < bare.length && /[ \t]/.test(bare[i]!)) i++;
    let args: PyArg[] = [];
    let decoratorEnd = methodEnd;
    if (bare[i] === "(") {
      args = callArgs(code, bare, i);
      decoratorEnd = closeParen(bare, i) + 1;
    }
    const nameArg = args.find((arg) => arg.key === "name");
    const defName = followingDef(bare, decoratorEnd);
    let name: string | null;
    if (nameArg) name = literalString(nameArg);
    else if (method === "inclusion_tag") name = defName;
    else {
      const positional = args.find((arg) => arg.key === null);
      name = positional ? literalString(positional) : defName;
    }
    add(method === "filter" ? "filter" : "tag", name);
  }

  for (const m of bare.matchAll(DIRECT_CALL)) {
    const alias = m[2]!;
    const method = m[3]!;
    if (!aliases.has(alias) || !DIRECT_METHODS.has(method)) continue;
    const nameStart = m.index + m[1]!.length;
    if (isDecorator(bare, nameStart)) continue;
    const open = m.index + m[0].length - 1;
    const found = directCall(method, callArgs(code, bare, open), defs);
    if (found) add(found.kind, found.name);
  }

  return { tags, filters };
}
