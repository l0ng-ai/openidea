/**
 * Export to Text File for the Find tool window, IDEA's `ExportToTextFile`
 * (Alt+O in the results' context menu). The report follows the tree as shown:
 * a title, a summary, then each file with its folder and its 1-based match lines.
 */
import { save } from "@/platform/dialog";
import { writeDesktopText } from "@/platform/desktopFiles";
import { t, tx } from "@/platform/i18n";
import { basename } from "@/platform/project";
import { notifications } from "@/workbench/contributions";
import { create } from "zustand";
import { buildFindTree, nodeGroups, type Node } from "./findTree";
import { NO_MARKS, groupState, usageKey, type ReplaceMarks } from "./replaceFlow";
import { useFindWindow, type FindTab } from "./windowStore";

/** Excluded (⌫) / replaced usages per Find tab, shared by the view and the export action. */
export const useFindMarks = create<{ byTab: Record<number, ReplaceMarks> }>(() => ({ byTab: {} }));
export const setFindMarks = (tab: number, marks: ReplaceMarks) =>
  useFindMarks.setState((s) => ({ byTab: { ...s.byTab, [tab]: marks } }));

type FileNode = Extract<Node, { kind: "file" }>;

function fileNodes(nodes: readonly Node[], out: FileNode[] = []): FileNode[] {
  for (const n of nodes) {
    if (n.kind === "match") continue;
    if (n.kind === "file") out.push(n);
    else fileNodes(n.children, out);
  }
  return out;
}

/** Match rows still visible for a file (a fully excluded file is dropped). */
function shownMatches(file: FileNode, marks: ReplaceMarks) {
  return file.children.filter(
    (row): row is Extract<Node, { kind: "match" }> =>
      row.kind === "match" && groupState(nodeGroups(row)[0]!, marks) !== "excluded",
  );
}

/** Serializes the current result tab as plain text. Pure: no dialog, no IPC, no React. */
export function findReportText(tab: FindTab, roots: readonly Node[], marks: ReplaceMarks): string {
  const files = fileNodes(roots)
    .map((file) => {
      const rows = shownMatches(file, marks);
      const count = rows.reduce(
        (total, row) =>
          total + row.starts.filter((start) => !marks.excluded.has(usageKey({ path: file.path, ...start }))).length,
        0,
      );
      return { file, rows, count };
    })
    .filter(({ count }) => count > 0);
  const matches = files.reduce((n, f) => n + f.count, 0);
  const lines = [tab.title, t("search.find.matches", { matches, files: files.length })];
  for (const { file, rows, count } of files) {
    const dir = file.dir;
    lines.push(
      `    ${basename(file.path)}${dir ? `  ${dir}` : ""}  (${count} ${tx(count === 1 ? "match" : "matches")})`,
    );
    for (const row of rows) lines.push(`        ${row.line + 1}  ${row.text.trim()}`);
  }
  return `${lines.join("\n")}\n`;
}

function activeTab(id?: number): FindTab | null {
  const s = useFindWindow.getState();
  const tab = id != null ? s.tabs.find((t) => t.id === id) : (s.tabs.find((t) => t.id === s.active) ?? s.tabs.at(-1));
  return tab ?? null;
}

function reportFor(tab: FindTab): string {
  const marks = useFindMarks.getState().byTab[tab.id] ?? NO_MARKS;
  return findReportText(tab, buildFindTree(tab.state.files), marks);
}

/** Whether the tree still has a visible match to export (not excluded). Pure. */
export function hasExportableMatches(roots: readonly Node[], marks: ReplaceMarks): boolean {
  return fileNodes(roots).some((f) => shownMatches(f, marks).length > 0);
}

/** Whether the tab has any match left to export (not excluded). */
export function canExportFind(id?: number): boolean {
  const tab = activeTab(id);
  if (!tab || tab.state.status === "searching" || tab.state.status === "validating") return false;
  const marks = useFindMarks.getState().byTab[tab.id] ?? NO_MARKS;
  return hasExportableMatches(buildFindTree(tab.state.files), marks);
}

/** Saves a result tab's matches to a file picked in the save dialog. */
export async function exportFindToTextFile(id?: number): Promise<void> {
  const tab = activeTab(id);
  if (!tab || !canExportFind(tab.id)) return;
  const text = reportFor(tab);
  const path = await save({
    title: tx("Export to Text File"),
    defaultPath: `${tab.title.replace(/[/\\:*?"<>|]/g, "_")}.txt`,
    filters: [{ name: tx("Text file"), extensions: ["txt"] }],
  });
  if (!path) return;
  try {
    await writeDesktopText(path, text);
  } catch (e) {
    notifications().notify({
      group: "search",
      level: "error",
      title: tx("Cannot export the results"),
      body: e instanceof Error ? e.message : String(e),
      key: "find.export",
    });
  }
}
