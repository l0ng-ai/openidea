/**
 * Scope filtering for the Hierarchy tool window (Call, Type, and Method hierarchies):
 * All (default, unfiltered), Production, Tests, Project Files, Current File, and any
 * user-defined scopes from Settings › Appearance & Behavior › Scopes.
 */
import { create } from "zustand";
import { effectiveRoots } from "@/platform/languageSettings";
import { projectFolder, samePath, useProject } from "@/platform/project";
import { attachedProjectOf, inFileSet, type ProjectFileSet } from "@/platform/projectRoots";
import { BUILTIN_SCOPES as NAMED_BUILTIN_SCOPES, inScope, type NamedScope, type ScopeContext } from "@/platform/scopes";

type BuiltinHierarchyScope = "all" | "production" | "test" | "project" | "currentFile";
export type HierarchyScope = BuiltinHierarchyScope | `custom:${string}`;

const BUILTIN_SCOPES: ReadonlySet<string> = new Set<BuiltinHierarchyScope>([
  "all",
  "production",
  "test",
  "project",
  "currentFile",
]);
const RESERVED_CUSTOM_NAMES: ReadonlySet<string> = new Set<string>(NAMED_BUILTIN_SCOPES);

const SCOPE_KEY = "openidea.hierarchy.scope.v1";

export const customHierarchyScope = (name: string): HierarchyScope => `custom:${name}`;

export const customHierarchyScopeName = (scope: HierarchyScope): string | null =>
  scope.startsWith("custom:") ? scope.slice(7) : null;

/** Custom scopes eligible for the Hierarchy dropdown: unique names that do not shadow built-in scopes. */
export function selectableCustomScopes(scopes: readonly NamedScope[]): NamedScope[] {
  const seen = new Set<string>();
  const out: NamedScope[] = [];
  for (const scope of scopes) {
    if (RESERVED_CUSTOM_NAMES.has(scope.name) || seen.has(scope.name)) continue;
    seen.add(scope.name);
    out.push(scope);
  }
  return out;
}

function isStoredScope(value: unknown): value is HierarchyScope {
  if (typeof value !== "string") return false;
  return BUILTIN_SCOPES.has(value) || (value.startsWith("custom:") && value.length > 7);
}

function loadHierarchyScopes(): Record<string, HierarchyScope> {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(SCOPE_KEY) ?? "null") as Record<string, unknown> | null;
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      const scopes: Record<string, HierarchyScope> = {};
      for (const [root, value] of Object.entries(saved)) {
        if (isStoredScope(value)) scopes[root] = value;
      }
      return scopes;
    }
  } catch {
    /* unavailable or invalid storage: show everything */
  }
  return {};
}

/** Selected hierarchy scope, per project root. */
const useHierarchyScopes = create<Record<string, HierarchyScope>>(() => loadHierarchyScopes());

export function setHierarchyScope(root: string, scope: HierarchyScope) {
  const next = { ...useHierarchyScopes.getState() };
  if (scope === "all") delete next[root];
  else next[root] = scope;
  useHierarchyScopes.setState(next, true);
  try {
    if (Object.keys(next).length) globalThis.localStorage?.setItem(SCOPE_KEY, JSON.stringify(next));
    else globalThis.localStorage?.removeItem(SCOPE_KEY);
  } catch {
    /* session-only */
  }
}

/** Resolves a persisted scope against the project's current custom scopes, falling back to `all` if removed. */
function resolveHierarchyScope(saved: HierarchyScope | undefined, customScopes: readonly NamedScope[]): HierarchyScope {
  if (!saved || saved === "all") return "all";
  if (BUILTIN_SCOPES.has(saved)) return saved;
  const custom = customHierarchyScopeName(saved);
  if (custom !== null && customScopes.some((s) => s.name === custom)) return saved;
  return "all";
}

/** Reactive active hierarchy scope for the open project. */
export function useHierarchyScope(customScopes: readonly NamedScope[]): HierarchyScope {
  const root = useProject((s) => s.project?.root ?? "");
  const saved = useHierarchyScopes((s) => s[root]);
  return resolveHierarchyScope(saved, customScopes);
}

/** The active hierarchy scope for the open project. */
export function currentHierarchyScope(customScopes: readonly NamedScope[]): HierarchyScope {
  const root = useProject.getState().project?.root ?? "";
  return resolveHierarchyScope(useHierarchyScopes.getState()[root], customScopes);
}

/** Scope context adjusted for an attached project's own source/test roots when `path` lives there. */
function contextForPath(path: string, ctx: ScopeContext): ScopeContext {
  const attached = attachedProjectOf(path);
  if (!attached) return ctx;
  return { ...ctx, roots: effectiveRoots(attached.detected, attached.structure) };
}

function matchProjectFileSet(set: ProjectFileSet, path: string, ctx: ScopeContext): boolean {
  const attached = attachedProjectOf(path);
  if (attached) {
    return inFileSet(set, path, effectiveRoots(attached.detected, attached.structure));
  }
  const project = useProject.getState().project;
  const folder = projectFolder(project, path);
  if (project && folder && folder.root !== project.root && path.startsWith(`${project.root}/`)) {
    // Workspace container whose member lives inside `project.root`: `ctx.roots` is keyed
    // relative to `project.root` (matching `markDirectory.ts`), whereas `projectRelative`
    // strips `folder.root`. Checking `folder` keeps workspace metadata outside any member excluded.
    return inFileSet(set, path, ctx.roots, path.slice(project.root.length + 1));
  }
  const scopeName = set === "production" ? "Production" : set === "test" ? "Tests" : "Project Files";
  return inScope(scopeName, path, ctx);
}

/** Whether a hierarchy item at `path` belongs to `scope`. */
export function matchesHierarchyScope(
  scope: HierarchyScope,
  path: string,
  ctx: ScopeContext,
  rootPath?: string | null,
): boolean {
  switch (scope) {
    case "all":
      return true;
    case "production":
      return matchProjectFileSet("production", path, ctx);
    case "test":
      return matchProjectFileSet("test", path, ctx);
    case "project":
      return matchProjectFileSet("all", path, ctx);
    case "currentFile":
      return !!rootPath && samePath(path, rootPath);
    default: {
      const name = customHierarchyScopeName(scope);
      return name !== null && !RESERVED_CUSTOM_NAMES.has(name) && inScope(name, path, contextForPath(path, ctx));
    }
  }
}
