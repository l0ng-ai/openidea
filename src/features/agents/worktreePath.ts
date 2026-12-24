import type { AgentChange, AgentTask } from "@/bindings";

/** A Windows path (`C:\\…`, `\\\\server\\…`): separators and letter case don't tell paths apart. */
export const windowsPath = (path: string) => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");

/** Whether `path` is absolute on POSIX, Windows (`C:\...`, `C:/...`), or UNC (`\\server\...`). */
const isAbsolutePath = (path: string) => path.startsWith("/") || windowsPath(path);

/** Whether `a` and `b` name the same folder (Windows: either separator, any letter case). */
export function sameFolder(a: string, b: string): boolean {
  const norm = (p: string) => (windowsPath(p) ? p.replace(/[\\/]+/g, "/").toLowerCase() : p).replace(/\/+$/, "");
  return norm(a) === norm(b);
}

/** Parsed `.claude/worktrees/<name>(/<inner>)?` path on POSIX or Windows. */
interface ClaudeWorktreePath {
  prefix: string;
  name: string;
  inner: string;
}

const CLAUDE_WT_SEGMENT = /(?:^|([\\/]))\.claude[\\/]worktrees[\\/]([^\\/]+)(?:[\\/](.*))?$/;

/** Extracts Claude Code's `.claude/worktrees/<name>` segment from `path`, if present. */
export function parseClaudeWorktreePath(path: string): ClaudeWorktreePath | null {
  const cleaned = path.replace(/[\\/]+$/, "");
  const m = CLAUDE_WT_SEGMENT.exec(cleaned);
  if (!m) return null;
  const prefix = m[1] ? cleaned.slice(0, m.index) : "";
  if (prefix.split(/[\\/]+/).some((seg) => seg === "..")) return null;
  const name = m[2]!;
  if (!name || name === "." || name === "..") return null;
  const inner = (m[3] ?? "").replace(/^[\\/]+/, "");
  return { prefix, name, inner };
}

/** Shortens long generated `agent-<hex>` worktree slugs while leaving short custom names intact. */
export function compactClaudeWorktreeName(name: string): string {
  const m = /^agent-([0-9a-f]{9,})$/i.exec(name);
  return m ? `agent-${m[1]!.slice(0, 8)}` : name;
}

/** Compact label for a Claude worktree directory (`wt:<short-name>`), or null for other paths. */
export function claudeWorktreeLabel(path: string): string | null {
  const wt = parseClaudeWorktreePath(path);
  return wt && !wt.inner ? `wt:${compactClaudeWorktreeName(wt.name)}` : null;
}

/** Whether `a` and `b` lie inside the same `.claude/worktrees/<name>` checkout. */
export function sameClaudeWorktree(a: string, b: string): boolean {
  const wa = parseClaudeWorktreePath(a);
  const wb = parseClaudeWorktreePath(b);
  if (!wa || !wb) return false;
  return sameFolder(wa.prefix, wb.prefix) && sameWorktreeName(wa.name, wb.name, windowsPath(a) || windowsPath(b));
}

/** Whether `task` runs in an external linked worktree (such as a Claude Code worktree) rather than `projectRoot`. */
export function isExternalWorktreeTask(
  task: Pick<AgentTask, "isolation" | "cwd" | "branch"> & { projectRoot?: string | null },
  projectRoot?: string | null,
): boolean {
  if (task.isolation === "worktree") return false;
  const root = task.projectRoot ?? projectRoot ?? null;
  if (!root || !task.cwd || sameFolder(task.cwd, root)) return false;
  if (sameClaudeWorktree(task.cwd, root)) return false;
  return Boolean(task.branch) || parseClaudeWorktreePath(task.cwd) !== null;
}

/** Whether `task` runs in its own Git worktree (OpenIDEA-managed or external/Claude Code). */
export function isWorktreeSession(
  task: Pick<AgentTask, "isolation" | "cwd" | "branch"> & { projectRoot?: string | null },
  projectRoot?: string | null,
): boolean {
  return task.isolation === "worktree" || isExternalWorktreeTask(task, projectRoot);
}

/** Whether `change` is shown for inspection only and cannot be rolled back by `task`. */
export function isReadOnlyChange(
  task: Pick<AgentTask, "cwd"> & { projectRoot?: string | null },
  change: Pick<AgentChange, "repo" | "readOnly">,
  projectRoot?: string | null,
): boolean {
  if (change.readOnly) return true;
  if (!change.repo || !claudeWorktreeLabel(change.repo)) return false;
  if (task.cwd && (sameFolder(change.repo, task.cwd) || sameClaudeWorktree(change.repo, task.cwd))) {
    return false;
  }
  const root = task.projectRoot ?? projectRoot ?? null;
  return !root || (!sameFolder(change.repo, root) && !sameClaudeWorktree(change.repo, root));
}

function joinWithBaseSep(base: string, rel: string): string {
  const sep = windowsPath(base) && (base.includes("\\") || !base.includes("/")) ? "\\" : "/";
  const trimmedBase = base.replace(/[\\/]+$/, "");
  const trimmedRel = rel.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  if (!trimmedRel) return trimmedBase || base;
  if (!trimmedBase) return trimmedRel;
  return `${trimmedBase}${sep}${trimmedRel}`;
}

export function sameWorktreeName(a: string, b: string, ignoreCase: boolean): boolean {
  return ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Resolves a tool-reported `path` against `task`'s working directory (or `scopeDir`), handling:
 * - POSIX and Windows separators without mixing them,
 * - project-relative `.claude/worktrees/<name>/...` paths when `task.cwd` is itself a Claude
 *   worktree (avoiding doubled `.claude/worktrees/<name>/.claude/worktrees/<name>/...` and
 *   resolving sibling worktrees under the owning repo root even when `projectRoot` is null),
 * - non-worktree `task.cwd` directories (nested repos, cross-project imports) resolving against `task.cwd`.
 */
export function resolveToolPath(
  task: Pick<AgentTask, "cwd"> & { projectRoot?: string | null },
  path: string,
  scopeDir?: string | null,
): string {
  if (!path || isAbsolutePath(path)) return path;
  const clean = path.replace(/^\.[\\/]/, "");
  const relWt = parseClaudeWorktreePath(clean);
  if (relWt && relWt.prefix === "") {
    const cwdWt = parseClaudeWorktreePath(task.cwd);
    if (cwdWt && cwdWt.inner === "") {
      if (sameWorktreeName(cwdWt.name, relWt.name, windowsPath(task.cwd))) {
        return relWt.inner ? joinWithBaseSep(task.cwd, relWt.inner) : task.cwd;
      }
      if (cwdWt.prefix) {
        return joinWithBaseSep(cwdWt.prefix, clean);
      }
      if (task.projectRoot && !sameFolder(task.cwd, task.projectRoot)) {
        return joinWithBaseSep(task.projectRoot, clean);
      }
    }
    return joinWithBaseSep(task.cwd, clean);
  }
  const base = scopeDir || task.cwd;
  return base ? joinWithBaseSep(base, clean) : clean;
}
