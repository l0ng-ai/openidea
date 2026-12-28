/**
 * Template names in Jinja2 `extends` / `include` / `import` / `from` tags and in Flask's,
 * FastAPI's and Django's rendering calls (and Django's `inclusion_tag`, `template_name` and admin
 * templates): completion and go to definition. Python names resolve in the project's `templates`
 * folder first, as Django's project templates loader does; tag names resolve against the file's
 * own `templates` folder (or declared Flask `template_folder`), then the closest ones. Flask
 * `Flask(..., template_folder=...)` and `Blueprint(..., template_folder=...)` folders are read too.
 */
import { EditorState, type Extension } from "@codemirror/state";
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import {
  invalidateNavigationProviders,
  libraryRootPaths,
  type EditorDocContext,
  type NavigationMatch,
} from "@/editor/api";
import { call, commands, emitLocalIdeEvent, IpcError, nextRequestId, type SearchQuery } from "@/platform/ipc";
import { ipcPath, isAbsolutePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { streamSearch } from "@/platform/textSearch";
import { editorService } from "@/workbench/contributions";

/** How far back a tag or call may begin before its string. */
const LOOKBACK = 400;
/** More files than this under `templates` folders are not offered. */
const LIMIT = 5000;
/** How many Python files with `template_folder` are read for Flask template folders. */
const ROOT_MATCHES = 2000;
/** Installed packages and dependencies are not project templates. */
const EXCLUDED_PATH = /\/(?:site-packages|node_modules|\.venv|venv)\//;

/** What may stand between a tag's keyword and a template name: a list, or a conditional's `else`. */
const TAG =
  /\{%[-+]?\s*(?:(?:extends|include)(?:\s*|\s*[[(](?:\s*(["'])[^"'\n]*\1\s*,)*\s*|\s(?:(?!%\})[\s\S])*?\belse\s+)|(?:import|from)\s*)$/;

/** Python template name calls and `template_name` attributes, as `pythonTemplateRefs` reads them. */
const PY_CALLS = String.raw`(?:render_to_string|render_template|stream_template|get_or_select_template|get_template|select_template)`;
const PY_LIST = String.raw`(?:[\[(]\s*(?:(?:"[^"\n]*"|'[^'\n]*')\s*,)*\s*)?`;
const PY_KEYWORD = String.raw`(?:template_name_or_list|template_name|template|name)\s*=\s*`;
const PY_ARGS = String.raw`(?:[^()]|\([^()]*\))*?`;
const PY_FIRST_ARG = String.raw`(?:[^,()]|\([^()]*\))+`;
const PY_RENDER_CALL = String.raw`(?:^|[^\w.]|\bshortcuts\.)render\s*\(`;
const PY_RESPONSE_CALL = String.raw`\bTemplateResponse\s*\(`;
const PY_CALL_OPEN = String.raw`(?:${PY_RENDER_CALL}|${PY_RESPONSE_CALL}|\b${PY_CALLS}\s*\()`;
const CALL = [
  new RegExp(String.raw`\b${PY_CALLS}\s*\(\s*${PY_LIST}$`),
  new RegExp(String.raw`${PY_RENDER_CALL}\s*${PY_FIRST_ARG}\s*,\s*${PY_LIST}$`),
  new RegExp(String.raw`${PY_RESPONSE_CALL}\s*${PY_LIST}$`),
  new RegExp(String.raw`${PY_RESPONSE_CALL}\s*${PY_FIRST_ARG}\s*,\s*${PY_LIST}$`),
  new RegExp(String.raw`${PY_CALL_OPEN}\s*(?:${PY_ARGS}[\s,]\s*)?${PY_KEYWORD}${PY_LIST}$`),
];
const INCLUSION_TAG = new RegExp(String.raw`\binclusion_tag\s*\(\s*(?:filename\s*=\s*)?${PY_LIST}$`);
/** Django's attributes and parameters that hold a template name: its views', forms' and admin's. */
const DJANGO_NAME =
  "(?:(?:(?:html_)?email_|subject_)?template_name|(?:add_form|change_form|change_list|change_user_password|delete_confirmation|delete_selected_confirmation|object_history|popup_response|index|app_index|login|logout|password_change|password_change_done)_template)";
/** Its annotation. Commas only inside brackets: a comma outside them starts the next parameter. */
const TYPE = `[\\w .|"']+(?:\\[[^\\n=:()]*\\][\\w .|"']*)?`;
/** A name given a value, with an annotation only where a declaration can stand. */
const ASSIGNED = new RegExp(`(?:\\b${DJANGO_NAME}|(?:^|[\\n(,])\\s*${DJANGO_NAME}\\s*:${TYPE})\\s*=\\s*$`);

export const isTemplateSource = (language: string) =>
  language === "jinja" || language === "jinja-html" || language === "python";

/** Whether `name` is a relative template name that may be created under `templates/`. */
export function isTemplateName(name: string): boolean {
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  if (/^[A-Za-z]:/.test(name)) return false;
  return !name.split("/").includes("..");
}

/** The project's `templates/<name>` path, or null for a name that may not be created there. */
export function createTemplatePath(root: string, name: string): string | null {
  if (!isTemplateName(name)) return null;
  const base = ipcPath(root).replace(/\/+$/, "");
  return base ? `${base}/templates/${name}` : null;
}

/** Creates `<root>/templates/<name>` empty and opens it. */
export async function createTemplate(root: string, name: string): Promise<string> {
  const path = createTemplatePath(root, name);
  if (!path) throw new Error(`Invalid template name: ${name}`);
  const dir = path.slice(0, path.lastIndexOf("/"));
  try {
    await call(commands.fsCreateDir(dir));
  } catch (e) {
    if (!(e instanceof IpcError && e.kind === "alreadyExists")) throw e;
  }
  await call(commands.fsCreateFile(path));
  emitLocalIdeEvent({ type: "fsChanged", created: [path], modified: [], removed: [] });
  await editorService().openFile(path, { focus: true });
  return path;
}

/** How many files of installed packages are read for one template name. */
const PACKAGE_MATCHES = 50;
const INSTALLED = /[\\/](?:site|dist)-packages[\\/]?$/;

/**
 * The names among `names` that a file outside the project's `templates` folders may answer: an
 * installed package's template (`admin/base_site.html`), or a file of the project in a folder that
 * `TEMPLATES` names. All of them while the project's packages are not known.
 */
export async function templatesElsewhere(names: ReadonlySet<string>): Promise<Set<string>> {
  const packages = libraryRootPaths().filter((path) => INSTALLED.test(path));
  if (!packages.length) return new Set(names);
  const found = new Set<string>();
  await Promise.all(
    [...names].map(async (name) => {
      const [own, installed] = await Promise.all([
        call(commands.findFilesNamed(name.slice(name.lastIndexOf("/") + 1))),
        call(commands.findLibraryFiles(packages, `templates/${name}`, PACKAGE_MATCHES)),
      ]).catch(() => [null, null]);
      if (
        !own ||
        !installed ||
        own.some((path) => ipcPath(String(path)).endsWith(`/${name}`)) ||
        installed.some((match) => ipcPath(String(match.path)).endsWith(`/templates/${name}`))
      )
        found.add(name);
    }),
  );
  return found;
}

/** Whether a string opening right after `before` names a template. */
const namesTemplate = (language: string, before: string) => {
  const text = before.slice(-LOOKBACK);
  return language === "python"
    ? CALL.some((pattern) => pattern.test(text)) || INCLUSION_TAG.test(text) || ASSIGNED.test(text)
    : TAG.test(text);
};

/** The template name string around `offset` of `text`. */
export function templateNameAt(
  language: string,
  text: string,
  offset: number,
): { name: string; from: number; to: number } | null {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  const end = text.indexOf("\n", offset);
  for (const m of text.slice(start, end < 0 ? text.length : end).matchAll(/(["'])([^"'\n]*)\1/g)) {
    const from = start + m.index + 1;
    const to = from + m[2]!.length;
    if (offset >= from && offset <= to && namesTemplate(language, text.slice(0, from - 1)))
      return { name: m[2]!, from, to };
  }
  return null;
}

const folder = (path: string) => {
  const at = path.lastIndexOf("/");
  return at < 0 ? "" : path.slice(0, at);
};

/** A `/`-separated path without `.` or `..` segments and without a trailing slash. */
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
  return `${leading}${parts.join("/")}`.replace(/\/+$/, "");
}

const normalizeRoots = (roots: readonly string[]): string[] => [
  ...new Set(roots.map(normalizePath).filter((root) => root !== "")),
];

/** The value of a one-line Python string literal (`"x"`, `r'x'`), else null. */
function stringLiteral(value: string): string | null {
  const s = value.trim();
  const head = /^([rRuU]?)(["'])/.exec(s);
  if (!head) return null;
  const raw = head[1] === "r" || head[1] === "R";
  const quote = head[2]!;
  let out = "";
  for (let i = head[0].length; i < s.length; i++) {
    const c = s[i]!;
    if (c === "\n" || c === "\r") return null;
    if (c === quote) return i === s.length - 1 ? out : null;
    if (c !== "\\") {
      out += c;
      continue;
    }
    if (i + 1 >= s.length) return null;
    const next = s[i + 1]!;
    if (next === "\n" || next === "\r") return null;
    if (raw) {
      out += c + next;
      i++;
      continue;
    }
    const escapes: Record<string, string> = { "\\": "\\", "'": "'", '"': '"', n: "\n", r: "\r", t: "\t" };
    out += escapes[next] ?? c + next;
    i++;
  }
  return null;
}

/** `code` with comments blanked, `bare` with string contents blanked too; same length. */
function pyMasks(src: string): { code: string; bare: string } {
  let code = "";
  let bare = "";
  for (let i = 0; i < src.length;) {
    const c = src[i]!;
    if (c === "#") {
      const end = src.indexOf("\n", i);
      const n = (end < 0 ? src.length : end) - i;
      code += " ".repeat(n);
      bare += " ".repeat(n);
      i += n;
    } else if (c === '"' || c === "'") {
      const quote = src.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      let j = i + quote.length;
      while (j < src.length && !src.startsWith(quote, j) && (quote.length === 3 || src[j] !== "\n"))
        j += src[j] === "\\" ? 2 : 1;
      j = Math.min(src.length, j + quote.length);
      code += src.slice(i, j);
      bare += quote + src.slice(i + quote.length, j - quote.length).replace(/[^\n]/g, " ") + quote;
      i = j;
    } else {
      code += c;
      bare += c;
      i++;
    }
  }
  return { code, bare: bare.slice(0, src.length) };
}

interface PyArg {
  key: string | null;
  value: string;
}

/** The top-level arguments of the call whose `(` is at `open`. */
function callArgs(code: string, bare: string, open: number): PyArg[] {
  const args: PyArg[] = [];
  let depth = 0;
  let start = open + 1;
  const push = (end: number) => {
    const raw = code.slice(start, end);
    const kw = /^(\s*)([A-Za-z_]\w*)\s*=(?!=)\s*/.exec(raw);
    const lead = kw ? kw[0].length : raw.length - raw.trimStart().length;
    const value = raw.slice(lead).trimEnd();
    if (value) args.push({ key: kw ? kw[2]! : null, value });
  };
  for (let i = open + 1; i < bare.length; i++) {
    const c = bare[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) {
        push(i);
        break;
      }
      depth--;
    } else if (c === "," && depth === 0) {
      push(i);
      start = i + 1;
    }
  }
  return args;
}

/** A `Flask(...)`, `Quart(...)` or `Blueprint(...)` call. */
const FLASK_CALL = /(?:^|[^\w.])(?:[A-Za-z_]\w*\.)*(Flask|Quart|Blueprint)\s*\(/g;

/**
 * The template folders declared by `Flask(...)`, `Quart(...)` and `Blueprint(...)` calls in a
 * Python file, absolute and normalized. Relative folders are relative to the file's folder.
 */
export function flaskTemplateFolders(path: string, source: string): string[] {
  const { code, bare } = pyMasks(source);
  const base = folder(ipcPath(path));
  const out: string[] = [];
  FLASK_CALL.lastIndex = 0;
  for (const m of bare.matchAll(FLASK_CALL)) {
    const open = m.index + m[0].length - 1;
    const arg = callArgs(code, bare, open).find((candidate) => candidate.key === "template_folder");
    if (!arg) continue;
    const literal = stringLiteral(arg.value);
    if (!literal) continue;
    const portable = literal.replace(/\\/g, "/");
    const resolved = isAbsolutePath(portable)
      ? normalizePath(portable)
      : normalizePath(base ? `${base}/${portable}` : portable);
    if (resolved && resolved !== "/") out.push(resolved);
  }
  return [...new Set(out)];
}

let rootsCache: Promise<string[]> | null = null;
let knownRoots: string[] = [];
let extraRoots: string[] = [];
const rootFilesCache = new Map<string, Promise<string[]>>();
/** Python files that mention `template_folder`, for change detection. */
const rootSources = new Set<string>();

function rememberRoots(roots: readonly string[]) {
  if (!roots.length) return;
  const all = new Set(knownRoots);
  for (const root of roots) all.add(root);
  knownRoots = [...all];
}

async function readTexts(paths: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!paths.length) return out;
  try {
    const batch = await call(commands.fsReadTexts([...paths])).catch(() => null);
    if (Array.isArray(batch)) {
      paths.forEach((path, i) => {
        const text = batch[i];
        if (typeof text === "string") out.set(path, text);
      });
      if (out.size === paths.length) return out;
    }
  } catch {
    // Fall back to single reads.
  }
  const missing = paths.filter((path) => !out.has(path));
  const single = await Promise.all(
    missing.map((path) =>
      Promise.resolve()
        .then(() => call(commands.fsReadText(path)))
        .catch(() => null),
    ),
  );
  missing.forEach((path, i) => {
    const text = single[i];
    if (typeof text === "string") out.set(path, text);
  });
  return out;
}

async function discoverFlaskRoots(): Promise<string[]> {
  const sources: string[] = [];
  const query: SearchQuery = {
    pattern: "template_folder",
    isRegex: false,
    caseSensitive: true,
    wholeWord: false,
    include: ["*.py"],
    exclude: [],
    scope: { kind: "project" },
    maxMatches: ROOT_MATCHES,
    skipLargeFiles: true,
  };
  await streamSearch(nextRequestId(), query, (file) => {
    sources.push(ipcPath(String(file.path)));
  }).catch(() => null);
  const files = [...new Set(sources)].filter((path) => !EXCLUDED_PATH.test(path));
  if (!files.length) return [];
  const texts = await readTexts(files);
  const roots: string[] = [];
  for (const path of files) {
    rootSources.add(path);
    const text = texts.get(path);
    if (text === undefined) continue;
    roots.push(...flaskTemplateFolders(path, text));
  }
  const found = [...new Set(roots)].sort();
  const { project } = useProject.getState();
  if (!project) return found;
  // A declared path may lead anywhere on the computer: only the project's folders are listed.
  const projects = (project.workspace?.projects ?? [project.root]).map(normalizePath);
  return found.filter((root) => projects.some((p) => root === p || root.startsWith(`${p}/`)));
}

/** The Flask and Blueprint `template_folder=` folders of the project, absolute and normalized. */
export function flaskTemplateRoots(): Promise<string[]> {
  const read = (rootsCache ??= discoverFlaskRoots().catch(() => []));
  void read.then((found) => {
    if (rootsCache !== read) return;
    rememberRoots(found);
  });
  return read;
}

async function walkFiles(dir: string, out: string[], limit: number): Promise<void> {
  if (out.length >= limit) return;
  const entries = await call(commands.fsReadDir(dir)).catch(() => []);
  for (const entry of entries) {
    if (out.length >= limit) break;
    const path = `${dir}/${entry.name}`;
    if (entry.ignored || entry.excluded || EXCLUDED_PATH.test(`${path}/`)) continue;
    if (entry.kind === "dir") {
      // oxlint-disable-next-line no-await-in-loop -- each subdirectory is read in order up to the limit
      await walkFiles(path, out, limit);
    } else out.push(path);
  }
}

async function queryRoot(root: string, query: string): Promise<string[]> {
  const matches = await call(commands.findFiles(query, LIMIT)).catch(() => []);
  return matches
    .map((m) => ipcPath(String(m.path)))
    .filter((path) => path.startsWith(`${root}/`) && !EXCLUDED_PATH.test(path));
}

async function listRoot(root: string): Promise<string[]> {
  const projectRootPath = useProject.getState().project?.root;
  const base = projectRootPath ? normalizePath(projectRootPath) : "";
  if (base && root.startsWith(`${base}/`)) {
    const found = await queryRoot(root, `${root.slice(base.length + 1)}/`);
    if (found.length) return found;
  }
  const found = await queryRoot(root, `${root}/`);
  if (found.length) return found;
  const out: string[] = [];
  await walkFiles(root, out, LIMIT);
  return out;
}

function filesUnderRoot(root: string): Promise<string[]> {
  const cached = rootFilesCache.get(root);
  if (cached) return cached;
  const read = listRoot(root).catch(() => []);
  rootFilesCache.set(root, read);
  return read;
}

async function loadTemplateFiles(): Promise<string[]> {
  const extra = [...extraRoots];
  const [declared, defaults] = await Promise.all([
    flaskTemplateRoots(),
    (async () => {
      try {
        const matches = await call(commands.findFiles("templates/", LIMIT));
        return matches.map((m) => ipcPath(String(m.path)));
      } catch {
        return [];
      }
    })(),
  ]);
  const files = new Set(defaults.filter((path) => path.includes("/templates/") && !EXCLUDED_PATH.test(path)));
  const roots = normalizeRoots([...declared, ...extra]);
  const lists = await Promise.all(roots.map((root) => filesUnderRoot(root)));
  for (const list of lists) for (const path of list) files.add(path);
  return [...files];
}

function rootOf(path: string, roots: readonly string[]): { root: string; name: string } | null {
  let best: { root: string; name: string } | null = null;
  for (const root of roots) {
    if (!path.startsWith(`${root}/`)) continue;
    const name = path.slice(root.length + 1);
    if (name && (!best || root.length > best.root.length)) best = { root, name };
  }
  return best;
}

/** The name a loader of its template root knows the file at `path` by. */
export function templateName(path: string, roots: readonly string[] = knownRoots): string | null {
  const custom = rootOf(path, normalizeRoots(roots));
  if (custom) return custom.name;
  const at = path.lastIndexOf("/templates/");
  return at < 0 ? null : path.slice(at + "/templates/".length);
}

/**
 * The files `name` means in the file at `from`: the one in its own `templates` folder (or declared
 * Flask template folder), else those of the closest folders (a blueprint's template extending the
 * application's).
 */
export function resolveTemplate(
  name: string,
  from: string,
  files: readonly string[],
  roots: readonly string[] = knownRoots,
): string[] {
  if (!name || name.startsWith("/") || name.split("/").includes("..")) return [];
  const normalized = normalizeRoots(roots);
  const found = files.filter(
    (f) => f.endsWith(`/templates/${name}`) || normalized.some((root) => f === `${root}/${name}`),
  );
  const ownCandidates = normalized
    .filter((root) => from.startsWith(`${root}/`))
    .sort((a, b) => b.length - a.length)
    .map((root) => `${root}/${name}`);
  const at = from.lastIndexOf("/templates/");
  if (at >= 0) ownCandidates.push(`${from.slice(0, at)}/templates/${name}`);
  for (const own of ownCandidates) if (found.includes(own)) return [own];
  const dirs = folder(from).split("/");
  const shared = (path: string) => {
    const other = path.split("/");
    let i = 0;
    while (i < dirs.length && dirs[i] === other[i]) i++;
    return i;
  };
  const best = Math.max(0, ...found.map(shared));
  return found.filter((f) => shared(f) === best);
}

/**
 * The name in the project's own `templates` folder when it holds it, else the file's own or
 * closest `templates` folder (Django's project templates come before the apps').
 */
export function resolveTemplateInProject(
  name: string,
  from: string,
  files: readonly string[],
  root: string | null,
  roots: readonly string[] = knownRoots,
): string[] {
  const base = resolveTemplate(name, ipcPath(from), files, roots);
  if (!base.length) return base;
  const baseRoot = root ? ipcPath(root).replace(/\/+$/, "") : "";
  const project = baseRoot ? `${baseRoot}/templates/${name}` : null;
  return project && files.includes(project) ? [project] : base;
}

let cache: Promise<string[]> | null = null;
/** Whether names were read since they were last forgotten: navigation answered from them. */
let used = false;

/**
 * Every file under a `templates` folder of the project or a declared Flask template folder
 * (plus any `roots`), installed packages left out.
 */
export function templateFiles(roots: readonly string[] = []): Promise<string[]> {
  used = true;
  const extra = normalizeRoots(roots);
  rememberRoots(extra);
  if (extra.length) {
    const known = normalizeRoots([...extraRoots, ...extra]);
    const added = known.length !== extraRoots.length;
    extraRoots = known;
    if (added && cache) {
      const prior = cache;
      const merged = prior.then(async (files) => {
        const lists = await Promise.all(extra.map((root) => filesUnderRoot(root)));
        const all = new Set(files);
        for (const list of lists) for (const path of list) all.add(path);
        return [...all];
      });
      cache = merged;
      void merged.then((files) => !files.length && cache === merged && (cache = null));
      return merged;
    }
  }
  const read = (cache ??= loadTemplateFiles());
  // Nothing found (the index may still be building): ask again next time.
  void read.then((files) => !files.length && cache === read && (cache = null));
  return read;
}

/** Drops the names; navigation is asked again only if it was answered from them. */
export function forgetTemplates() {
  cache = null;
  rootsCache = null;
  knownRoots = [];
  extraRoots = [];
  rootFilesCache.clear();
  rootSources.clear();
  if (!used) return;
  used = false;
  invalidateNavigationProviders();
}

/** Whether a change of `path` can affect the project's template files or declared template roots. */
export function isTemplateFilesChange(path: string): boolean {
  const value = ipcPath(path);
  if (/[\\/]templates(?:[\\/]|$)/.test(value)) return true;
  if (rootSources.has(value)) return true;
  return knownRoots.some((root) => value === root || value.startsWith(`${root}/`));
}

/** Whether a change of `path` is an edit of a Python file that declares template folders. */
export function isTemplateRootSource(path: string): boolean {
  return rootSources.has(ipcPath(path));
}

export async function templateNavigation(
  language: string,
  path: string,
  text: string,
  offset: number,
): Promise<NavigationMatch | null> {
  const at = templateNameAt(language, text, offset);
  if (!at) return null;
  const files = await templateFiles();
  const targets = (
    language === "python"
      ? resolveTemplateInProject(at.name, path, files, useProject.getState().project?.root ?? null)
      : resolveTemplate(at.name, ipcPath(path), files)
  ).map((target) => ({
    path: target,
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
    name: target,
  }));
  return targets.length ? { from: at.from, to: at.to, targets } : null;
}

export function templateCompletion(language: string, path: string) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - LOOKBACK), ctx.pos);
    const m = /(["'])([^"'\n]*)$/.exec(before);
    if (!m || !namesTemplate(language, before.slice(0, m.index))) return null;
    const files = await templateFiles();
    const self = ipcPath(path);
    const names = new Set(
      files
        .filter((f) => f !== self)
        .map((f) => templateName(f))
        .filter((name): name is string => name !== null && name !== ""),
    );
    if (ctx.aborted || !names.size) return null;
    return {
      from: ctx.pos - m[2]!.length,
      validFor: /^[^"'\n]*$/,
      // Above what the language server offers in the string.
      options: [...names].sort().map((label) => ({ label, type: "file", boost: 50 })),
    };
  };
}

export function templateCompletionExtension(doc: EditorDocContext): Extension {
  if (!isTemplateSource(doc.language) || doc.virtual || doc.readOnly) return [];
  const source = templateCompletion(doc.language, doc.path);
  return EditorState.languageData.of(() => [{ openideaCompletion: source }]);
}
