/**
 * ASP.NET Core's file conventions, for Navigate › Related Symbol and for Go to Declaration on
 * the names in views and controllers. MVC views are `Views/<Controller>/<Action>.cshtml`, with
 * `Views/Shared` for partials and layouts, all under `Areas/<Area>/` in an area. Razor Pages are
 * `Pages/…/<Name>.cshtml` beside their page model (`<Name>.cshtml.cs`). A view, page or component
 * may have scoped CSS and JavaScript beside it (`Index.cshtml.css`, `Counter.razor.js`).
 */

import { codeOnly, csharpMethods, type CSharpMethod } from "./csharp";

export interface AspNetFs {
  /** The file names in `dir`, or null when it doesn't exist. */
  list(dir: string): Promise<string[] | null>;
  /** The folder names in `dir`. */
  dirs(dir: string): Promise<string[]>;
  read(path: string): Promise<string | null>;
}

export type AspNetGroup =
  | "view"
  | "controller"
  | "page"
  | "pageModel"
  | "codeBehind"
  | "component"
  | "styles"
  | "script";

export interface AspNetTarget {
  path: string;
  group: AspNetGroup;
  /** 0-based; the file's start when absent. */
  line?: number;
  col?: number;
  label?: string;
}

/** Where a file sits in an ASP.NET Core project. `root` is the app's content root, never an area. */
export type AspNetFile =
  | { kind: "controller"; root: string; area: string | null; controller: string }
  | { kind: "view"; root: string; area: string | null; controller: string | null; dir: string }
  | { kind: "page"; root: string; area: string | null; dir: string };

const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/"));
const baseOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** `/app/Areas/Admin` → the app and the area. */
function splitArea(dir: string): { root: string; area: string | null } {
  const m = /^(.*)\/Areas\/([^/]+)$/.exec(dir);
  return m ? { root: m[1]!, area: m[2]! } : { root: dir, area: null };
}

export function aspNetFile(path: string): AspNetFile | null {
  let m = /^(.*)\/Controllers\/(?:[^/]+\/)*([A-Za-z_]\w*)Controller\.cs$/.exec(path);
  if (m) return { kind: "controller", ...splitArea(m[1]!), controller: m[2]! };
  m = /^(.*)\/Views\/(?:([^/]+)\/)?[^/]+\.cshtml$/.exec(path);
  if (m) {
    const controller = m[2] && m[2] !== "Shared" ? m[2] : null;
    return { kind: "view", ...splitArea(m[1]!), controller, dir: dirOf(path) };
  }
  m = /^(.*)\/Pages\/(?:[^/]+\/)*[^/]+\.cshtml$/.exec(path);
  if (m) return { kind: "page", ...splitArea(m[1]!), dir: dirOf(path) };
  return null;
}

/** The app or area folder `file` belongs to. */
const scope = (file: { root: string; area: string | null }) =>
  file.area ? `${file.root}/Areas/${file.area}` : file.root;

// ---- controllers ----

/** The action method holding `offset` (with its attributes), if any: not a helper, property or field. */
function actionMethodAt(text: string, offset: number): CSharpMethod | undefined {
  return csharpMethods(text).find((m) => m.action && offset >= m.from && offset <= m.to);
}

/** The action at `offset` (see `actionMethodAt`). */
export function actionAt(text: string, offset: number): string | null {
  return actionMethodAt(text, offset)?.action ?? null;
}

/** The 0-based line and column of the method answering to `action` in `text`. */
export function actionPosition(text: string, action: string): { line: number; col: number } | undefined {
  const methods = csharpMethods(text);
  // `Edit` before `EditAsync`: they are two actions when the app keeps the suffix.
  const method =
    methods.find((m) => m.action === action && !m.asyncAction) ??
    methods.find((m) => m.action === action || m.asyncAction === action);
  return method && { line: method.line, col: Math.max(method.col, 0) };
}

/** `View(`, `PartialView(`: calls that render a view, named by their first argument. */
const VIEW_CALL = /\b(?:View|PartialView)\s*\(/g;

/**
 * The views `method` of `text` renders by name: real calls whose whole first argument is a string
 * literal (`View("Edit")`, `PartialView("_Row", row)`), not `View("Edit" + suffix)`, nor calls
 * in comments or strings.
 */
function namedViews(text: string, method: CSharpMethod, code = codeOnly(text)): string[] {
  const names: string[] = [];
  for (const call of code.slice(method.from, method.to).matchAll(VIEW_CALL)) {
    const after = method.from + call.index + call[0].length;
    const literal = /^\s*"([^"\\\n]+)"\s*[,)]/.exec(text.slice(after, after + 300));
    if (literal) names.push(literal[1]!);
  }
  return names;
}

/** The action of `text` that renders the view `name` by name (`return View("Confirmation", …)`). */
function rendererOf(text: string, name: string): { line: number; col: number; action: string } | undefined {
  const code = codeOnly(text);
  const method = csharpMethods(text).find(
    (m) => m.action && namedViews(text, m, code).some((view) => view.replace(/^.*\/|\.cshtml$/g, "") === name),
  );
  return method?.action ? { line: method.line, col: Math.max(method.col, 0), action: method.action } : undefined;
}

async function exists(fs: AspNetFs, path: string): Promise<boolean> {
  return (await fs.list(dirOf(path)))?.includes(baseOf(path)) ?? false;
}

/** At most this many folders under `Controllers` are looked in. */
const CONTROLLER_FOLDERS = 200;

/** `<Controller>Controller.cs` in the `Controllers` folder of `dir` or one below it, nearest first. */
async function findController(fs: AspNetFs, dir: string, controller: string): Promise<string | null> {
  const name = `${controller}Controller.cs`;
  const queue = [`${dir}/Controllers`];
  for (let seen = 0; queue.length && seen < CONTROLLER_FOLDERS; seen++) {
    const folder = queue.shift()!;
    // oxlint-disable-next-line no-await-in-loop -- breadth first: the nearest one wins
    const [files, folders] = await Promise.all([fs.list(folder), fs.dirs(folder)]);
    if (files?.includes(name)) return `${folder}/${name}`;
    queue.push(...folders.sort().map((f) => `${folder}/${f}`));
  }
  return null;
}

/**
 * `<Controller>Controller.cs` of the app or area, at the method of `action` when it has one, or
 * else at the action that renders the view `view` by name.
 */
export async function controllerTarget(
  fs: AspNetFs,
  file: { root: string; area: string | null },
  controller: string,
  action: string | null,
  view: string | null = null,
): Promise<AspNetTarget | null> {
  const path = await findController(fs, scope(file), controller);
  const text = path && (await fs.read(path));
  if (!path || text === null) return null;
  const name = `${controller}Controller`;
  const at = action ? actionPosition(text, action) : undefined;
  if (at) return { path, group: "controller", line: at.line, col: at.col, label: `${name}.${action}` };
  const renderer = view ? rendererOf(text, view) : undefined;
  if (renderer)
    return { path, group: "controller", line: renderer.line, col: renderer.col, label: `${name}.${renderer.action}` };
  return { path, group: "controller", label: name };
}

// ---- views and pages ----

/** `a/b/../c` → `a/c`. */
function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") out.pop();
    else if (part !== ".") out.push(part);
  }
  return out.join("/");
}

/**
 * The view, partial or layout `name` stands for, seen from `file`, as the view engine looks for
 * it: an app-relative path (`~/Views/Shared/_Nav.cshtml`), a path relative to the file, or a name
 * searched in the controller's views, then the shared ones (an area's before the app's); from a
 * page, in its folder and those above it in `Pages`, then `Pages/Shared` and `Views/Shared`.
 */
export async function findView(
  fs: AspNetFs,
  file: AspNetFile,
  name: string,
  controller: string | null = file.kind === "page" ? null : file.controller,
): Promise<string | null> {
  if (/^~?\//.test(name)) {
    const path = `${file.root}/${name.replace(/^~?\//, "")}`;
    return (await exists(fs, path)) ? path : null;
  }
  const from = file.kind === "controller" ? `${scope(file)}/Controllers` : file.dir;
  if (name.endsWith(".cshtml")) {
    const path = normalize(`${from}/${name}`);
    return (await exists(fs, path)) ? path : null;
  }
  const dirs: string[] = [];
  if (file.kind === "page") {
    for (let dir = file.dir; dir.length >= `${scope(file)}/Pages`.length; dir = dirOf(dir)) dirs.push(dir);
    dirs.push(`${scope(file)}/Pages/Shared`);
  }
  for (const base of file.area ? [scope(file), file.root] : [file.root]) {
    if (controller && base === scope(file)) dirs.push(`${base}/Views/${controller}`);
    dirs.push(`${base}/Views/Shared`);
  }
  for (const dir of dirs) {
    const path = `${dir}/${name}.cshtml`;
    // oxlint-disable-next-line no-await-in-loop -- the view engine's order: the first one found wins
    if (await exists(fs, path)) return path;
  }
  return null;
}

/**
 * The page an `asp-page` value names, from `file`, in `area` (`asp-area`; `""` is the app's, and
 * without one it is the file's own): absolute in `Pages` (`/Privacy`, never a folder's `Index`),
 * or relative to the current page (`./Edit`, `../Index`, `Edit`), which only a page has.
 */
export async function findPage(
  fs: AspNetFs,
  file: AspNetFile,
  page: string,
  area?: string | null,
): Promise<string | null> {
  const inArea = area === undefined ? file.area : area || null;
  const pages = `${scope({ root: file.root, area: inArea })}/Pages`;
  let path: string;
  if (page.startsWith("/")) path = `${pages}${page}.cshtml`;
  else if (file.kind === "page" && inArea === file.area) path = normalize(`${file.dir}/${page}.cshtml`);
  else return null;
  if (!path.startsWith(`${pages}/`) || page.endsWith("/")) return null;
  return (await exists(fs, path)) ? path : null;
}

// ---- related files ----

/** A Razor file and the files beside it that go with it (`.cshtml.cs`, `.razor.css`, `.razor.js`…). */
const COMPANION = /^(.*\.(?:cshtml|razor))(?:\.(cs|css|js))?$/;

async function companions(fs: AspNetFs, path: string): Promise<AspNetTarget[]> {
  const m = COMPANION.exec(path);
  if (!m) return [];
  const markup = m[1]!;
  const razor = markup.endsWith(".razor");
  const names = (await fs.list(dirOf(markup))) ?? [];
  const out: AspNetTarget[] = [];
  const add = (candidate: string, group: AspNetGroup) => {
    if (candidate !== path && names.includes(baseOf(candidate))) out.push({ path: candidate, group });
  };
  add(markup, razor ? "component" : aspNetFile(markup)?.kind === "page" ? "page" : "view");
  add(`${markup}.cs`, razor ? "codeBehind" : "pageModel");
  add(`${markup}.css`, "styles");
  add(`${markup}.js`, "script");
  return out;
}

/**
 * The views of the controller in `text`: those of the action at `offset` (its own, and those it
 * names, `View("Edit")`), or else all of them.
 */
async function views(fs: AspNetFs, file: AspNetFile & { kind: "controller" }, text: string, offset: number) {
  const dir = `${scope(file)}/Views/${file.controller}`;
  const names = ((await fs.list(dir)) ?? []).filter((n) => n.endsWith(".cshtml")).sort();
  const method = actionMethodAt(text, offset);
  const own: string[] = [];
  if (method?.action) {
    // A view named with the suffix means the app keeps it: `Index.cshtml` is then another action's.
    const view = [method.asyncAction, method.action].find((name) => name && names.includes(`${name}.cshtml`));
    if (view) own.push(`${dir}/${view}.cshtml`);
    // The method at the caret: overloads (`GET` and `POST` `Book`) render different views.
    for (const name of namedViews(text, method)) {
      // oxlint-disable-next-line no-await-in-loop -- few names, each looked up as the view engine does
      const view = await findView(fs, file, name);
      if (view && !own.includes(view)) own.push(view);
    }
  }
  return (own.length ? own : names.map((n) => `${dir}/${n}`)).map((path): AspNetTarget => ({ path, group: "view" }));
}

/** The view's action: its file name; partials (`_Form`) and layouts have none. */
const viewAction = (path: string) => {
  const name = baseOf(path).replace(/\.cshtml$/, "");
  return name.startsWith("_") ? null : name;
};

export async function aspNetTargets(path: string, text: string, offset: number, fs: AspNetFs): Promise<AspNetTarget[]> {
  const out = await companions(fs, path);
  // A view's or page's own files count as it: `Index.cshtml.cs` is the page `Index.cshtml`'s.
  const markup = path.replace(/(\.cshtml)\.(?:cs|css|js)$/, "$1");
  const file = aspNetFile(markup);
  if (file?.kind === "controller") out.unshift(...(await views(fs, file, text, offset)));
  if (file?.kind === "view" && file.controller) {
    const view = baseOf(markup).replace(/\.cshtml$/, "");
    const target = await controllerTarget(fs, file, file.controller, viewAction(markup), view);
    if (target) out.unshift(target);
  }
  return out;
}
