/** Action-backed context menus and drop-downs of the merge editor. */
import type { EditorView } from "@codemirror/view";
import { optimizeSnapshotImports } from "@/editor/lsp/actions";
import { formatAsFile } from "@/editor/lsp/format";
import { shortcutLabel } from "@/platform/keymap";
import { showContextMenu, type MenuItem } from "@/ui";
import type { MergeSide } from "./mergeModel";

export type MenuPosition = { clientX: number; clientY: number };

const viewActions: MenuItem[] = [
  { kind: "action", action: "editor.toggleSoftWrap" },
  { kind: "action", action: "merge.collapse" },
  { kind: "action", action: "merge.syncScroll" },
];

function selectUnderPointer(view: EditorView, e: React.MouseEvent) {
  const at = view.posAtCoords({ x: e.clientX, y: e.clientY });
  const picked = view.state.selection.main;
  if (at !== null && (at < picked.from || at > picked.to)) view.dispatch({ selection: { anchor: at } });
  view.focus();
}

export function showResultMenu(e: React.MouseEvent, view: EditorView) {
  e.preventDefault();
  selectUnderPointer(view, e);
  const path = view.state.facet(formatAsFile);
  showContextMenu(e.nativeEvent, [
    { kind: "action", action: "merge.acceptLeft" },
    { kind: "action", action: "merge.acceptRight" },
    { kind: "action", action: "merge.resolveUsingYours", label: "Resolve using Left" },
    { kind: "action", action: "merge.resolveUsingTheirs", label: "Resolve using Right" },
    { kind: "action", action: "merge.resolveAutomatically" },
    { kind: "action", action: "merge.ignore" },
    { kind: "separator" },
    { kind: "action", action: "merge.cut" },
    { kind: "action", action: "merge.copy" },
    { kind: "action", action: "merge.paste" },
    { kind: "action", action: "merge.selectAll" },
    { kind: "separator" },
    {
      // Not the action's row: the open menu has the focus, and the action looks for a focused diff pane.
      label: "Optimize Imports",
      shortcut: shortcutLabel("code.optimizeImports"),
      disabled: path === null,
      run: () => path !== null && void optimizeSnapshotImports(view, path),
    },
    { kind: "separator" },
    ...viewActions,
  ]);
}

export function showSideMenu(e: React.MouseEvent, view: EditorView, which: MergeSide) {
  e.preventDefault();
  selectUnderPointer(view, e);
  showContextMenu(e.nativeEvent, [
    { kind: "action", action: "merge.accept" },
    {
      kind: "action",
      action: which === "left" ? "merge.resolveUsingYours" : "merge.resolveUsingTheirs",
      label: which === "left" ? "Resolve using Left" : "Resolve using Right",
    },
    { kind: "action", action: "merge.ignore" },
    { kind: "separator" },
    { kind: "action", action: "merge.copy" },
    { kind: "action", action: "merge.selectAll" },
    { kind: "action", action: "merge.annotate" },
    { kind: "separator" },
    ...viewActions,
  ]);
}

export const COMPARISONS = {
  compareYoursResult: ["yours", "result"],
  compareResultTheirs: ["result", "theirs"],
  compareYoursTheirs: ["yours", "theirs"],
  compareBaseYours: ["base", "yours"],
  compareBaseResult: ["base", "result"],
  compareBaseTheirs: ["base", "theirs"],
} as const;

export function showCompareMenu(at: MenuPosition) {
  const items: MenuItem[] = Object.keys(COMPARISONS).map((command) => ({
    kind: "action",
    action: `merge.${command}`,
  }));
  items.splice(3, 0, { kind: "separator" });
  showContextMenu(at, items);
}

export function showSettingsMenu(at: MenuPosition, wrap: { softWrap: boolean; toggleSoftWrap: () => void }) {
  showContextMenu(at, [
    { kind: "action", action: "merge.syncScroll" },
    { kind: "action", action: "merge.autoApply" },
    { kind: "action", action: "merge.resolveImportConflicts" },
    { kind: "separator" },
    { kind: "header", label: "Ignore Differences" },
    { kind: "action", action: "merge.ignoreNone", label: "None" },
    { kind: "action", action: "merge.ignoreTrim" },
    { kind: "action", action: "merge.ignoreWhitespace" },
    { kind: "header", label: "Highlighting Differences" },
    { kind: "action", action: "merge.highlightLines", label: "Lines" },
    { kind: "action", action: "merge.highlightWords", label: "Words" },
    { kind: "separator" },
    {
      label: "Appearance",
      submenu: [
        { kind: "action", action: "merge.showWhitespaces" },
        { kind: "action", action: "merge.showLineNumbers" },
        { kind: "action", action: "merge.showIndentGuides" },
        { id: "softWrap", label: "Soft-Wrap", checked: wrap.softWrap, run: wrap.toggleSoftWrap },
        { kind: "separator" },
        { kind: "header", label: "Breadcrumbs" },
        { kind: "action", action: "merge.breadcrumbsTop", label: "Top" },
        { kind: "action", action: "merge.breadcrumbsBottom", label: "Bottom" },
        { kind: "action", action: "merge.breadcrumbsHidden", label: "Don't Show" },
      ],
    },
    { kind: "separator" },
    { kind: "action", action: "merge.reload" },
  ]);
}
