/** Task list organization actions (pinning, custom groups, and drag reordering). */
import {
  PINNED_SECTION,
  canReorderTask,
  clearSortAffectedOrder,
  compactOrder,
  customSection,
  removeFromOrder,
  reorderGroupsInOrganize,
  reorderTaskInOrganize,
  type OrganizeGroup,
  type TaskOrganize,
} from "./organize";
import { changeOrganize } from "./organizationSync";
import { useAgents } from "./storeState";
import { swarmListTasks, useSwarms } from "./swarm";
import { setTaskListOptions, useTaskListOptions, type TaskSortBy } from "./taskListOptions";

function withOrder(base: Omit<TaskOrganize, "order">, order: Record<string, string[]> | undefined): TaskOrganize {
  return order ? { ...base, order } : base;
}

/** Pins or unpins the tasks: pinned ones sit above every group, and keep their group meanwhile. */
export function pinTasks(tasks: readonly string[], pinned: boolean) {
  changeOrganize((organize) => {
    const next = new Set(organize.pinned);
    for (const task of tasks) {
      if (pinned) next.add(task);
      else next.delete(task);
    }
    const order = pinned ? organize.order : removeFromOrder(organize.order, [PINNED_SECTION], new Set(tasks));
    return withOrder({ groups: organize.groups, groupOf: organize.groupOf, pinned: [...next] }, order);
  });
}

/** The user's groups, in the order the tool window shows them. */
export const taskGroups = (): OrganizeGroup[] => useAgents.getState().organize.groups;

/** Adds a group and puts `tasks` in it, out of the pinned section; returns the new group. */
export function newTaskGroup(name: string, tasks: readonly string[] = []): OrganizeGroup {
  const group: OrganizeGroup = {
    id: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim(),
  };
  changeOrganize((organize) =>
    assignTasksToGroup({ ...organize, groups: [...organize.groups, group] }, tasks, group.id),
  );
  return group;
}

export function renameTaskGroup(group: string, name: string) {
  changeOrganize((organize) => ({
    ...organize,
    groups: organize.groups.map((g) => (g.id === group ? { ...g, name: name.trim() } : g)),
  }));
}

/** Removes a group; its tasks go back to the status groups. */
export function deleteTaskGroup(group: string) {
  changeOrganize((organize) => {
    const section = customSection(group);
    let order = organize.order;
    if (order && section in order) {
      const rest = { ...order };
      delete rest[section];
      order = compactOrder(rest);
    }
    return withOrder(
      {
        groups: organize.groups.filter((g) => g.id !== group),
        groupOf: Object.fromEntries(Object.entries(organize.groupOf).filter(([, g]) => g !== group)),
        pinned: organize.pinned,
      },
      order,
    );
  });
}

function assignTasksToGroup(organize: TaskOrganize, tasks: readonly string[], group: string | null): TaskOrganize {
  if (!tasks.length) return organize;
  const groupOf = { ...organize.groupOf };
  const leftSections = new Set<string>();
  for (const task of tasks) {
    const prev = organize.groupOf[task];
    if (prev && prev !== group) leftSections.add(customSection(prev));
    if (group) groupOf[task] = group;
    else delete groupOf[task];
  }
  if (group) leftSections.add(PINNED_SECTION);
  const moved = new Set(tasks);
  const order = removeFromOrder(organize.order, leftSections, moved);
  const pinned = group ? organize.pinned.filter((id) => !moved.has(id)) : organize.pinned;
  return withOrder({ groups: organize.groups, groupOf, pinned }, order);
}

/** Moves the tasks into `group`, out of the pinned section; `null` puts them back among the status groups. */
export function moveTasksToGroup(tasks: readonly string[], group: string | null) {
  changeOrganize((organize) => assignTasksToGroup(organize, tasks, group));
}

/** Returns tasks to their status group (unpinned and out of any custom group). */
export function moveTasksToStatusGroup(tasks: readonly string[]) {
  changeOrganize((organize) => {
    const moved = new Set(tasks);
    const groupOf = { ...organize.groupOf };
    const leftSections = new Set<string>([PINNED_SECTION]);
    for (const task of tasks) {
      const prev = organize.groupOf[task];
      if (prev) leftSections.add(customSection(prev));
      delete groupOf[task];
    }
    const order = removeFromOrder(organize.order, leftSections, moved);
    return withOrder(
      {
        groups: organize.groups,
        groupOf,
        pinned: organize.pinned.filter((id) => !moved.has(id)),
      },
      order,
    );
  });
}

/**
 * Places `sourceIds` (in list order) before or after `targetId`, keeping their relative order.
 * Tasks that can't go beside the target (another status than its status group) stay where they are.
 */
export function reorderTasks(sourceIds: readonly string[], targetId: string, position: "before" | "after") {
  const tasks = [...swarmListTasks(useAgents.getState().tasks, useSwarms.getState().swarms).values()];
  const sortBy = useTaskListOptions.getState().sortBy;
  changeOrganize((organize) => {
    let next = organize;
    // Before: each goes right before the target. After: each goes after the one placed last.
    let anchor = targetId;
    const byId = new Map(tasks.map((t) => [t.id, t]));
    for (const id of sourceIds) {
      if (id === targetId) continue;
      const source = byId.get(id);
      const target = byId.get(anchor);
      if (!source || !target || !canReorderTask(source, target, next)) continue;
      next = reorderTaskInOrganize(next, tasks, id, anchor, position, sortBy);
      if (position === "after") anchor = id;
    }
    return next;
  });
}

/** Sets the active task sort order and clears manual drag orders in sort-governed sections. */
export function sortTasksBy(sortBy: TaskSortBy) {
  setTaskListOptions({ sortBy });
  changeOrganize(clearSortAffectedOrder);
}

/** Reorders a custom group before or after another custom group. */
export function reorderTaskGroup(sourceId: string, targetId: string, position: "before" | "after") {
  changeOrganize((organize) => reorderGroupsInOrganize(organize, sourceId, targetId, position));
}
