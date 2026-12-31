/** The line-number gutter's context menu, IDEA's EditorGutterPopupMenu. */
import type { EditorView } from "@codemirror/view";
import { executeAction } from "@/platform/actions";
import { editorPrefs } from "@/platform/editorSettings";
import { call, commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { menuGroupItems } from "@/workbench/contributions";
import type { MenuItem } from "@/ui";
import { compartments, wrapExtension } from "./cm/setup";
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

function switchItem({ title, key, on }: AppearanceSwitch): MenuItem {
  return { label: title, checked: on(), run: () => void setEditorSetting(key, !on()) };
}

function appearanceItems(): MenuItem[] {
  const p = editorPrefs();
  const s = appearanceSwitches;
  return [
    switchItem(s.lineNumbers),
    switchItem({ title: "Show Gutter Icons", key: "showGutterIcons", on: () => p.showGutterIcons }),
    switchItem({ title: "Show Folding Outline", key: "folding.showOutline", on: () => p.folding.showOutline }),
    switchItem(s.indentGuides),
    switchItem(s.stickyLines),
    switchItem(s.whitespaces),
    switchItem({
      title: "Show Method Separators",
      key: "appearance.methodSeparators",
      on: () => p.appearance.methodSeparators,
    }),
    switchItem({ title: "Show Breadcrumbs", key: "breadcrumbs.show", on: () => p.breadcrumbs.show }),
  ];
}

const openSettings = (page: string) => () => void executeAction("file.settings", page);

export function gutterMenuItems(slot: EditorSlot, line: number): MenuItem[] {
  return gutterItems(slot.model.path, slot.view, line, slot.model);
}

export function previewGutterMenuItems(path: string, view: EditorView, line: number): MenuItem[] {
  return gutterItems(path, view, line);
}

function gutterItems(path: string, view: EditorView | null, line: number, model?: EditorSlot["model"]): MenuItem[] {
  const wrapped = model?.softWrapOn() ?? view?.lineWrapping;
  const toggleWrap = () => {
    if (model) model.toggleSoftWrap();
    else view?.dispatch({ effects: compartments.wrap.reconfigure(wrapExtension(editorSettings(), path, !wrapped)) });
  };
  return [
    // Contributed groups (Annotate with Git Blame, bookmarks), each followed by a separator.
    ...menuGroupItems("editorGutter", {
      paths: [path],
      text: view?.state.doc.toString(),
      line,
      gutterView: view ?? undefined,
    }),
    { label: "Soft-Wrap", checked: wrapped, run: toggleWrap },
    { label: "Configure Soft Wraps…", run: openSettings("editor.general") },
    ...(model
      ? [
          {
            label: "Render Documentation Comments",
            checked: model.renderedDocsOn(),
            run: () => model.toggleRenderedDocs(),
          },
        ]
      : []),
    { kind: "separator" },
    { label: "Appearance", submenu: appearanceItems() },
    { label: "Configure Gutter Icons…", run: openSettings("editor.general.gutterIcons") },
  ];
}
