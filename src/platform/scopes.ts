/**
 * Scopes (Settings › Appearance & Behavior › Scopes): named sets of files that other
 * settings refer to, e.g. File Colors. A scope's pattern is an expression over file
 * patterns: `file:src//*.ts && !file:*.test.ts`, `file[web]:*.ts` or `(a || b) && !c`.
 *
 * A file pattern matches the project-relative path (folders end in `/`): `*` stands for
 * any characters, `**` and a trailing `*` for characters within one name, and `//` for
 * any folders in between. `file[module]:` also requires the file to be in a module of that name.
 *
 * `src:com.acme..*` and `test:com.acme..*` match the package and name of a file in a source or
 * test root, with `.` for `/`. `$Name` stands for the scope of that name.
 */
import { useMemo } from "react";
import { effectiveRoots, isTestPath, normalizeFolder, rootFor, type RootFolder } from "./languageSettings";
import { isArchiveEntryPath } from "./paths";
import { useProject } from "./project";
import {
  attachedProjectOf,
  currentDetectedRoots,
  currentRoots,
  inFileSet,
  projectModules,
  projectRelative,
  useDetectedRoots,
  useEffectiveRoots,
  type ProjectModule,
} from "./projectRoots";

export interface NamedScope {
  name: string;
  pattern: string;
}

/** Scopes every project has, by name. */
export const BUILTIN_SCOPES = ["Project Files", "Production", "Tests", "Non-Project Files"] as const;

/** A package pattern: `src:` or `test:`. */
interface PackageTerm {
  kind: "src" | "test";
  module: RegExp | null;
  pattern: RegExp;
}

type Node =
  | { kind: "file"; module: RegExp | null; pattern: RegExp }
  | PackageTerm
  | { kind: "scope"; name: string; at: number }
  | { kind: "not"; of: Node }
  | { kind: "and" | "or"; left: Node; right: Node };

const isBuiltinScope = (name: string) => (BUILTIN_SCOPES as readonly string[]).includes(name);

export class ScopeSyntaxError extends Error {
  constructor(
    message: string,
    readonly at: number,
  ) {
    super(message);
  }
}

/** The regular expression of a file pattern, or with `.` as the `separator` of a package pattern. */
export function filePatternRegExp(pattern: string, separator: "/" | "." = "/"): RegExp {
  let out = "";
  let afterSlash = false;
  let afterStar = false;
  for (const c of pattern) {
    if (c !== separator && afterSlash) {
      out += `\\${separator}`;
      afterSlash = false;
    }
    if (c !== "*" && afterStar) {
      out += ".*";
      afterStar = false;
    }
    if (c === "*") {
      if (afterStar) out += `[^${separator}]*`;
      afterStar = !afterStar;
    } else if (c === separator) {
      if (afterSlash) out += `\\${separator}(.*\\${separator})?`;
      afterSlash = !afterSlash;
    } else {
      out += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  if (afterStar) out += `[^${separator}]*`;
  // A trailing separator means everything below it, as in the backend
  // (`crates/ide-search/src/pattern.rs`: `file:src/`), not the name alone:
  // folders are matched with a trailing separator, files without one.
  if (afterSlash) out += `\\${separator}.*`;
  return new RegExp(`^${out}$`);
}

/** A module name pattern: `*` stands for any characters. */
const moduleRegExp = (pattern: string) =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);

/** Parses a scope pattern; throws `ScopeSyntaxError` with the offset of the problem. */
export function parseScope(text: string): Node {
  let i = 0;
  const ws = () => {
    while (i < text.length && /\s/.test(text[i]!)) i++;
  };
  const eat = (token: string) => {
    ws();
    if (!text.startsWith(token, i)) return false;
    i += token.length;
    return true;
  };
  const or = (): Node => {
    let left = and();
    while (eat("||")) left = { kind: "or", left, right: and() };
    return left;
  };
  const and = (): Node => {
    let left = unary();
    while (eat("&&")) left = { kind: "and", left, right: unary() };
    return left;
  };
  const unary = (): Node => {
    if (eat("!")) return { kind: "not", of: unary() };
    if (eat("(")) {
      const inner = or();
      if (!eat(")")) throw new ScopeSyntaxError("')' expected", i);
      return inner;
    }
    return atom();
  };
  const atom = (): Node => {
    ws();
    const start = i;
    if (text[i] === "$") {
      // Only an operator can follow, so a name may have spaces.
      while (i < text.length && !/[()|&!]/.test(text[i]!)) i++;
      const name = text.slice(start + 1, i).trim();
      if (!name) throw new ScopeSyntaxError("Scope name expected", start + 1);
      return { kind: "scope", name, at: start };
    }
    const kind = /^(?:file|(?:src|test)(?=[[:]))/.exec(text.slice(i))?.[0] as "file" | "src" | "test" | undefined;
    if (!kind) throw new ScopeSyntaxError("'file:' expected", start);
    i += kind.length;
    let module: RegExp | null = null;
    if (text[i] === "[") {
      const close = text.indexOf("]", i);
      if (close < 0) throw new ScopeSyntaxError("']' expected", i);
      module = moduleRegExp(text.slice(i + 1, close).trim());
      i = close + 1;
    }
    if (text[i] !== ":") throw new ScopeSyntaxError("':' expected", i);
    i++;
    const from = i;
    // A pattern runs to whitespace or an operator; a package has no `/`.
    const end = kind === "file" ? /[\s()|&!]/ : /[\s()|&!/]/;
    while (i < text.length && !end.test(text[i]!)) i++;
    if (i === from) throw new ScopeSyntaxError("Pattern expected", i);
    return { kind, module, pattern: filePatternRegExp(text.slice(from, i), kind === "file" ? "/" : ".") };
  };
  const node = or();
  ws();
  if (i < text.length) throw new ScopeSyntaxError("Unexpected text", i);
  return node;
}

type Term = Extract<Node, { kind: "file" | "src" | "test" | "scope" }>;

/** The file patterns, package patterns and references of an expression. */
function terms(node: Node): Term[] {
  switch (node.kind) {
    case "not":
      return terms(node.of);
    case "and":
    case "or":
      return [...terms(node.left), ...terms(node.right)];
    default:
      return [node];
  }
}

const scopeRefs = (node: Node) => terms(node).filter((t) => t.kind === "scope");

/** Whether the scope `from` is `name` or refers to it, directly or through others. */
function refersTo(from: string, name: string, scopes: readonly NamedScope[], seen = new Set<string>()): boolean {
  if (from === name) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  const node = userScopeNode(from, scopes);
  return !!node && scopeRefs(node).some((r) => refersTo(r.name, name, scopes, seen));
}

/**
 * The problem with the pattern of a scope and its offset, or null when there is none: it doesn't
 * parse, or refers to a scope that is not in `scopes`, has no valid pattern or leads back to it.
 */
export function scopeError(
  { name, pattern }: NamedScope,
  scopes: readonly NamedScope[],
): { message: string; at: number } | null {
  try {
    for (const ref of scopeRefs(parseScope(pattern))) {
      if (isBuiltinScope(ref.name)) continue;
      if (!scopes.some((s) => s.name === ref.name)) return { message: "Unknown scope", at: ref.at };
      if (!userScopeNode(ref.name, scopes)) return { message: "The scope has no valid pattern", at: ref.at };
      if (refersTo(ref.name, name, scopes)) return { message: "The scope refers to itself", at: ref.at };
    }
    return null;
  } catch (e) {
    return e instanceof ScopeSyntaxError ? { message: e.message, at: e.at } : { message: String(e), at: 0 };
  }
}

/** What a scope is matched against. */
export interface ScopeContext {
  roots: readonly RootFolder[];
  modules: readonly ProjectModule[];
  scopes: readonly NamedScope[];
  /** Folders outside the project that are not Non-Project Files either (scratches). */
  ownFolders?: readonly string[];
}

const isAbsolute = (path: string) => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);

/** The innermost module holding the file (`rel` in the project, `path` absolute). */
function moduleOf(rel: string, path: string, modules: readonly ProjectModule[]): ProjectModule | undefined {
  let best: ProjectModule | undefined;
  for (const m of modules) {
    // Workspace members and external modules have absolute paths.
    const at = isAbsolute(m.path) ? path : rel;
    const holds = m.path === "" || at === m.path || at.startsWith(`${m.path}/`);
    if (holds && (!best || m.path.length > best.path.length)) best = m;
  }
  return best;
}

/**
 * `path` relative to the project; in a module outside the project folder (a linked Maven or
 * Gradle build), whose roots are keyed by their absolute folder, the path in that form.
 */
function scopeRelative(path: string, ctx: ScopeContext): string | null {
  // An archive's entries are not the project's content, wherever the archive is (IDEA's jar file system).
  if (isArchiveEntryPath(path)) return null;
  const rel = projectRelative(path);
  if (rel !== null) return rel;
  const external = ctx.modules.some((m) => isAbsolute(m.path) && (path === m.path || path.startsWith(`${m.path}/`)));
  return external ? normalizeFolder(path) : null;
}

/** The roots of the project holding `path`, and `path` relative to the folder they are relative to. */
function rootsOf(path: string, ctx: ScopeContext): { rel: string; roots: readonly RootFolder[] } | null {
  if (isArchiveEntryPath(path)) return null;
  const attached = attachedProjectOf(path);
  if (attached)
    return {
      rel: path.slice(attached.root.length + 1),
      roots: effectiveRoots(attached.detected, attached.structure),
    };
  // The roots of a workspace's projects are relative to the workspace, not to the project.
  const root = useProject.getState().project?.root;
  const rel = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : scopeRelative(path, ctx);
  return rel === null ? null : { rel, roots: ctx.roots };
}

/**
 * Whether a package pattern matches the package and name of a file without its extension
 * (`com.acme.App`), or the package of a folder with a `.` at the end.
 */
function matchesPackage(node: PackageTerm, path: string, dir: boolean, ctx: ScopeContext): boolean {
  const at = rootsOf(path, ctx);
  const root = at && rootFor(at.roots, at.rel);
  if (!root || root.kind === "excluded" || isTestPath(at.roots, at.rel) !== (node.kind === "test")) return false;
  const { rel } = at;
  const inRoot = rel.slice(root.path ? root.path.length + 1 : 0);
  const name = dir ? inRoot && `${inRoot}/` : inRoot.replace(/([^/])\.[^./]*$/, "$1");
  return node.pattern.test(name.replaceAll("/", "."));
}

/** `rel` is null outside the project; `within` are the scopes whose patterns led here. */
function matches(
  node: Node,
  rel: string | null,
  path: string,
  dir: boolean,
  ctx: ScopeContext,
  within: readonly string[],
): boolean {
  switch (node.kind) {
    case "not":
      return !matches(node.of, rel, path, dir, ctx, within);
    case "and":
      return matches(node.left, rel, path, dir, ctx, within) && matches(node.right, rel, path, dir, ctx, within);
    case "or":
      return matches(node.left, rel, path, dir, ctx, within) || matches(node.right, rel, path, dir, ctx, within);
    case "scope":
      return !within.includes(node.name) && inScope(node.name, path, ctx, dir, within);
    default: {
      if (node.module) {
        const m = moduleOf(rel ?? path, path, ctx.modules);
        if (!m || !node.module.test(m.name)) return false;
      }
      if (node.kind !== "file") return matchesPackage(node, path, dir, ctx);
      return rel !== null && node.pattern.test(dir ? `${rel}/` : rel);
    }
  }
}

const parsed = new Map<string, Node | null>();
function compiled(pattern: string): Node | null {
  let node = parsed.get(pattern);
  if (node === undefined) {
    try {
      node = parseScope(pattern);
    } catch {
      node = null;
    }
    if (parsed.size > 200) parsed.clear();
    parsed.set(pattern, node);
  }
  return node;
}

/** Whether a pattern is made of file patterns alone: the backend knows neither roots nor other scopes. */
export function onlyFilePatterns(pattern: string): boolean {
  const node = compiled(pattern);
  return !node || terms(node).every((t) => t.kind === "file");
}

/** The parsed pattern of the user scope called `name`; null when there is none or it doesn't parse. */
function userScopeNode(name: string, scopes: readonly NamedScope[]): Node | null {
  const scope = scopes.find((s) => s.name === name);
  return scope ? compiled(scope.pattern) : null;
}

/**
 * Whether the absolute `path` is in the scope called `name` (built-in or user-defined). `within`
 * are the scopes that refer to it.
 */
export function inScope(
  name: string,
  path: string,
  ctx: ScopeContext,
  dir = false,
  within: readonly string[] = [],
): boolean {
  switch (name) {
    case "Project Files":
      return inFileSet("all", path, ctx.roots, scopeRelative(path, ctx));
    case "Production":
      return inFileSet("production", path, ctx.roots, scopeRelative(path, ctx));
    case "Tests":
      return inFileSet("test", path, ctx.roots, scopeRelative(path, ctx));
    case "Non-Project Files":
      return scopeRelative(path, ctx) === null && !ctx.ownFolders?.some((d) => path === d || path.startsWith(`${d}/`));
  }
  const node = userScopeNode(name, ctx.scopes);
  const rel = projectRelative(path);
  if (!node || rel === "") return false;
  const holds = (n: Node) => matches(n, rel, path, dir, ctx, [...within, name]);
  // Outside the project folder a file needs a term that matches it: `!$Tests` alone doesn't take in libraries.
  if (rel === null && !terms(node).some(holds)) return false;
  return holds(node);
}

/** User scopes from settings. */
export function validateScopes(raw: unknown): NamedScope[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((s) =>
    s && typeof s === "object" && typeof s.name === "string" && s.name.trim()
      ? [{ name: s.name, pattern: typeof s.pattern === "string" ? s.pattern : "" }]
      : [],
  );
}

let cachedRaw: unknown = Symbol("unset");
let cachedScopes: NamedScope[] = [];
/** The project's user scopes (cached per settings object). */
export function userScopes(raw: unknown = (useProject.getState().settings as { scopes?: unknown } | null)?.scopes) {
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedScopes = validateScopes(raw);
  }
  return cachedScopes;
}

function modulesOf(detected: readonly RootFolder[]): ProjectModule[] {
  const project = useProject.getState().project;
  return project?.workspace
    ? project.workspace.projects.map((path) => ({ path, name: path.slice(path.lastIndexOf("/") + 1) }))
    : projectModules(detected, project?.name ?? "");
}

/** The scope context right now (non-reactive). */
export const currentScopeContext = (): ScopeContext => ({
  roots: currentRoots(),
  modules: modulesOf(currentDetectedRoots()),
  scopes: userScopes(),
});

/** The scope context, following roots and settings. */
export function useScopeContext(): ScopeContext {
  const roots = useEffectiveRoots();
  const detected = useDetectedRoots();
  const raw = useProject((s) => (s.settings as { scopes?: unknown } | null)?.scopes);
  const project = useProject((s) => s.project);
  return useMemo(
    () => ({ roots, modules: modulesOf(detected), scopes: userScopes(raw) }),
    // `project` changes the module names.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roots, detected, raw, project],
  );
}
