/** Opens file locations printed in run output (resolving relative and bare names). */
import { executeAction, getAction } from "@/platform/actions";
import { call, commands, isTauri, nextRequestId, type WorkspaceSymbol } from "@/platform/ipc";
import { openConfiguredBrowser } from "@/platform/openUrl";
import { dirname, useProject } from "@/platform/project";
import { isAbsolutePath, isSameOrInside } from "@/platform/paths";
import { hostSupports } from "@/platform/hostCommands";
import { editorService, notifications } from "@/workbench/contributions";
import { streamSearch } from "@/platform/textSearch";
import { useBuildModel } from "@/platform/buildModel";
import { findJvmLoggerLinks, joinPath, type FileTarget, type OutputLink } from "./links";
import { logCallLines } from "./logCalls";
import { scopeToRunModule } from "./moduleScope";
import { findRubyTest } from "./rubyTests";
import { tx } from "@/platform/i18n";
import { openCodeLocation } from "@/editor/api";

async function exists(path: string): Promise<boolean> {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash) || "/";
  const name = path.slice(slash + 1);
  try {
    const entries = await call(commands.fsReadDir(dir));
    return entries.some((e) => e.name === name && e.kind !== "dir");
  } catch {
    return false;
  }
}

const packageOf = (className: string) =>
  className.includes(".") ? className.slice(0, className.lastIndexOf(".")) : "";

/** The package a JVM source file declares (Kotlin files needn't sit in their package's directory); null when unreadable. */
async function declaredPackage(path: string): Promise<string | null> {
  try {
    // Comments first: a commented-out `package` line is not the file's package.
    const text = (await call(commands.fsReadText(path)))
      .slice(0, 20_000)
      // One pass, so a `/*` inside a line comment does not start a block comment.
      .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
    return /^\s*package\s+([\w.`]+)/m.exec(text)?.[1]?.replace(/`/g, "") ?? "";
  } catch {
    return null;
  }
}

const declaresPackage = async (path: string, pkg: string) => (await declaredPackage(path)) === pkg;

async function indexedNamedPaths(name: string, module?: string | null): Promise<string[]> {
  // Older remote servers only have fuzzy search: request the whole inventory before filtering.
  const found = !hostSupports("find_files_named")
    ? (await call(commands.findFiles(name, (await call(commands.indexStatus())).files)))
        .filter((h) => h.relPath.split("/").pop() === name)
        .map((h) => h.path)
    : await call(commands.findFilesNamed(name));
  // A multi-module build compiles the same class in several modules; the run only has the
  // one on its classpath, so its module's folder decides before the name does.
  const build = useBuildModel.getState();
  return scopeToRunModule(found, build.root, module, build.model);
}

/** The project's files named like the target: those under the printed path (a JVM frame's package directory), and the others. */
async function namedHits(target: FileTarget, module?: string | null): Promise<{ exact: string[]; rest: string[] }> {
  const hits = await indexedNamedPaths(target.path.split("/").pop() ?? target.path, module);
  const tail = target.path.replace(/^\.?\//, "");
  const isExact = (path: string) => path === tail || path.endsWith(`/${tail}`);
  return { exact: hits.filter(isExact), rest: hits.filter((path) => !isExact(path)) };
}

/**
 * The project files a bare-name target can be, best first: those under the printed path, then the
 * others declaring the frame's package; without a class, the files under the printed path, else
 * every same-named file.
 */
export async function nameCandidates(target: FileTarget, module?: string | null): Promise<string[]> {
  try {
    const { exact, rest } = await namedHits(target, module);
    // A stack frame names its class: a same-named file of another package is not it, but one of
    // the same package outside its package directory (another source set) still is.
    if (target.className) {
      const pkg = packageOf(target.className);
      const declaring = await Promise.all(rest.map((path) => declaresPackage(path, pkg)));
      return [...exact, ...rest.filter((_, i) => declaring[i])];
    }
    return exact.length ? exact : rest;
  } catch {
    return [];
  }
}

/** Whether `pkg` can be `declared` as a logger shortens it: each segment is a prefix. */
function shortens(pkg: string, declared: string | null | undefined): boolean {
  const segments = pkg.split(".");
  const full = declared?.split(".");
  return full?.length === segments.length && segments.every((segment, i) => full[i]!.startsWith(segment));
}

/**
 * The project files a logger's class can be in. Logback and Log4j shorten packages (`c.a.OrderService`),
 * so each segment is a prefix; a package written in full is only itself.
 */
export async function jvmClassCandidates(target: FileTarget, module?: string | null): Promise<string[]> {
  const outer = target.className?.split("$")[0] ?? "";
  const pkg = packageOf(outer);
  const name = outer.slice(pkg.length + 1);
  try {
    const found = await Promise.all(
      ["java", "kt", "scala", "groovy"].map((ext) => indexedNamedPaths(`${name}.${ext}`, module)),
    );
    const files = await Promise.all(found.flat().map(async (path) => ({ path, pkg: await declaredPackage(path) })));
    const exact = files.filter((f) => f.pkg === pkg);
    const shortened = files.filter((f) => shortens(pkg, f.pkg));
    return (exact.length ? exact : shortened).map((f) => f.path);
  } catch {
    return [];
  }
}

const LIBRARY_CLASS_TTL_MS = 60_000;
/** A log names the same few classes on every line; hovering must not ask the language server each time. */
const libraryClasses = new Map<string, { asked: number; found: Promise<WorkspaceSymbol[]> }>();

/** The library classes a logger's class can be, by the same rule as `jvmClassCandidates`. */
function libraryClassCandidates(target: FileTarget): Promise<WorkspaceSymbol[]> {
  const outer = target.className?.split("$")[0] ?? "";
  const key = `${useProject.getState().project?.root ?? ""}\0${outer}`;
  const now = Date.now();
  const cached = libraryClasses.get(key);
  if (cached && now - cached.asked < LIBRARY_CLASS_TTL_MS) return cached.found;
  for (const [old, { asked }] of libraryClasses) if (now - asked >= LIBRARY_CLASS_TTL_MS) libraryClasses.delete(old);
  const pkg = packageOf(outer);
  const simple = outer.slice(pkg.length + 1);
  const found = call(commands.lspWorkspaceSymbols(nextRequestId(), simple))
    .then((symbols) => {
      const classes = symbols.filter((s) => s.name === simple && TYPE_KINDS.has(s.kind));
      const exact = classes.filter((s) => (s.container ?? "") === pkg);
      return exact.length ? exact : classes.filter((s) => shortens(pkg, s.container));
    })
    .catch(() => []);
  libraryClasses.set(key, { asked: now, found });
  return found;
}

/** The logger classes in `text` that are in the project or its libraries. */
export async function resolveJvmLoggerLinks(text: string, module?: string | null): Promise<OutputLink[]> {
  const links = findJvmLoggerLinks(text);
  const known = await Promise.all(
    links.map(
      async (link) =>
        link.kind === "file" &&
        ((await jvmClassCandidates(link.target, module)).length > 0 ||
          (await libraryClassCandidates(link.target)).length > 0),
    ),
  );
  return links.filter((_, i) => known[i]);
}

/** The 0-based line declaring the class, the innermost named one of `Outer$Inner`; the first line when it isn't found. */
async function classLine(path: string, className: string): Promise<number> {
  const text = await call(commands.fsReadText(path)).catch(() => "");
  const names = className.slice(className.lastIndexOf(".") + 1).split("$");
  for (const name of names.reverse().filter((n) => /^[\p{L}_][\p{L}\p{N}_]*$/u.test(n))) {
    const declaration = new RegExp(
      `^[^/*\\n]*\\b(?:class|interface|object|enum|record|trait)\\s+${name}(?![\\p{L}\\p{N}_])`,
      "mu",
    );
    const m = declaration.exec(text);
    if (m) return text.slice(0, m.index).split("\n").length - 1;
  }
  return 0;
}

/** Where a logger's class leads in `path`: the printed line, else the statements that can have logged the line, else the class. */
async function loggerPlaces(path: string, target: FileTarget) {
  const className = target.className!;
  const name = className.slice(className.lastIndexOf(".") + 1);
  if (target.line) return { logged: false, places: [{ path, line: target.line - 1, name }] };
  const text = target.logged ? await call(commands.fsReadText(path)).catch(() => "") : "";
  const calls = logCallLines(text, target.logged ?? "");
  if (!calls.length) return { logged: false, places: [{ path, line: await classLine(path, className), name }] };
  const lines = text.split("\n");
  return { logged: true, places: calls.map((line) => ({ path, line, name: lines[line]!.trim() })) };
}

async function openJvmClass(target: FileTarget, focus: boolean, module?: string | null): Promise<void> {
  const paths = await jvmClassCandidates(target, module);
  const found = await Promise.all(paths.map((path) => loggerPlaces(path, target)));
  // Of several classes a shortened name can mean, one that logs this line is the one.
  const logging = found.filter((f) => f.logged);
  const places = (logging.length ? logging : found).flatMap((f) => f.places);
  if (!places.length)
    for (const { name, location } of await libraryClassCandidates(target))
      places.push({
        path: location.uri ?? location.path,
        line: target.line ? target.line - 1 : location.range.start.line,
        name,
      });
  const [first] = places;
  if (!first) return;
  if (places.length === 1) {
    await editorService().openFile(first.path, { selection: { line: first.line, col: 0 }, focus });
    return;
  }
  await executeAction(
    "navigate.chooseTargetFile",
    places.map(({ path, line, name }) => ({
      path,
      range: { start: { line, col: 0 }, end: { line, col: 0 } },
      name,
      kind: "class",
      container: dirname(path),
    })),
  );
}

/** How many trailing segments two paths share. */
function sharedTail(a: string, b: string): number {
  const x = a.split("/").reverse();
  const y = b.split("/").reverse();
  let n = 0;
  while (n < x.length && x[n] === y[n]) n++;
  return n;
}

/** The best of `nameCandidates`, reading other files only when none is under the printed path. */
export async function findByName(target: FileTarget, module?: string | null): Promise<string | null> {
  try {
    const { exact, rest } = await namedHits(target, module);
    if (exact.length) return exact[0]!;
    if (!target.className) {
      // A path of another machine (a CI job's report): the file most of its folders match.
      const shared = (path: string) => sharedTail(path, target.path);
      return rest.reduce<string | null>((a, b) => (a !== null && shared(a) >= shared(b) ? a : b), null);
    }
    const pkg = packageOf(target.className);
    for (const path of rest) if (await declaresPackage(path, pkg)) return path;
    return null;
  } catch {
    return null;
  }
}

/** Resolve the full module in the run's import roots, never an arbitrary tests.py of another package. */
async function findPythonModule(dotted: string, cwd: string, module?: string | null): Promise<string | null> {
  const stem = dotted.replace(/\./g, "/");
  const relative = [`${stem}/__init__.py`, `${stem}.py`];
  const root = useProject.getState().project?.root;
  const roots = root && root !== cwd ? [cwd, root] : [cwd];
  const direct = roots.flatMap((base) => relative.map((file) => joinPath(base, file)));
  const present = await Promise.all(direct.map(exists));
  const first = present.indexOf(true);
  if (first >= 0) return direct[first]!;
  // src-layout packages may be below another source root; the indexed suffix must be unique.
  try {
    const matches = await Promise.all(
      relative.map(async (file) => {
        const paths = await indexedNamedPaths(file.split("/").pop()!, module);
        return paths.filter((path) => path.endsWith(`/${file}`));
      }),
    );
    const unique = [...new Set(matches.flat())];
    return unique.length === 1 ? unique[0]! : null;
  } catch {
    return null;
  }
}

const TYPE_KINDS = new Set(["class", "interface", "enum", "struct", "trait"]);

/**
 * Library / JDK classes: the source the language server has for them (attached
 * sources or decompiled), opened as a read-only virtual document.
 */
async function findLibraryClass(className: string): Promise<string | null> {
  const outer = className.split("$")[0]!;
  const simple = outer.slice(outer.lastIndexOf(".") + 1);
  const pkg = packageOf(outer);
  try {
    const symbols = await call(commands.lspWorkspaceSymbols(nextRequestId(), simple));
    const hit = symbols.find((s) => s.name === simple && TYPE_KINDS.has(s.kind) && (s.container ?? "") === pkg);
    return hit ? (hit.location.uri ?? hit.location.path) : null;
  } catch {
    return null;
  }
}

/** Absolute run directory of a config (`cwd` is relative to the project root). */
export function runDirectory(cwd: string | null | undefined): string {
  const root = useProject.getState().project?.root ?? "/";
  return cwd ? joinPath(root, cwd) : root;
}

/** Try the run directory first, then the project root (e.g. Cargo in a workspace member). */
async function exactPath(path: string, cwd: string, within?: string): Promise<string | null> {
  const present = (file: string) => (!within || isSameOrInside(file, within)) && exists(file);
  const candidate = joinPath(cwd, path);
  if (await present(candidate)) return candidate;
  const root = within ?? useProject.getState().project?.root;
  if (!root || isAbsolutePath(path)) return null;
  const fromRoot = joinPath(root, path);
  return fromRoot !== candidate && (await present(fromRoot)) ? fromRoot : null;
}

/**
 * `cwd` resolves relative paths; `module` is the run configuration's owning module (RunConfig
 * `module`), which picks between same-named files of a multi-module build.
 */
export async function resolveTarget(
  target: FileTarget,
  cwd: string,
  module?: string | null,
  container?: string | null,
): Promise<string | null> {
  if (target.resolve === "pythonModule") return findPythonModule(target.path, cwd, module);
  if (target.jvmClass) return (await jvmClassCandidates(target, module))[0] ?? null;
  // An absolute path a container printed: the project folder it mounts or the copy of its
  // libraries. A file of this machine or of the same name elsewhere would be another file.
  if (container && target.resolve === "path" && target.path.startsWith("/")) {
    const mapped = await call(commands.runContainerPath(target.path, container)).catch(() => null);
    if (mapped || !target.fallbackPath) return mapped;
    // The absolute prefix may be prose. Only accept an exact relative path inside the project.
    const root = useProject.getState().project?.root;
    if (!root || isAbsolutePath(target.fallbackPath)) return null;
    return exactPath(target.fallbackPath, cwd, root);
  }
  if (target.resolve === "path") {
    const found = await exactPath(target.path, cwd);
    if (found) return found;
    // A message can look like a directory with spaces. Try the original token before a name search.
    if (target.fallbackPath) {
      const path = target.fallbackPath;
      return (await exactPath(path, cwd)) ?? findByName({ ...target, path }, module);
    }
  }
  return (await findByName(target, module)) ?? (target.className ? findLibraryClass(target.className) : null);
}

/** Regular-expression search over the project's Ruby files. */
async function searchRuby(pattern: string) {
  const out: import("@/platform/ipc").FileMatches[] = [];
  await streamSearch(
    nextRequestId(),
    {
      pattern,
      isRegex: true,
      caseSensitive: true,
      wholeWord: false,
      include: ["*.rb"],
      exclude: [],
      scope: { kind: "project" },
      maxMatches: 5000,
    },
    (f) => out.push(f),
  );
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/** 1-based declaration line of a test (or suite) identified by its name chain. */
export async function declarationLine(path: string, test: string[]): Promise<number | undefined> {
  try {
    const { detectRunTargets } = await import("./targets");
    const text = await call(commands.fsReadText(path));
    const found = detectRunTargets(text, path).find((t) => t.path.join("\u0000") === test.join("\u0000"));
    return found ? found.line + 1 : undefined;
  } catch {
    return undefined;
  }
}

/** `container`: the Docker / Compose run target the output came from (`containerTarget`). */
export async function openTarget(
  target: FileTarget,
  cwd: string,
  focus = true,
  module?: string | null,
  container?: string | null,
): Promise<void> {
  if (!isTauri()) return;
  if (target.jvmClass) {
    await openJvmClass(target, focus, module);
    return;
  }
  if (target.resolve === "rubyTest") {
    const site = target.className
      ? await findRubyTest(searchRuby, (path) => call(commands.fsReadText(path)), target.className, target.path).catch(
          () => null,
        )
      : null;
    if (!site) {
      notifications().notify({
        group: "run",
        level: "warning",
        title: "File not found",
        body: `${target.className ?? ""}#${target.path}`,
        key: "run-link",
      });
      return;
    }
    await editorService().openFile(site.path, { selection: { line: site.line - 1, col: 0 }, focus });
    return;
  }
  const path = await resolveTarget(target, cwd, module, container);
  if (!path && target.className) {
    // A library or JDK frame without sources: nothing to open, which is no error.
    notifications().notify({
      group: "run",
      level: "info",
      title: "No sources for this class",
      body: tx`${target.className.split("$")[0]!} is not part of the project, and no library sources are available for it.`,
      key: "run-link",
    });
    return;
  }
  if (!path) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: "File not found",
      body: target.path,
      key: "run-link",
    });
    return;
  }
  const line = target.line ?? (target.test ? await declarationLine(path, target.test) : undefined);
  const selection = line ? { line: line - 1, col: Math.max(0, (target.col ?? 1) - 1) } : undefined;
  // The copy of a container's library opens read-only, like External Libraries.
  if (container) await openCodeLocation(path, selection, { focus });
  else await editorService().openFile(path, { selection, focus });
}

/**
 * ⌘⇧-click (Ctrl+Shift elsewhere) on a URL in console output debugs its page in a browser
 * session instead of opening it, like IDEA's Ctrl+Shift+click on a URL in the Run tool window.
 * Returns whether the click was taken.
 */
export function debugConsoleUrl(e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }, url: string): boolean {
  if (!e.shiftKey || !(e.metaKey || e.ctrlKey) || !getAction("debug.debugInBrowser")) return false;
  void executeAction("debug.debugInBrowser", url);
  return true;
}

export interface OpenUrlOptions {
  allowHandlers?: boolean;
  browser?: string | null;
}

export async function openUrl(url: string, options?: boolean | OpenUrlOptions): Promise<void> {
  const opts: OpenUrlOptions = typeof options === "boolean" ? { allowHandlers: options } : (options ?? {});
  try {
    const result = await openConfiguredBrowser(url, opts);
    if (result?.fellBack) {
      notifications().notify({
        group: "run",
        level: "warning",
        title: tx("Browser not found"),
        body: result.fallbackReason
          ? tx`${result.fallbackReason}. Opened in the system default browser instead.`
          : tx("Opened in the system default browser instead."),
        key: "web-open-fallback",
      });
    }
  } catch (e) {
    notifications().notify({ group: "run", level: "error", title: "Cannot open link", body: String(e) });
  }
}
