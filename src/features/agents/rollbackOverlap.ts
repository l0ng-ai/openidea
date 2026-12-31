import type { AgentChange, AgentTask } from "@/bindings";
import { formatMessage, tx } from "@/platform/i18n";
import { taskDisplayTitle } from "./model";
import { sameFolder } from "./worktreePath";

export type RollbackSiblingTask = Pick<AgentTask, "id" | "cwd" | "title" | "automation">;

export function sameCheckout(current: Pick<AgentTask, "cwd">, other: Pick<AgentTask, "cwd">): boolean {
  return Boolean(current.cwd && other.cwd && sameFolder(current.cwd, other.cwd));
}

/** Whether `changes` touch any path in `rollbackRelPaths` (`relPath` or rename `oldPath`). */
export function changesOverlapRollbackPaths(
  changes: readonly AgentChange[],
  rollbackRelPaths: ReadonlySet<string> | readonly string[],
): boolean {
  const paths = rollbackRelPaths instanceof Set ? rollbackRelPaths : new Set(rollbackRelPaths);
  if (!paths.size) return false;
  for (const change of changes) {
    if (paths.has(change.relPath)) return true;
    if (change.oldPath && paths.has(change.oldPath)) return true;
  }
  return false;
}

export function quotedTaskName(task: Pick<AgentTask, "title" | "automation">): string {
  return `“${taskDisplayTitle(task)}”`;
}

export function quotedTaskNames(tasks: readonly Pick<AgentTask, "title" | "automation">[]): string {
  return tasks.map(quotedTaskName).join(", ");
}

/** Extra rollback confirmation sentence when sibling tasks share the checkout and the same files. */
export function buildRollbackOverlapWarning(
  overlappingTasks: readonly Pick<AgentTask, "title" | "automation">[],
  rollbackFileCount: number,
): string | null {
  if (overlappingTasks.length === 0) return null;
  const multiTasks = overlappingTasks.length > 1;
  const multiFiles = rollbackFileCount > 1;
  if (!multiTasks && !multiFiles) {
    return formatMessage(tx("“{name}” also changed this file. Rolling back loses that task's edits too."), {
      name: taskDisplayTitle(overlappingTasks[0]!),
    });
  }
  if (!multiTasks && multiFiles) {
    return formatMessage(
      tx("“{name}” also changed one or more of these files. Rolling back loses that task's edits too."),
      {
        name: taskDisplayTitle(overlappingTasks[0]!),
      },
    );
  }
  const names = quotedTaskNames(overlappingTasks);
  if (multiTasks && !multiFiles) {
    return formatMessage(tx("{names} also changed this file. Rolling back loses those tasks' edits too."), { names });
  }
  return formatMessage(
    tx("{names} also changed one or more of these files. Rolling back loses those tasks' edits too."),
    {
      names,
    },
  );
}

export type LoadSiblingChanges = (taskId: string) => Promise<readonly AgentChange[]>;

/** Other tasks in the same checkout whose since-start changes overlap the rollback set. */
export async function collectOverlappingSiblingTasks(
  current: RollbackSiblingTask,
  rollbackRelPaths: readonly string[],
  siblings: Iterable<RollbackSiblingTask>,
  loadChanges: LoadSiblingChanges,
): Promise<RollbackSiblingTask[]> {
  if (!rollbackRelPaths.length) return [];
  const pathSet = new Set(rollbackRelPaths);
  const candidates = [...siblings].filter((other) => other.id !== current.id && sameCheckout(current, other));
  const results = await Promise.all(
    candidates.map(async (other) => {
      try {
        const changes = await loadChanges(other.id);
        return changesOverlapRollbackPaths(changes, pathSet) ? other : null;
      } catch {
        return other;
      }
    }),
  );
  return results.filter((other): other is RollbackSiblingTask => other !== null);
}
