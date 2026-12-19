/**
 * The Commit view's inclusion selection across restarts: which changed files and blocks are
 * included in the commit, kept per project and remote target in localStorage. Like the draft
 * and the tree's collapsed groups, it is UI state rather than project settings.
 */
import type { RemoteTarget } from "@/bindings";
import type { CheckState } from "./changes";
import type { ExcludedHunkLines } from "./commitStore";

export interface CommitInclusion {
  checks: ReadonlyMap<string, CheckState>;
  excludedHunks: ReadonlyMap<string, ReadonlySet<string>>;
  excludedHunkLines: ReadonlyMap<string, ReadonlyMap<string, ExcludedHunkLines>>;
  excludedStagedRepos: ReadonlySet<string>;
}

export interface LoadedCommitInclusion {
  checks: Map<string, CheckState>;
  excludedHunks: Map<string, Set<string>>;
  excludedHunkLines: Map<string, Map<string, ExcludedHunkLines>>;
  excludedStagedRepos: Set<string>;
}

interface StoredInclusion {
  version: 1;
  checks: [string, CheckState][];
  excludedHunks: [string, string[]][];
  excludedHunkLines: [string, [string, { old: number[]; current: number[] }][]][];
  excludedStagedRepos: string[];
}

export function commitInclusionKey(root: string | null, target: RemoteTarget | null): string | null {
  return root ? `openidea.vcs.commitInclusion:${JSON.stringify([target, root])}` : null;
}

function emptyInclusion(): LoadedCommitInclusion {
  return {
    checks: new Map(),
    excludedHunks: new Map(),
    excludedHunkLines: new Map(),
    excludedStagedRepos: new Set(),
  };
}

function isCheckState(value: unknown): value is CheckState {
  return value === "all" || value === "none" || value === "staged" || value === "hunks";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item): item is string => typeof item === "string");
}

function isOffsetArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((item): item is number => typeof item === "number" && Number.isInteger(item) && item >= 0)
  );
}

function pair(value: unknown): [unknown, unknown] | null {
  return Array.isArray(value) && value.length === 2 ? [value[0], value[1]] : null;
}

export function loadCommitInclusion(root: string | null, target: RemoteTarget | null): LoadedCommitInclusion {
  const inclusion = emptyInclusion();
  const key = commitInclusionKey(root, target);
  if (!key) return inclusion;
  let raw: unknown;
  try {
    raw = JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return inclusion;
  }
  if (!raw || typeof raw !== "object" || (raw as { version?: unknown }).version !== 1) return inclusion;
  const stored = raw as Record<string, unknown>;
  if (Array.isArray(stored.checks)) {
    for (const item of stored.checks) {
      const entry = pair(item);
      if (!entry || typeof entry[0] !== "string" || !isCheckState(entry[1])) continue;
      inclusion.checks.set(entry[0], entry[1]);
    }
  }
  if (Array.isArray(stored.excludedHunks)) {
    for (const item of stored.excludedHunks) {
      const entry = pair(item);
      if (!entry || typeof entry[0] !== "string" || !isStringArray(entry[1]) || !entry[1].length) continue;
      inclusion.excludedHunks.set(entry[0], new Set(entry[1]));
    }
  }
  if (Array.isArray(stored.excludedHunkLines)) {
    for (const item of stored.excludedHunkLines) {
      const entry = pair(item);
      if (!entry || typeof entry[0] !== "string" || !Array.isArray(entry[1]) || !entry[1].length) continue;
      const blocks = new Map<string, ExcludedHunkLines>();
      for (const blockItem of entry[1]) {
        const block = pair(blockItem);
        if (!block || typeof block[0] !== "string") continue;
        const lines = block[1] as { old?: unknown; current?: unknown } | null;
        if (!lines || typeof lines !== "object" || !isOffsetArray(lines.old) || !isOffsetArray(lines.current)) continue;
        blocks.set(block[0], { old: new Set(lines.old), current: new Set(lines.current) });
      }
      if (blocks.size) inclusion.excludedHunkLines.set(entry[0], blocks);
    }
  }
  if (isStringArray(stored.excludedStagedRepos)) {
    for (const repo of stored.excludedStagedRepos) inclusion.excludedStagedRepos.add(repo);
  }
  return inclusion;
}

export function saveCommitInclusion(
  root: string | null,
  target: RemoteTarget | null,
  inclusion: CommitInclusion,
): void {
  const key = commitInclusionKey(root, target);
  if (!key) return;
  try {
    if (
      !inclusion.checks.size &&
      !inclusion.excludedHunks.size &&
      !inclusion.excludedHunkLines.size &&
      !inclusion.excludedStagedRepos.size
    ) {
      localStorage.removeItem(key);
      return;
    }
    const stored: StoredInclusion = {
      version: 1,
      checks: [...inclusion.checks],
      excludedHunks: [...inclusion.excludedHunks].map(([path, keys]) => [path, [...keys]]),
      excludedHunkLines: [...inclusion.excludedHunkLines].map(([path, blocks]) => [
        path,
        [...blocks].map(([blockKey, lines]) => [blockKey, { old: [...lines.old], current: [...lines.current] }]),
      ]),
      excludedStagedRepos: [...inclusion.excludedStagedRepos],
    };
    localStorage.setItem(key, JSON.stringify(stored));
  } catch {
    // Private mode etc.: the selection just isn't remembered.
  }
}
