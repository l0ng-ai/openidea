/**
 * ASP.NET Core's file conventions, for Navigate › Related Symbol and for Go to Declaration on
 * the names in views and controllers. MVC views are `Views/<Controller>/<Action>.cshtml`, with
 * `Views/Shared` for partials and layouts, all under `Areas/<Area>/` in an area. Razor Pages are
 * `Pages/…/<Name>.cshtml` beside their page model (`<Name>.cshtml.cs`). A view, page or component
 * may have scoped CSS and JavaScript beside it (`Index.cshtml.css`, `Counter.razor.js`).
 */

export interface AspNetFs {
  /** The file names in `dir`, or null when it doesn't exist. */
  list(dir: string): Promise<string[] | null>;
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

/** A public method's name (`public async Task<IActionResult> Index(…)`), not a constructor's. */
const METHOD =
  /^\s*public\s+(?:(?:virtual|override|async|new|static|sealed)\s+)*([\w<>[\],.?]+(?:\s*<[^()]*>)?)\s+([A-Za-z_]\w*)\s*\(/;
const ACTION_NAME = /^\s*\[\s*ActionName\s*\(\s*"([^"]+)"/;
const TYPE_DECLARATION =
  /^\s*(?:(?:public|internal|private|protected|sealed|abstract|partial|static)\s+)*(?:class|record|struct|interface)\s/;

/** The action a method declared on line `i` of `lines` answers to: its `[ActionName]`, or its name. */
function actionNameAt(lines: string[], i: number): string | null {
  const m = METHOD.exec(lines[i]!);
  if (!m || /^(?:class|record|struct|interface)$/.test(m[1]!)) return null;
  for (let j = i - 1; j >= 0 && /^\s*\[/.test(lines[j]!); j--) {
    const named = ACTION_NAME.exec(lines[j]!);
    if (named) return named[1]!;
  }
  return m[2]!;
}

/** The action at the caret: the method whose declaration or body holds `offset`, if any. */
export function actionAt(text: string, offset: number): string | null {
  const lines = text.split("\n");
  const caret = text.slice(0, offset).split("\n").length - 1;
  // On an attribute line, the attributes belong to the method below them.
  let below = caret;
  while (below < lines.length - 1 && /^\s*\[/.test(lines[below]!)) below++;
  if (below > caret) {
    const action = actionNameAt(lines, below);
    if (action) return action;
  }
  for (let i = caret; i >= 0; i--) {
    const action = actionNameAt(lines, i);
    if (action) return action;
    if (TYPE_DECLARATION.test(lines[i]!)) return null;
  }
  return null;
}

/** The 0-based line and column of the method answering to `action` in `text`. */
export function actionPosition(text: string, action: string): { line: number; col: number } | undefined {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (actionNameAt(lines, i) !== action) continue;
    const name = METHOD.exec(lines[i]!)![2]!;
    const col = lines[i]!.search(new RegExp(`\\b${name}\\s*(?:<[^>]*>)?\\s*\\(`));
    return { line: i, col: Math.max(col, 0) };
  }
  return undefined;
}

async function exists(fs: AspNetFs, path: string): Promise<boolean> {
  return (await fs.list(dirOf(path)))?.includes(baseOf(path)) ?? false;
}

/** `<Controller>Controller.cs` of the app or area, with the method of `action` when it has one. */
export async function controllerTarget(
  fs: AspNetFs,
  file: { root: string; area: string | null },
  controller: string,
  action: string | null,
): Promise<AspNetTarget | null> {
  const path = `${scope(file)}/Controllers/${controller}Controller.cs`;
  const text = await fs.read(path);
  if (text === null) return null;
  const at = action ? actionPosition(text, action) : undefined;
  const name = `${controller}Controller`;
  return at
    ? { path, group: "controller", line: at.line, col: at.col, label: `${name}.${action}` }
    : { path, group: "controller", label: name };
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

/** The page a `asp-page` value names, from `file`: absolute in `Pages` (`/Privacy`), or relative (`./Edit`, `Edit`). */
export async function findPage(fs: AspNetFs, file: AspNetFile, page: string): Promise<string | null> {
  const pages = `${scope(file)}/Pages`;
  const named = page.startsWith("/")
    ? `${pages}${page}`
    : normalize(`${file.kind === "page" ? file.dir : pages}/${page}`);
  const base = named.replace(/\/+$/, "");
  // `/Orders` may be the folder's index page, `/` the site's.
  for (const path of [`${base}.cshtml`, `${base}/Index.cshtml`]) {
    // oxlint-disable-next-line no-await-in-loop -- the page itself wins over its folder's index
    if (await exists(fs, path)) return path;
  }
  return null;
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

/** The views of `controller` (only those of `action` when it has one). */
async function views(fs: AspNetFs, file: AspNetFile & { kind: "controller" }, action: string | null) {
  const dir = `${scope(file)}/Views/${file.controller}`;
  const names = ((await fs.list(dir)) ?? []).filter((n) => n.endsWith(".cshtml")).sort();
  const own = action ? names.filter((n) => n === `${action}.cshtml`) : [];
  return (own.length ? own : names).map((n): AspNetTarget => ({ path: `${dir}/${n}`, group: "view" }));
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
  if (file?.kind === "controller") out.unshift(...(await views(fs, file, actionAt(text, offset))));
  if (file?.kind === "view" && file.controller) {
    const target = await controllerTarget(fs, file, file.controller, viewAction(markup));
    if (target) out.unshift(target);
  }
  return out;
}
