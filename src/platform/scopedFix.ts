/**
 * Platform-level contract for scoped fixes: applying one quick fix across the
 * current file, folder, project or active solution.
 */
import type { Range, SearchScope, WorkspaceEdit } from "@/platform/ipc";

export type FixScopeKind = "file" | "folder" | "project" | "solution";

export interface ActiveSolutionScope {
  /** The solution file (`.sln` / `.slnx`). */
  path: string;
  /** Directories of the solution's projects, walked for the Solution scope. */
  roots: string[];
}

export interface ScopedRenameCandidate {
  path: string;
  range: Range;
  oldName: string;
  newName: string;
  label: string;
}

export interface ScopedFixTrigger {
  path: string;
  from: number;
  to: number;
  text: string;
}

export interface ScopedFixProgress {
  done: number;
  total: number;
  path?: string;
}

export interface ScopedFixPlan {
  edit?: WorkspaceEdit;
  renames?: ScopedRenameCandidate[];
  skipped?: number;
}

export interface ScopedFixRunContext {
  scope: FixScopeKind;
  target: SearchScope;
  files: readonly string[];
  trigger: ScopedFixTrigger;
  /** Set when the provider asked for a rename checklist and the user confirmed it. */
  selected?: readonly ScopedRenameCandidate[];
  report: (progress: ScopedFixProgress) => void;
  signal: AbortSignal;
}

/** A local inspection's opt-in scoped fix runner. */
export interface ScopedFixContribution {
  /** Stable identity across occurrences, for example `local:python-shadowing`. */
  id: string;
  run(ctx: ScopedFixRunContext): Promise<ScopedFixPlan>;
}

const solutionProviders = new Set<() => ActiveSolutionScope | null>();

/** Registers a provider of the active solution; the most recently registered wins. */
export function registerSolutionScopeProvider(provider: () => ActiveSolutionScope | null): () => void {
  solutionProviders.add(provider);
  return () => {
    solutionProviders.delete(provider);
  };
}

export function activeSolutionScope(): ActiveSolutionScope | null {
  const providers = [...solutionProviders].reverse();
  for (const provider of providers) {
    try {
      const scope = provider();
      if (scope && scope.roots.length) return scope;
    } catch {
      // A broken project model must not hide the other scopes.
    }
  }
  return null;
}
