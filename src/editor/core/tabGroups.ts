/**
 * Editor Tabs › Group tabs by module, with tabs placed left or right: each pane keeps a module's
 * tabs together, under the module's name and marked with its colour. The tabs of no module (library
 * sources, files outside the project, views without a file) form the last group.
 */
import { useMemo } from "react";
import type { StoreApi } from "zustand";
import { editorPrefs } from "@/platform/editorSettings";
import type { ProjectInfo } from "@/platform/ipc";
import { isArchiveEntryPath } from "@/platform/paths";
import { basename, projectFolder, useProject } from "@/platform/project";
import {
  moduleOf,
  modulesOfProject,
  projectModules,
  useProjectRoots,
  type AttachedProject,
  type ProjectModule,
} from "@/platform/projectRoots";
import type { EditorInput } from "@/workbench/contributions";
import { projectColorVars } from "@/workbench/projectColor";
import { groupTabs, paneIds, type Tab, type TabsState } from "./model/tabs";

export interface TabGroup {
  key: string;
  /** The module's name; null for the tabs of no module. */
  name: string | null;
}

/** The group of the tabs in no module. */
export const OTHER_TABS: TabGroup = { key: "", name: null };

interface GroupContext {
  project: ProjectInfo | null;
  modules: readonly ProjectModule[];
  attached: readonly AttachedProject[];
}

type RootsState = ReturnType<typeof useProjectRoots.getState>;

function groupContext(project: ProjectInfo | null, roots: RootsState): GroupContext {
  const current = roots.root === (project?.root ?? null);
  return {
    project,
    modules: modulesOfProject(project, current ? roots.detected : []),
    attached: current ? roots.attached : [],
  };
}

/** Whether tabs are grouped: the setting is on and the tabs are placed left or right. */
export function groupsTabs(prefs: { placement: string; groupByModule: boolean }): boolean {
  return prefs.groupByModule && (prefs.placement === "left" || prefs.placement === "right");
}

function relativeTo(root: string, path: string): string | null {
  if (path === root) return "";
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
}

/** The group of a tab showing `input`: the innermost module holding its file. */
function tabGroupOf(input: EditorInput, ctx: GroupContext): TabGroup {
  const path = input.path;
  if (!path || isArchiveEntryPath(path)) return OTHER_TABS;
  const folder = projectFolder(ctx.project, path);
  const module = moduleOf(folder ? relativeTo(folder.root, path) : null, path, ctx.modules);
  if (module) return { key: `module:${module.path}`, name: module.name };
  // A project attached to the open one has modules of its own.
  const attached = ctx.attached.find((p) => relativeTo(p.root, path) !== null);
  if (!attached) return OTHER_TABS;
  const modules = projectModules(attached.detected, attached.name ?? basename(attached.root));
  const inner = moduleOf(relativeTo(attached.root, path), path, modules);
  return inner ? { key: `module:${attached.root}/${inner.path}`, name: inner.name } : OTHER_TABS;
}

/** The colour marking a group's tabs: the one a project of the module's name gets. */
export function tabGroupColor(group: TabGroup): string | undefined {
  return group.name === null ? undefined : projectColorVars(group.name)["--project-color"];
}

/** The group of each of `tabs` while `on`, following the project's modules; null while off. */
export function useTabGroups(tabs: readonly Tab[], on: boolean): TabGroup[] | null {
  const project = useProject((s) => (on ? s.project : null));
  // Off, the roots don't matter: their changes don't render the tabs again.
  const roots = useProjectRoots((s) => (on ? s : null));
  return useMemo(() => {
    if (!roots) return null;
    const ctx = groupContext(project, roots);
    return tabs.map((t) => tabGroupOf(t.input, ctx));
  }, [tabs, project, roots]);
}

/**
 * Keeps the tabs of every pane in `store` grouped while `groupsTabs`, whatever opened, moved, pinned
 * or replaced a tab, and as the setting or the project's modules change. Returns a disposer.
 */
export function keepTabsGrouped(store: StoreApi<TabsState>): () => void {
  const regroup = () => {
    if (!groupsTabs(editorPrefs().tabs)) return;
    const ctx = groupContext(useProject.getState().project, useProjectRoots.getState());
    const group = (t: Tab) => tabGroupOf(t.input, ctx).key;
    const current = store.getState();
    let next = current;
    for (const paneId of paneIds(current)) next = groupTabs(next, paneId, group, OTHER_TABS.key);
    if (next !== current) store.setState(next, true);
  };
  regroup();
  const disposers = [store.subscribe(regroup), useProject.subscribe(regroup), useProjectRoots.subscribe(regroup)];
  return () => {
    for (const dispose of disposers) dispose();
  };
}
