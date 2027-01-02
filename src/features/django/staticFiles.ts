/**
 * Django static files: static roots of the project (the apps' `static` folders and literal
 * `STATICFILES_DIRS` entries of the settings), path completion inside `{% static '…' %}` and
 * Go to Declaration on the quoted path.
 */
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { EditorState, type Extension } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { EditorDocContext } from "@/editor/api";
import { parser as djangoTemplateParser } from "@/editor/core/cm/django/parser";
import { invalidateNavigationProviders, type NavigationMatch } from "@/editor/navigationProviders";
import { call, commands } from "@/platform/ipc";
import { ipcPath, isAbsolutePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { callArgs, masks } from "./pyscan";
import { isSettings, parseSettings } from "./settings";
import { templateText, templateTree } from "./templateSnapshot";

/** More files than this under `static` folders are not read. */
const LIMIT = 5000;
const INSTALLED = /(?:^|\/)(?:site-packages|node_modules|\.venv|venv)(?:\/|$)/;
const STATIC_SEGMENT = /(?:^|\/)static(?:\/|$)/;

export interface StaticReference {
  /** The quoted path, without its quotes. */
  name: string;
  /** Offsets of the path inside its quotes. */
  from: number;
  to: number;
  quote: "'" | '"';
}

const projectRoot = () => useProject.getState().project?.root ?? null;
const folder = (path: string) => path.slice(0, path.lastIndexOf("/"));
const installed = (path: string) => INSTALLED.test(path);
const comparePaths = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function walk(node: SyntaxNode, visit: (node: SyntaxNode) => void) {
  visit(node);
  for (let child = node.firstChild; child; child = child.nextSibling) walk(child, visit);
}

/** Quoted first arguments of `{% static … %}` tags, outside comments and verbatim blocks. */
export function staticRefs(text: string, tree: Tree = djangoTemplateParser.parse(text)): StaticReference[] {
  const out: StaticReference[] = [];
  walk(tree.topNode, (node) => {
    if (node.name !== "Tag") return;
    const tagName = node.getChild("TagName");
    if (!tagName || text.slice(tagName.from, tagName.to) !== "static") return;
    for (let child = tagName.nextSibling; child; child = child.nextSibling) {
      if (child.name === "TagStart" || child.name === "TagEnd") continue;
      if (child.name !== "String") return;
      const raw = text.slice(child.from, child.to);
      const first = raw[0];
      if (first !== "'" && first !== '"') return;
      const closed = raw.length > 1 && raw.endsWith(first);
      const name = raw.slice(1, closed ? -1 : undefined);
      out.push({ name, from: child.from + 1, to: child.from + 1 + name.length, quote: first });
      return;
    }
  });
  return out;
}

/** Whether `offset` is inside a `{# … #}` comment or the raw content of `{% comment %}` / `{% verbatim %}`. */
function rawTemplateRegion(text: string, offset: number, tree: Tree = djangoTemplateParser.parse(text)): boolean {
  let inside = false;
  walk(tree.topNode, (node) => {
    if (
      (node.name === "Comment" || node.name === "CommentBody" || node.name === "VerbatimBody") &&
      node.from <= offset &&
      offset <= node.to
    )
      inside = true;
  });
  return inside;
}

const STATIC_TAG_HEAD = /^\{%-?\s*static(?![\w])/;

/** A quoted `{% static %}` path still being typed, before the tag or its quote closes. */
function inProgressStaticRef(text: string, offset: number, tree?: Tree): StaticReference | null {
  const start = text.lastIndexOf("{%", offset - 1);
  if (start < 0) return null;
  const head = text.slice(start, offset);
  if (head.includes("%}")) return null;
  const match = /^\{%\s*static(?![\w])\s*(['"])([^'"\\\r\n]*)$/.exec(head);
  if (!match) return null;
  if (rawTemplateRegion(text, offset, tree)) return null;
  const quote = match[1] as "'" | '"';
  const name = match[2]!;
  const from = offset - name.length;
  return { name, from, to: offset, quote };
}

function staticRefAt(text: string, offset: number, tree?: Tree): StaticReference | null {
  if (offset < 0 || offset > text.length) return null;
  const parsed = tree ?? djangoTemplateParser.parse(text);
  for (const ref of staticRefs(text, parsed)) {
    if (offset < ref.from || offset > ref.to) continue;
    if (ref.name.includes("%}") || /[\r\n]/.test(ref.name)) continue;
    return ref;
  }
  return inProgressStaticRef(text, offset, parsed);
}

/** Project files of this name, installed packages left out. */
async function named(name: string): Promise<string[]> {
  const paths = await call(commands.findFilesNamed(name)).catch(() => []);
  return paths.map((path) => ipcPath(String(path))).filter((path) => !installed(path));
}

/** The Python files of a package, at any depth. */
async function pythonFiles(dir: string): Promise<string[]> {
  const entries = await call(commands.fsReadDir(dir)).catch(() => []);
  const found = entries.map((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.ignored || entry.excluded || installed(path)) return [];
    if (entry.kind === "dir") return pythonFiles(path);
    return path.endsWith(".py") ? [path] : [];
  });
  return (await Promise.all(found)).flat();
}

/** The folder `BASE_DIR` stands for: the project root of the app holding the settings file. */
function baseDirOf(settingsPath: string, manageDirs: readonly string[], packageDirs: ReadonlySet<string>): string {
  const dir = folder(settingsPath);
  const packageSettings = packageDirs.has(dir) && dir.slice(dir.lastIndexOf("/") + 1) === "settings";
  const appRoot = packageSettings ? folder(dir) : dir;
  const manage = manageDirs
    .filter((candidate) => appRoot === candidate || appRoot.startsWith(`${candidate}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (manage) return manage;
  const parent = appRoot.includes("/") ? folder(appRoot) : "";
  return packageDirs.has(appRoot) && parent ? parent : appRoot;
}

function normalizePath(path: string): string {
  const value = ipcPath(path).replace(/\\/g, "/");
  const unc = value.startsWith("//");
  const drive = /^[A-Za-z]:/.test(value) ? value.slice(0, 2) : "";
  const rest = drive || unc ? value.slice(2) : value;
  const leading = drive ? `${drive}/` : unc ? "//" : rest.startsWith("/") ? "/" : "";
  const parts: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return leading + parts.join("/");
}

function joinStatic(baseDir: string, parts: readonly string[]): string | null {
  let current = baseDir;
  for (const part of parts) {
    const value = ipcPath(part).replace(/\\/g, "/");
    if (!value) continue;
    current = isAbsolutePath(value) ? value : current ? `${current.replace(/\/+$/, "")}/${value}` : value;
  }
  return current ? normalizePath(current) : null;
}

/** The text of a plain string literal (`"x"`, `r'x'`), else null. */
function simpleString(value: string): string | null {
  return /^[rRuU]?(["'])([^"'\\\n]*)\1$/.exec(value.trim())?.[2] ?? null;
}

/** Strips parentheses wrapping the whole expression (`(BASE_DIR / "static")`). */
function stripOuterParens(value: string): string {
  let current = value.trim();
  for (;;) {
    if (!current.startsWith("(") || !current.endsWith(")")) return current;
    let depth = 0;
    let quote: string | null = null;
    let closesEarly = false;
    for (let i = 0; i < current.length; i++) {
      const c = current[i]!;
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === "(") depth++;
      else if (c === ")") {
        depth--;
        if (depth === 0 && i < current.length - 1) {
          closesEarly = true;
          break;
        }
      }
    }
    if (closesEarly || depth !== 0) return current;
    current = current.slice(1, -1).trim();
  }
}

function resolveLiteral(baseDir: string, literal: string): string | null {
  if (!literal.trim()) return null;
  const portable = ipcPath(literal).replace(/\\/g, "/");
  return isAbsolutePath(portable) ? normalizePath(portable) : joinStatic(baseDir, [portable]);
}

function resolveBaseChain(value: string, baseDir: string): string | null {
  let rest = value.slice("BASE_DIR".length);
  const parts: string[] = [];
  while (rest.trim()) {
    const part = /^\s*\/\s*[rRuU]?(["'])([^"'\\\n]*)\1/.exec(rest);
    if (!part) return null;
    parts.push(part[2]!);
    rest = rest.slice(part[0].length);
  }
  return parts.length ? joinStatic(baseDir, parts) : null;
}

/** Top-level arguments of `text` inside a call, respecting strings and nested brackets. */
function splitCallArgs(text: string): string[] | null {
  const args: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth < 0) return null;
    } else if (c === "," && depth === 0) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || depth !== 0) return null;
  args.push(text.slice(start));
  return args;
}

function resolveJoin(value: string, baseDir: string): string | null {
  const match = /^os\.path\.join\s*\(([\s\S]*)\)$/.exec(value);
  if (!match) return null;
  const raw = splitCallArgs(match[1]!);
  if (!raw) return null;
  const args = raw.length > 1 && raw[raw.length - 1]!.trim() === "" ? raw.slice(0, -1) : raw;
  if (args.length < 2 || args[0]!.trim() !== "BASE_DIR") return null;
  const parts: string[] = [];
  for (const arg of args.slice(1)) {
    const literal = simpleString(stripOuterParens(arg));
    if (literal === null) return null;
    parts.push(literal);
  }
  return joinStatic(baseDir, parts);
}

/** A literal `STATICFILES_DIRS` entry: a string, `BASE_DIR / "…"` or `os.path.join(BASE_DIR, "…")`. */
function resolveStaticEntry(raw: string, baseDir: string): string | null {
  const value = stripOuterParens(raw);
  if (!value) return null;
  if (/^BASE_DIR(?![\w])/.test(value)) return resolveBaseChain(value, baseDir);
  if (/^os\.path\.join\s*\(/.test(value)) return resolveJoin(value, baseDir);
  const literal = simpleString(value);
  return literal === null ? null : resolveLiteral(baseDir, literal);
}

/** Offset of the value after the `=` of a module-level assignment `decl`. */
function assignmentValueStart(src: string, bare: string, line: number, col: number, name: string): number {
  let offset = 0;
  for (let i = 0; i < line; i++) {
    const next = src.indexOf("\n", offset);
    if (next < 0) return -1;
    offset = next + 1;
  }
  const eq = bare.indexOf("=", offset + col + name.length);
  if (eq < 0) return -1;
  const lineEnd = src.indexOf("\n", offset);
  if (lineEnd >= 0 && eq > lineEnd) return -1;
  return eq + 1;
}

function bracketEnd(bare: string, open: number): number {
  let depth = 0;
  for (let i = open; i < bare.length; i++) {
    const c = bare[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      depth--;
      if (depth === 0) return i;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function expressionEnd(bare: string, start: number): number {
  let depth = 0;
  for (let i = start; i < bare.length; i++) {
    const c = bare[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (c === ";" && depth === 0) return i;
    else if (c === "\n" && depth === 0) {
      let j = i - 1;
      while (j >= start && /[ \t\r]/.test(bare[j]!)) j--;
      if (bare[j] !== "\\") return i;
    }
  }
  return bare.length;
}

interface SettingsStaticFiles {
  dirs: string[];
  roots: string[];
}

/** Literal `STATICFILES_DIRS` folders and `STATIC_ROOT` of one settings file. */
function staticSettingsOf(
  src: string,
  settingsPath: string,
  manageDirs: readonly string[],
  packageDirs: ReadonlySet<string>,
): SettingsStaticFiles {
  const { code, bare } = masks(src);
  const baseDir = baseDirOf(settingsPath, manageDirs, packageDirs);
  const dirs: string[] = [];
  const roots: string[] = [];
  for (const decl of parseSettings(settingsPath, src)) {
    if (decl.name !== "STATICFILES_DIRS" && decl.name !== "STATIC_ROOT") continue;
    const start = assignmentValueStart(src, bare, decl.range.start.line, decl.range.start.col, decl.name);
    if (start < 0) continue;
    let i = start;
    while (i < bare.length && /\s/.test(bare[i]!)) i++;
    if (decl.name === "STATIC_ROOT") {
      const end = expressionEnd(bare, i);
      const resolved = resolveStaticEntry(code.slice(i, end), baseDir);
      if (resolved) roots.push(resolved);
      continue;
    }
    if (bare[i] !== "[" && bare[i] !== "(") continue;
    if (bracketEnd(bare, i) < 0) continue;
    for (const arg of callArgs(code, bare, i)) {
      const resolved = resolveStaticEntry(arg.value, baseDir);
      if (resolved) dirs.push(resolved);
    }
  }
  return { dirs, roots };
}

/** The `static` folder an app file belongs to, relative to `projectRoot`. */
function staticRootOf(path: string, projectRootPath: string | null): string | null {
  const root = projectRootPath ? ipcPath(projectRootPath).replace(/\/+$/, "") : "";
  const from = root && (path === root || path.startsWith(`${root}/`)) ? root.length + 1 : 0;
  const prefix = from ? path.slice(0, from) : "";
  const suffix = path.slice(from);
  const nested = suffix.startsWith("static/") ? 0 : suffix.indexOf("/static/");
  if (nested < 0) return null;
  const rest = suffix.slice(nested + (nested === 0 ? "static/".length : "/static/".length));
  if (!rest) return null;
  return prefix + suffix.slice(0, nested + (nested === 0 ? "static".length : "/static".length));
}

async function discoverStaticRoots(projectRootPath: string | null): Promise<string[]> {
  const [matches, single, inits, manages] = await Promise.all([
    call(commands.findFiles("static/", LIMIT)).catch(() => []),
    named("settings.py"),
    named("__init__.py"),
    named("manage.py"),
  ]);
  const manageDirs = manages.map(folder).filter(Boolean);
  const packageDirs = new Set(inits.map(folder).filter(Boolean));
  const settingsPackages = [...packageDirs]
    .filter((dir) => dir.endsWith("/settings"))
    .sort((a, b) => b.length - a.length);
  const packageFiles = (await Promise.all(settingsPackages.map(pythonFiles))).flat();
  const settingsFiles = [...new Set([...single, ...packageFiles])];
  const texts = await Promise.all(settingsFiles.map((path) => call(commands.fsReadText(path)).catch(() => null)));
  const settingDirs = new Set<string>();
  const staticRoots: string[] = [];
  settingsFiles.forEach((path, index) => {
    const text = texts[index];
    if (typeof text !== "string") return;
    const parsed = staticSettingsOf(text, path, manageDirs, packageDirs);
    for (const dir of parsed.dirs) settingDirs.add(dir);
    for (const root of parsed.roots) staticRoots.push(root);
  });
  const found = new Set<string>();
  for (const match of matches) {
    const path = ipcPath(String(match.path));
    if (installed(path)) continue;
    const root = staticRootOf(path, projectRootPath);
    if (root) found.add(root);
  }
  for (const root of settingDirs) found.add(root);
  const roots = [...found]
    .filter((root) => {
      if (!root || installed(root)) return false;
      return !staticRoots.some((skipped) => root === skipped || root.startsWith(`${skipped}/`));
    })
    .sort(comparePaths);
  for (const root of roots) knownRoots.add(root);
  return roots;
}

const caches = new Map<string, Promise<string[]>>();
const knownRoots = new Set<string>();
let used = false;

/** Static folders of the project, read once per project root until forgotten. */
export function projectStaticRoots(): Promise<string[]> {
  const root = projectRoot();
  const key = root ?? "";
  used = true;
  let cached = caches.get(key);
  if (!cached) {
    cached = discoverStaticRoots(root).catch(() => []);
    caches.set(key, cached);
    void cached.then((roots) => {
      if (!roots.length && caches.get(key) === cached) caches.delete(key);
    });
  }
  return cached;
}

/** Drops the static folders read, and what navigation remembers of them (if it was answered from them). */
export function forgetStaticFiles() {
  caches.clear();
  knownRoots.clear();
  if (!used) return;
  used = false;
  invalidateNavigationProviders();
}

/** Whether a change of `path` can change the project's static files. */
export const isStaticFilesChange = (path: string) => {
  const normalized = ipcPath(path);
  if (installed(normalized)) return false;
  if (STATIC_SEGMENT.test(normalized) || isSettings(normalized) || /(?:^|\/)manage\.py$/.test(normalized)) return true;
  return [...knownRoots].some((root) => normalized === root || normalized.startsWith(`${root}/`));
};

async function listStaticOptions(roots: readonly string[], prefix: string): Promise<Completion[] | null> {
  if (prefix.startsWith("/") || prefix.split("/").includes("..")) return null;
  const slash = prefix.lastIndexOf("/");
  const dirPart = slash < 0 ? "" : prefix.slice(0, slash + 1);
  const namePrefix = prefix.slice(slash + 1);
  const subdir = dirPart.replace(/\/+$/, "");
  const listings = await Promise.all(
    roots.map((root) => call(commands.fsReadDir(subdir ? `${root}/${subdir}` : root)).catch(() => [])),
  );
  const found = new Map<string, { label: string; dir: boolean }>();
  for (const entries of listings) {
    for (const entry of entries) {
      if (entry.ignored || entry.excluded) continue;
      const name = entry.name;
      if (!name || name === "." || name === "..") continue;
      if (name.startsWith(".") && !namePrefix.startsWith(".")) continue;
      if (!name.startsWith(namePrefix)) continue;
      const isDir = entry.kind === "dir" || (entry.kind === "symlink" && entry.targetKind === "dir");
      const label = `${dirPart}${name}${isDir ? "/" : ""}`;
      if (!found.has(label)) found.set(label, { label, dir: isDir });
    }
  }
  if (!found.size) return null;
  return [...found.values()]
    .sort((a, b) => Number(b.dir) - Number(a.dir) || comparePaths(a.label, b.label))
    .map(({ label, dir }) => ({ label, type: dir ? "folder" : "file", boost: 50 }));
}

/** Static file paths completing the quoted path of a `{% static %}` tag. */
export async function djangoStaticCompletion(ctx: CompletionContext): Promise<CompletionResult | null> {
  if (ctx.aborted) return null;
  // Cheap gate before copying and parsing the document. Django's own template lexer matches tags
  // with a single-line regex (no DOTALL), so a `{%` on an earlier line cannot open the static tag
  // under the caret; the grammar's `\s` only matched such invalid multi-line tags by accident.
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = ctx.state.sliceDoc(line.from, ctx.pos);
  const start = before.lastIndexOf("{%");
  if (start < 0 || before.includes("%}", start) || !STATIC_TAG_HEAD.test(before.slice(start))) return null;
  const doc = ctx.state.doc;
  const text = templateText(doc);
  const tree = templateTree(doc);
  const ref = staticRefAt(text, ctx.pos, tree);
  if (!ref) return null;
  const prefix = text.slice(ref.from, ctx.pos);
  if (prefix.includes("%}") || /[\r\n]/.test(prefix)) return null;
  const roots = await projectStaticRoots();
  if (ctx.aborted || !roots.length) return null;
  const options = await listStaticOptions(roots, prefix);
  if (ctx.aborted || !options) return null;
  return {
    from: ref.from,
    to: ctx.pos,
    validFor: /^[^/"'\r\n]*$/,
    options,
  };
}

export function djangoStaticCompletionExtension(doc: EditorDocContext): Extension {
  return doc.language === "django-html" && !doc.virtual && !doc.readOnly
    ? EditorState.languageData.of(() => [{ openideaCompletion: djangoStaticCompletion }])
    : [];
}

/** Whether the folder at `path` exists. */
export async function staticFolderExists(path: string): Promise<boolean> {
  const slash = path.lastIndexOf("/");
  if (slash <= 0) return false;
  const entries = await call(commands.fsReadDir(path.slice(0, slash))).catch(() => []);
  const name = path.slice(slash + 1);
  return entries.some((entry) => entry.name === name && (entry.kind === "dir" || entry.targetKind === "dir"));
}

/** Whether the file at `path` exists (a folder of the same name does not count). */
export async function staticFileExists(path: string): Promise<boolean> {
  const slash = path.lastIndexOf("/");
  if (slash <= 0) return false;
  const dir = path.slice(0, slash);
  const name = path.slice(slash + 1);
  if (!name) return false;
  const entries = await call(commands.fsReadDir(dir)).catch(() => []);
  return entries.some((entry) => entry.name === name && entry.kind !== "dir" && entry.targetKind !== "dir");
}

/** A `{% static %}` name as a path relative to a static root, or null for empty, trailing-slash and `..` names. */
export function relativeStaticPath(name: string): string | null {
  const portable = name.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!portable || portable.endsWith("/")) return null;
  const parts = portable.split("/").filter((part) => part !== "" && part !== ".");
  if (!parts.length || parts.some((part) => part === "..")) return null;
  return parts.join("/");
}

/** Go to Declaration on the quoted path of a `{% static %}` tag: the matching static files. */
export async function djangoStaticNavigation(text: string, offset: number): Promise<NavigationMatch | null> {
  const ref = staticRefAt(text, offset);
  if (!ref) return null;
  const name = relativeStaticPath(ref.name);
  if (!name) return null;
  const roots = await projectStaticRoots();
  if (!roots.length) return null;
  const paths = await Promise.all(
    roots.map(async (root) => {
      const path = `${root}/${name}`;
      return (await staticFileExists(path)) ? path : null;
    }),
  );
  const targets: NavigationMatch["targets"] = [];
  for (const path of paths) {
    if (!path) continue;
    targets.push({ path, range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } }, name: path });
  }
  return targets.length ? { from: ref.from, to: ref.to, targets } : null;
}
