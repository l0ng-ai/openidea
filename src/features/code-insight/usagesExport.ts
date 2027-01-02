/** Which usages of a search are excluded, and its results as text. */
import { create } from "zustand";
import { currentRange } from "@/editor/resultPositions";
import { save } from "@/platform/dialog";
import { writeDesktopText } from "@/platform/desktopFiles";
import { tx, formatMessage } from "@/platform/i18n";
import { basename, relativeDir, useProject } from "@/platform/project";
import type { RootFolder } from "@/platform/languageSettings";
import { currentRoots, type ProjectFileSet } from "@/platform/projectRoots";
import { notifications } from "@/workbench/contributions";
import { activeUsageSearch, usageCount, useUsages, type Usage, type UsageGroup, type UsageSearch } from "./usages";

import {
  useUsageAccessOptions,
  currentUsageFileSet,
  type UsageAccessOptions,
  filterUsageAccess,
} from "./UsageAccessFilter";

export function usageTabLabel(t: UsageSearch, tx: (text: string) => string): string {
  if (!t.symbol) return tx("Usages");
  const text =
    t.scope === "project"
      ? tx("Usages of '{symbol}' in Project Files")
      : t.scope === "libraries"
        ? tx("Usages of '{symbol}' in Project and Libraries")
        : tx("Usages of '{symbol}'");
  return formatMessage(text, { symbol: t.symbol });
}

export function shownGroups(
  groups: readonly UsageGroup[],
  options: UsageAccessOptions,
  fileSet: ProjectFileSet,
  roots: readonly RootFolder[],
): UsageGroup[] {
  return groups
    .map((g) => ({ ...g, usages: filterUsageAccess(g.usages, options, fileSet, roots) }))
    .filter((g) => g.usages.length > 0);
}

export const usageKey = (u: Usage) =>
  `${u.path}:${u.line}:${u.col}:${u.sourceLocation?.range.end.line ?? u.line}:${u.sourceLocation?.range.end.col ?? u.endCol}`;

/** Excluded (⌫) usages per search. */
export const useExcluded = create<{ byTab: Record<number, ReadonlySet<string>> }>(() => ({ byTab: {} }));
export const NONE: ReadonlySet<string> = new Set();

export function exportedGroups(
  groups: readonly UsageGroup[],
  options: UsageAccessOptions,
  fileSet: ProjectFileSet,
  roots: readonly RootFolder[],
  excluded: ReadonlySet<string>,
): UsageGroup[] {
  return shownGroups(groups, options, fileSet, roots)
    .map((g) => ({ ...g, usages: g.usages.filter((u) => !excluded.has(usageKey(u))) }))
    .filter((g) => g.usages.length > 0);
}

/** The file set a search is limited to; result-only searches (Safe Delete's usages) have none. */
export const setOf = (search: UsageSearch) => (search.rerun === null ? "all" : currentUsageFileSet(search.scope));

/** Export to Text File: the tree as shown (access filter applied), indented four spaces a level, without excluded usages. */
export function usagesReportText(
  search: UsageSearch,
  root: string,
  options: UsageAccessOptions,
  excluded: ReadonlySet<string>,
  fileSet: ProjectFileSet = setOf(search),
  roots: readonly RootFolder[] = currentRoots(),
): string {
  const files = exportedGroups(search.groups, options, fileSet, roots, excluded);
  const total = usageCount(files);
  const note = search.note ? `  ${search.note}` : "";
  const lines = [
    usageTabLabel(search, tx),
    `${tx("Found usages")}  (${total} ${tx(total === 1 ? "result" : "results")})${note}`,
  ];
  for (const g of files) {
    const dir = relativeDir(root, g.path);
    const n = g.usages.length;
    lines.push(`    ${basename(g.path)}${dir ? `  ${dir}` : ""}  (${n} ${tx(n === 1 ? "usage" : "usages")})`);
    for (const u of g.usages) lines.push(`        ${currentRange(u).line + 1}  ${u.text.trim()}`);
  }
  return `${lines.join("\n")}\n`;
}

export const excludedIn = (search: UsageSearch) => useExcluded.getState().byTab[search.id] ?? NONE;

/** Whether the active search has usages to export (shown and not excluded). */
export function canExportUsages(): boolean {
  const search = activeUsageSearch(useUsages.getState());
  return (
    !!search &&
    !search.loading &&
    exportedGroups(search.groups, useUsageAccessOptions.getState(), setOf(search), currentRoots(), excludedIn(search))
      .length > 0
  );
}

/** Saves the active search's results as text, to a file picked in the save dialog. */
export async function exportUsagesToTextFile(): Promise<void> {
  const search = activeUsageSearch(useUsages.getState());
  if (!search || !canExportUsages()) return;
  const text = usagesReportText(
    search,
    useProject.getState().project?.root ?? "",
    useUsageAccessOptions.getState(),
    excludedIn(search),
  );
  const path = await save({
    title: tx("Export to Text File"),
    defaultPath: `${usageTabLabel(search, tx).replace(/[/\\:*?"<>|]/g, "_")}.txt`,
    filters: [{ name: tx("Text file"), extensions: ["txt"] }],
  });
  if (!path) return;
  try {
    await writeDesktopText(path, text);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx("Cannot export the usages"),
      body: e instanceof Error ? e.message : String(e),
      key: "usages.export",
    });
  }
}
