/** Export to Text File of the Hierarchy tool window, IDEA's `ExporterToTextFileHierarchy`. */
import { currentRange, resultAt } from "@/editor/resultPositions";
import { writeDesktopText } from "@/platform/desktopFiles";
import { save } from "@/platform/dialog";
import { tx } from "@/platform/i18n";
import { basename } from "@/platform/project";
import { currentScopeContext } from "@/platform/scopes";
import { notifications } from "@/workbench/contributions";
import {
  canExportHierarchy,
  hierarchyTitle,
  noneFoundLabel,
  openedPath,
  ROOT_ID,
  rootPlace,
  useHierarchy,
  type HierarchyNode,
} from "./hierarchy";
import { currentHierarchyScope, matchesHierarchyScope, selectableCustomScopes } from "./hierarchyScope";
import { hierarchyScopeLabel, presenceLabel, rootLabel, sortedLevel, useHierarchyOptions } from "./HierarchyView";

const shownTitle = () => {
  const { mode, direction, root } = useHierarchy.getState();
  return root ? hierarchyTitle(mode, direction, rootLabel(root)) : "";
};

/** The tree as shown (scope, order, expanded rows), indented four spaces a level, below the tab's title. */
export function hierarchyReportText(): string {
  const { mode, direction, root, children, failed, notes, presence, expanded } = useHierarchy.getState();
  if (!root) return "";
  const context = currentScopeContext();
  const scope = currentHierarchyScope(selectableCustomScopes(context.scopes));
  const sorted = useHierarchyOptions.getState().sortAlphabetically;
  const open = new Set(expanded);
  const levelOf = (id: string): readonly HierarchyNode[] => {
    const level = children.get(id) ?? [];
    return (sorted ? sortedLevel(level) : level).filter((n) =>
      matchesHierarchyScope(scope, n.item.path, context, openedPath(root)),
    );
  };

  const lines: string[] = [];
  const add = (depth: number, parts: readonly (string | false | null | undefined)[]) =>
    // A server's detail can span lines.
    lines.push("    ".repeat(depth) + parts.flatMap((p) => (p ? [p.replace(/\s+/g, " ").trim()] : [])).join("  "));
  const addLevel = (id: string, depth: number) => {
    if (!open.has(id)) return;
    if (!children.has(id) && !failed.has(id)) add(depth, [tx("Loading…")]);
    for (const { id: child, item, recursion } of levelOf(id)) {
      const calls = item.fromRanges.length;
      const defines = presence.get(child);
      add(depth, [
        item.name,
        calls > 1 && tx`(${calls} calls)`,
        mode === "method" && root.method && defines && presenceLabel(defines, direction, root.method),
        recursion && tx("recursive"),
        failed.has(child) && tx("failed to load"),
        item.detail,
        `${basename(item.path)}:${currentRange(resultAt(item.selectionRange)).line + 1}`,
        notes.get(child),
      ]);
      addLevel(child, depth + 1);
    }
  };

  const none = !failed.has(ROOT_ID) && children.has(ROOT_ID) && !levelOf(ROOT_ID).length;
  add(0, [shownTitle(), notes.get(ROOT_ID)]);
  add(0, [
    root.name,
    root.method && tx`defines ${root.method}`,
    failed.has(ROOT_ID) && tx("failed to load"),
    none &&
      (children.get(ROOT_ID)!.length
        ? tx`— none in ${hierarchyScopeLabel(scope, tx)}`
        : noneFoundLabel(mode, direction)),
    root.detail,
    `${basename(root.path)}:${currentRange(rootPlace(root)).line + 1}`,
  ]);
  addLevel(ROOT_ID, 1);
  return `${lines.join("\n")}\n`;
}

/** Saves the shown hierarchy as text, to a file picked in the save dialog. */
export async function exportHierarchyToTextFile(): Promise<void> {
  if (!canExportHierarchy()) return;
  const text = hierarchyReportText();
  const path = await save({
    title: tx("Export to Text File"),
    defaultPath: `${shownTitle().replace(/[/\\:*?"<>|]/g, "_")}.txt`,
    filters: [{ name: tx("Text file"), extensions: ["txt"] }],
  });
  if (!path) return;
  try {
    await writeDesktopText(path, text);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx("Cannot export the hierarchy"),
      body: e instanceof Error ? e.message : String(e),
      key: "hierarchy.export",
    });
  }
}
