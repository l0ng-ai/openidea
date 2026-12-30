import { shortcutLabel } from "@/platform/keymap";
import { IconButton, type MenuItem } from "@/ui";
import { useProject } from "@/platform/project";
import { userScopes } from "@/platform/scopes";
import { useEditorPrefs } from "@/platform/editorSettings";
import { useTreeStickyScroll } from "@/ui/treeStickyScroll";
import { useProjectViewRoots } from "@/workbench/contributions";
import { isPluginProjectViewPane, projectViewPanes, useProjectViewPanes } from "@/workbench/projectViewPanes";
import { openFileNestingDialog } from "./FileNestingDialog";
import {
  VIEW_MODES,
  hasVisibleSelection,
  previewTabEnabled,
  setPreviewTabEnabled,
  setScopeView,
  setTreeStickyScrollEnabled,
  modeAvailable,
  setViewMode,
  setViewOption,
  useProjectTree,
  type ViewMode,
  type ViewOptions,
} from "./store";
import type { SortKey } from "./model";

/** The title's "Project ▾" pane switcher (IDEA: Project / Project Files / Open Files / …). */
export function useProjectTitleMenu(): { label: string; items: MenuItem[]; verbatim?: boolean } {
  const mode = useProjectTree((s) => s.mode);
  const scope = useProjectTree((s) => s.scope);
  const cocos = useProjectTree((s) => s.cocos);
  const unity = useProjectTree((s) => s.unity);
  const unreal = useProjectTree((s) => s.unreal);
  const dotnet = useProjectTree((s) => s.dotnet);
  const pluginPanes = useProjectViewPanes((s) => s.panes);
  const pluginPane = isPluginProjectViewPane(mode) ? pluginPanes.get(mode) : undefined;
  const roots = useProjectViewRoots((s) => s.roots);
  // The engine panes only exist in a project of that engine; Solution needs C# / Unity data.
  const available = (id: string) => modeAvailable({ cocos, unity, unreal, dotnet }, id as ViewMode, roots);
  // User scopes (Settings › Scopes) follow the built-in panes, as in IDEA.
  const scopes = userScopes(useProject((s) => (s.settings as { scopes?: unknown } | null)?.scopes));
  const items: MenuItem[] = VIEW_MODES.filter(([id]) => available(id)).map(([id, label]) => ({
    id,
    label,
    checked: id === mode,
    run: () => setViewMode(id),
  }));
  for (const pane of projectViewPanes(pluginPanes))
    items.push({
      id: pane.id,
      label: pane.title,
      verbatim: true,
      checked: pane.id === mode,
      run: () => setViewMode(pane.id),
    });
  if (scopes.length) {
    items.push({ kind: "separator" });
    for (const s of scopes)
      items.push({
        id: `scope:${s.name}`,
        verbatim: true,
        label: s.name,
        checked: mode === "scope" && scope === s.name,
        run: () => setScopeView(s.name),
      });
  }
  return {
    label:
      mode === "scope"
        ? (scope ?? "Project")
        : (pluginPane?.title ?? VIEW_MODES.find(([id]) => id === mode)?.[1] ?? "Project"),
    ...(pluginPane ? { verbatim: true } : {}),
    items,
  };
}

/** The on / off view options. */
type ViewToggle = {
  [K in keyof ViewOptions]-?: ViewOptions[K] extends boolean ? K : never;
}[keyof ViewOptions];
/**
 * The view's switches, plus the global settings it shares: the editor's preview tab (as in IDEA) and sticky folders.
 */
export type ToggleOption = ViewToggle | "previewTab" | "treeStickyScroll";

const toggleState = (key: ToggleOption, options: ViewOptions, preview: boolean, sticky: boolean) => {
  if (key === "previewTab") {
    return preview;
  }
  if (key === "treeStickyScroll") {
    return sticky;
  }
  return options[key];
};

export const isToggled = (key: ToggleOption) =>
  toggleState(key, useProjectTree.getState().options, previewTabEnabled(), useTreeStickyScroll.getState().enabled);

export function flipToggle(key: ToggleOption) {
  if (key === "previewTab") {
    void setPreviewTabEnabled(!previewTabEnabled());
  } else if (key === "treeStickyScroll") {
    void setTreeStickyScrollEnabled(!useTreeStickyScroll.getState().enabled);
  } else {
    setViewOption(key, !useProjectTree.getState().options[key]);
  }
}

const APPEARANCE_OPTIONS: Array<[ToggleOption, string]> = [
  ["showHidden", "Show Hidden Files"],
  ["showExcluded", "Show Excluded Files"],
  ["showMembers", "Show Members"],
  ["showScratches", "Show Scratches and Consoles"],
  ["showRootPaths", "Show Root Paths"],
  ["showFileDetails", "File Details"],
  ["horizontalScroll", "Horizontal Scrolling"],
  ["treeStickyScroll", "Sticky Folders"],
  ["flattenPackages", "Flatten Packages"],
  ["compact", "Compact Middle Packages"],
];

const FOLDERS_FIRST: [ToggleOption, string] = ["foldersFirst", "Sort Folders First"];

const BEHAVIOR_OPTIONS: Array<[ToggleOption, string]> = [
  ["previewTab", "Enable Preview Tab"],
  ["singleClickOpen", "Open Files with Single Click"],
  ["singleClickExpand", "Open Directories with Single Click"],
  ["autoscrollFromSource", "Always Select Opened File"],
];

const META_WARNINGS: [ToggleOption, string] = ["showUnityMetaWarnings", "Show Missing Meta Warnings"];
const COCOS_META: [ToggleOption, string] = ["showCocosMeta", "Show Meta Files"];
const COCOS_WARNINGS: [ToggleOption, string] = ["showCocosMetaWarnings", "Show Missing Meta Warnings"];
/** The Solution pane's header button (Rider): `bin`, `obj` and the rest its projects leave out. */
const SHOW_ALL_FILES: [ToggleOption, string] = ["showAllFiles", "Show All Files"];

export const OPTION_LABELS = [
  ...APPEARANCE_OPTIONS,
  FOLDERS_FIRST,
  ...BEHAVIOR_OPTIONS,
  META_WARNINGS,
  COCOS_META,
  COCOS_WARNINGS,
  SHOW_ALL_FILES,
];

/** Header controls of the Project tool window. */
export function ProjectHeaderActions() {
  // IDEA hides Select Opened File while Always Select Opened File keeps the tree in sync.
  const alwaysSelect = useProjectTree((s) => s.options.autoscrollFromSource);
  const hasSelection = useProjectTree(hasVisibleSelection);
  const solution = useProjectTree((s) => s.mode === "solution");
  const showAllFiles = useProjectTree((s) => s.options.showAllFiles);
  return (
    <>
      {solution && (
        <IconButton
          icon="show-all-files"
          action="project.option.showAllFiles"
          title="Show All Files"
          size="small"
          pressed={showAllFiles}
        />
      )}
      {!alwaysSelect && (
        <IconButton
          icon="locate"
          action="project.selectOpenedFile"
          title="Select Opened File"
          shortcut={shortcutLabel("project.selectOpenedFile")}
          size="small"
        />
      )}
      <IconButton
        icon="expand-all"
        action="project.expandSelected"
        title="Expand Selected"
        size="small"
        disabled={!hasSelection}
      />
      <IconButton icon="collapse-all" action="project.collapseAll" title="Collapse All" size="small" />
    </>
  );
}

export const SORT_LABELS: Array<[key: SortKey, actionLabel: string, menuLabel: string]> = [
  ["name", "Sort by Name", "Name"],
  ["type", "Sort by Type", "Type"],
  ["modified", "Sort by Modification Time", "Modification Time"],
];

/** Project view options in the header's "⋮" menu. */
export function useProjectHeaderMenu(): MenuItem[] {
  const options = useProjectTree((s) => s.options);
  const preview = useEditorPrefs().tabs.previewTab;
  const sticky = useTreeStickyScroll((state) => state.enabled);
  const option = (key: ToggleOption, label: string): MenuItem => ({
    id: key,
    label,
    checked: toggleState(key, options, preview, sticky),
    run: () => flipToggle(key),
  });
  const unity = useProjectTree((s) => s.mode === "unity");
  const unityProject = useProjectTree((s) => !!s.unity);
  const cocos = useProjectTree((s) => s.mode === "cocos");
  const cocosProject = useProjectTree((s) => !!s.cocos);
  return [
    {
      label: "Behavior",
      submenu: BEHAVIOR_OPTIONS.map(([key, label]) => option(key, label)),
    },
    {
      label: "Appearance",
      submenu: [
        ...(cocos ? [option(...COCOS_META)] : []),
        ...(cocosProject ? [option(...COCOS_WARNINGS)] : []),
        ...(unity
          ? [option("showUnityMeta", "Show Meta Files"), option("showUnityGenerated", "Show Generated Files")]
          : []),
        ...(unityProject ? [option(...META_WARNINGS)] : []),
        ...APPEARANCE_OPTIONS.filter(
          ([key]) => !cocos || !["showScratches", "flattenPackages", "compact"].includes(key),
        ).map(([key, label]) =>
          // IDEA's name for the same switch while packages are flattened.
          option(key, key === "compact" && options.flattenPackages ? "Hide Empty Middle Packages" : label),
        ),
        { kind: "separator" },
        { id: "project.fileNesting", label: "File Nesting…", run: openFileNestingDialog },
      ],
    },
    {
      label: "Sort By",
      submenu: [
        ...SORT_LABELS.map(([sortBy, , label]): MenuItem => ({
          id: `sort.${sortBy}`,
          label,
          checked: options.sortBy === sortBy,
          run: () => setViewOption("sortBy", sortBy),
        })),
        { kind: "separator" },
        option(...FOLDERS_FIRST),
      ],
    },
  ];
}
