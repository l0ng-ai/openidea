/** The line-number gutter's context menu, IDEA's EditorGutterPopupMenu. */
import { executeAction } from "@/platform/actions";
import { editorPrefs } from "@/platform/editorSettings";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { menuGroupItems } from "@/workbench/contributions";
import type { MenuItem } from "@/ui";
import type { EditorSlot } from "./model/slot";
import type { LocalAppearanceKey } from "./cm/prefs";

/** Whether a right-click on `target` belongs to the gutter menu (contributed gutters with their own menu handle theirs). */
export function inGutterMenuArea(target: EventTarget | null): boolean {
  const t = target as HTMLElement | null;
  return !!t?.closest?.(".cm-gutters") && !t.closest(".cm-vcs-blame");
}

async function setEditorSetting(key: string, value: unknown) {
  useProject.setState({ settings: await call(commands.settingsSet("global", `editor.${key}`, JSON.stringify(value))) });
}

function toggle(label: string, key: string, on: boolean): MenuItem {
  return { label, checked: on, run: () => void setEditorSetting(key, !on) };
}

/** A global editor setting that is both a gutter Appearance item and a View toggle action. */
export interface AppearanceSwitch {
  title: string;
  /** Key under `editor.` in the global settings. */
  key: string;
  on: () => boolean;
}

const editorSettings = () => useProject.getState().settings?.editor;

/** The gutter Appearance switches that IDEA also has as actions (EditorGutterToggleGlobal*), plus Show Whitespaces. */
export const appearanceSwitches = {
  lineNumbers: {
    title: "Show Line Numbers",
    key: "appearance.lineNumbers",
    on: () => editorPrefs().appearance.lineNumbers,
  },
  indentGuides: {
    title: "Show Indent Guides",
    key: "appearance.indentGuides",
    on: () => editorPrefs().appearance.indentGuides,
  },
  whitespaces: { title: "Show Whitespaces", key: "showWhitespace", on: () => !!editorSettings()?.showWhitespace },
  stickyLines: { title: "Show Sticky Lines", key: "stickyScroll", on: () => editorSettings()?.stickyScroll !== false },
} satisfies Record<string, AppearanceSwitch>;

export const toggleAppearance = (s: AppearanceSwitch): Promise<void> => setEditorSetting(s.key, !s.on());

/** IDEA's EditorToggleShow* actions: the same labels, scoped to the active editor. */
export interface LocalAppearanceSwitch {
  title: string;
  key: LocalAppearanceKey;
  keywords: string[];
}

export const localAppearanceSwitches = {
  lineNumbers: {
    title: appearanceSwitches.lineNumbers.title,
    key: "lineNumbers",
    keywords: ["gutter", "hide line numbers", "active editor"],
  },
  whitespaces: {
    title: appearanceSwitches.whitespaces.title,
    key: "whitespaces",
    keywords: ["render whitespace", "spaces", "tabs", "active editor"],
  },
  gutterIcons: {
    title: "Show Gutter Icons",
    key: "gutterIcons",
    keywords: ["gutter", "icons", "active editor"],
  },
  indentGuides: {
    title: appearanceSwitches.indentGuides.title,
    key: "indentGuides",
    keywords: ["indent lines", "indentation", "active editor"],
  },
} satisfies Record<LocalAppearanceKey, LocalAppearanceSwitch>;

const switchItem = (s: AppearanceSwitch) => toggle(s.title, s.key, s.on());

function appearanceItems(): MenuItem[] {
  const p = editorPrefs();
  const s = appearanceSwitches;
  return [
    switchItem(s.lineNumbers),
    toggle("Show Gutter Icons", "showGutterIcons", p.showGutterIcons),
    toggle("Show Folding Outline", "folding.showOutline", p.folding.showOutline),
    switchItem(s.indentGuides),
    switchItem(s.stickyLines),
    switchItem(s.whitespaces),
    toggle("Show Method Separators", "appearance.methodSeparators", p.appearance.methodSeparators),
    toggle("Show Breadcrumbs", "breadcrumbs.show", p.breadcrumbs.show),
  ];
}

const openSettings = (page: string) => () => void executeAction("file.settings", page);

export function gutterMenuItems(slot: EditorSlot, line: number): MenuItem[] {
  const model = slot.model;
  return [
    // Contributed groups (Annotate with Git Blame, bookmarks), each followed by a separator.
    ...menuGroupItems("editorGutter", { paths: [model.path], text: slot.currentState().doc.toString(), line }),
    { label: "Soft-Wrap", checked: model.softWrapOn(), run: () => model.toggleSoftWrap() },
    { label: "Configure Soft Wraps…", run: openSettings("editor.general") },
    { label: "Render Documentation Comments", checked: model.renderedDocsOn(), run: () => model.toggleRenderedDocs() },
    { kind: "separator" },
    { label: "Appearance", submenu: appearanceItems() },
    { label: "Configure Gutter Icons…", run: openSettings("editor.general.gutterIcons") },
  ];
}
