/**
 * Editor and editor-tab context menu builders extracted from `EditorController`.
 */
import { EditorSelection } from "@codemirror/state";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { writeClipboardText } from "@/platform/clipboard";
import { pathToCopy } from "@/platform/copyPath";
import { editorPrefs } from "@/platform/editorSettings";
import { FILE_COLOR_NAMES, ownFileColor } from "@/platform/fileColors";
import { canOpenWithSystemApp, canRevealInFileManager, fileManagerName } from "@/platform/fileManager";
import { useFormFactor } from "@/platform/formFactor";
import { hoverActionsAt } from "@/platform/hoverActions";
import { call, commands } from "@/platform/ipc";
import { formatBinding, hostBinding, shortcutLabel } from "@/platform/keymap";
import { canPhoneDownload } from "@/platform/phoneDownload";
import { relativePath, useProject } from "@/platform/project";
import { isVirtualUri } from "@/platform/virtualDocs";
import { showContextMenu, type MenuItem } from "@/ui";
import { gitMenuItems, menuGroupItems, useContributions, vcsMenuLabel } from "@/workbench/contributions";
import { pasteEditorClipboard } from "./cm/clipboard";
import { renderedDocAtTarget } from "./cm/renderedDocs";
import { documentLifecycle } from "./model/customDocuments";
import { useDocMeta } from "./model/document";
import type { EditorSlot } from "./model/slot";
import { paneIds, reopenClosed, type SplitEdge, type Tab, type TabsState } from "./model/tabs";
import { openCopyPathChooser } from "./copyPathChooser";
import { isJsonLanguage } from "./copyReference";
import { selectedLineContext, selectedLines } from "./selectedLines";
import { isMaximizedInSplit } from "./splitSizes";

export interface TabMenuHost {
  tabsState(): TabsState;
  activate(paneId: string, tabId: string, focus?: boolean): void;
  closeTab(paneId: string, tabId: string): Promise<boolean>;
  closeOthers(paneId: string, tabId: string): Promise<boolean>;
  closeAll(paneId: string, keepPinned?: boolean): Promise<boolean>;
  closeUnmodified(paneId: string): Promise<boolean>;
  closeToLeft(paneId: string, tabId: string): Promise<boolean>;
  closeToRight(paneId: string, tabId: string): Promise<boolean>;
  closeReadOnly(paneId: string): Promise<boolean>;
  requestTabRename(paneId: string, tabId: string): void;
  split(paneId: string, dir: "row" | "column"): void;
  moveTabToSplit(fromPaneId: string, tabId: string, targetPaneId: string, edge: SplitEdge): void;
  moveToOpposite(paneId: string, tabId: string): void;
  openInOpposite(paneId: string, tabId: string): void;
  changeSplitOrientation(paneId: string): void;
  maximizeInSplit(paneId: string): void;
  unsplit(paneId: string): Promise<boolean>;
  unsplitAll(paneId: string): Promise<boolean>;
  togglePin(paneId: string, tabId: string): void;
  keepTab(paneId: string, tabId: string): void;
  detachTab(paneId: string, tabId: string): Promise<boolean>;
  canReturnTab(tab: Tab): boolean;
  returnTab(paneId: string, tabId: string): Promise<boolean>;
  tabText(tabId: string): string | undefined;
}

export function showEditorContextMenu(slot: EditorSlot, e: MouseEvent): void {
  e.preventDefault();
  const view = slot.view;
  if (!view) return;
  // Right-click outside the selection moves the caret, like IDEA. A right-click on a
  // rendered doc comment leaves the caret where it is (else it would show its source).
  const renderedDoc = e.target instanceof Node && view.dom.contains(e.target) ? renderedDocAtTarget(e.target) : null;
  const pos = renderedDoc ? null : view.posAtCoords({ x: e.clientX, y: e.clientY });
  if (pos !== null && !view.state.selection.ranges.some((r) => r.from <= pos && pos <= r.to))
    view.dispatch({ selection: EditorSelection.cursor(pos) });
  const hasSel = !view.state.selection.main.empty;
  const caretLine = view.state.doc.lineAt(view.state.selection.main.head).number - 1;
  const { first, last } = selectedLines(view.state);
  const renderedDocItems = renderedDoc
    ? menuGroupItems("renderedDoc", {
        paths: [slot.model.path],
        text: view.state.doc.toString(),
        line: caretLine,
        renderedDoc,
      })
    : [];
  const hoverItems: MenuItem[] = hoverActionsAt(slot.model.doc, caretLine).map(({ plugin, action }) => ({
    label: action.label,
    verbatim: true,
    icon: "run",
    run: () =>
      void call(
        commands.lspExecuteCommand(slot.model.doc, {
          title: action.tooltip ?? action.label,
          command: `openidea.plugin-language:${plugin}:${action.command}`,
          arguments: [JSON.stringify(action.argument)],
        }),
      ).catch(console.warn),
  }));
  const copyPasteSpecialItems = menuGroupItems("copyPasteSpecial", {
    paths: [slot.model.path],
    text: view.state.doc.toString(),
    line: caretLine,
  });
  const groupContext = { paths: [slot.model.path], text: view.state.doc.toString(), line: caretLine };
  const items: MenuItem[] = [
    { kind: "action", action: "code.showIntentions", label: "Show Context Actions", icon: "bulb-grey" },
    ...menuGroupItems("editor", groupContext, "top"),
    ...(renderedDocItems.length ? ([{ kind: "separator" }, ...renderedDocItems] as MenuItem[]) : []),
    ...(hoverItems.length ? ([{ kind: "separator" }, ...hoverItems] as MenuItem[]) : []),
    { kind: "separator" },
    // Like IDEA, Cut / Copy only with a selection.
    ...((hasSel
      ? [
          {
            label: "Cut",
            icon: "cut",
            shortcut: formatBinding(hostBinding("Meta+X")),
            disabled: view.state.readOnly,
            run: () => {
              view.focus();
              document.execCommand("cut");
            },
          },
          {
            label: "Copy",
            icon: "copy",
            shortcut: formatBinding(hostBinding("Meta+C")),
            run: () => {
              view.focus();
              document.execCommand("copy");
            },
          },
        ]
      : []) as MenuItem[]),
    {
      label: "Paste",
      icon: "paste",
      shortcut: formatBinding(hostBinding("Meta+V")),
      disabled: view.state.readOnly,
      run: () => void pasteEditorClipboard(view),
    },
    {
      label: "Copy / Paste Special",
      submenu: [
        { kind: "action", action: "editor.copyPathReference" },
        { kind: "action", action: "editor.copyPathWithLineNumber" },
        { kind: "action", action: "editor.copyAbsolutePathWithLineNumber" },
        { kind: "action", action: "editor.copyReference" },
        ...(isJsonLanguage(slot.model.getMeta().language)
          ? ([{ kind: "action", action: "editor.copyJsonPointer" }] as MenuItem[])
          : []),
        // A virtual document's `path` is not a file to point an agent at.
        ...(slot.model.virtual || isVirtualUri(slot.model.path)
          ? []
          : ([
              {
                kind: "action",
                action: "agents.copyAgentReference",
                label: "Copy Agent Reference",
                arg: [{ path: slot.model.path, lines: hasSel ? { from: first, to: last } : undefined }],
              },
            ] as MenuItem[])),
        // As in IDEA: only the format Rich-Text Copy doesn't already give; rich text takes one selection.
        ...(!hasSel
          ? []
          : editorPrefs().general.richTextCopy
            ? ([{ kind: "action", action: "code.copyAsPlainText" }] as MenuItem[])
            : view.state.selection.ranges.length === 1
              ? ([{ kind: "action", action: "code.copyAsRichText" }] as MenuItem[])
              : []),
        { kind: "action", action: "code.pasteAsPlainText" },
        { kind: "action", action: "code.pasteFromHistory" },
        ...(copyPasteSpecialItems.length ? ([{ kind: "separator" }, ...copyPasteSpecialItems] as MenuItem[]) : []),
      ],
    },
    { kind: "action", action: "editor.toggleColumnSelection", label: "Column Selection Mode" },
    { kind: "separator" },
    ...(hasSel && useProject.getState().project ? [{ kind: "action" as const, action: "find.inPath" }] : []),
    { kind: "action", action: "find.usages", label: "Find Usages" },
    // IDEA's editor popup: secondary commands live in submenus.
    {
      label: "Go To",
      submenu: [
        { kind: "action", action: "navigate.declaration", label: "Declaration or Usages" },
        { kind: "action", action: "navigate.implementation", label: "Implementation(s)" },
        { kind: "action", action: "navigate.typeDeclaration", label: "Type Declaration" },
        ...(/^(java|type)script(react)?$/.test(slot.model.getMeta()?.language ?? "")
          ? [{ kind: "action" as const, action: "navigate.sourceDefinition", label: "Source Definition" }]
          : []),
        { kind: "action", action: "navigate.superMethod", label: "Super Method" },
        { kind: "action", action: "navigate.relatedSymbol", label: "Related Symbol…" },
        { kind: "action", action: "navigate.gotoTest", label: "Test" },
        { kind: "separator" },
        { kind: "action", action: "navigate.callHierarchy", label: "Call Hierarchy" },
        { kind: "action", action: "navigate.typeHierarchy", label: "Type Hierarchy" },
        { kind: "action", action: "navigate.methodHierarchy", label: "Method Hierarchy" },
      ],
    },
    { kind: "separator" },
    {
      label: "Folding",
      submenu: [
        { kind: "action", action: "code.unfold", label: "Expand" },
        { kind: "action", action: "code.fold", label: "Collapse" },
        { kind: "action", action: "code.unfoldAll", label: "Expand All" },
        { kind: "action", action: "code.foldAll", label: "Collapse All" },
        { kind: "separator" },
        { kind: "action", action: "code.foldSelection", label: "Fold Selection / Remove Region" },
      ],
    },
    { kind: "separator" },
    { kind: "action", action: "refactor.rename", label: "Rename…" },
    {
      label: "Refactor",
      submenu: [
        { kind: "action", action: "refactor.thisMenu", label: "Refactor This…" },
        { kind: "separator" },
        { kind: "action", action: "refactor.move" },
        { kind: "action", action: "refactor.changeSignature" },
        { kind: "action", action: "refactor.extractVariable" },
        { kind: "action", action: "refactor.extractConstant" },
        { kind: "action", action: "refactor.extractMethod" },
        { kind: "action", action: "refactor.extractInterface" },
        { kind: "action", action: "refactor.extractTypeAlias" },
        { kind: "action", action: "refactor.inline" },
        { kind: "action", action: "refactor.pullMembersUp" },
        { kind: "action", action: "refactor.pushMembersDown" },
        { kind: "separator" },
        { kind: "action", action: "refactor.safeDelete" },
        { kind: "action", action: "refactor.invertBoolean" },
      ],
    },
    { kind: "action", action: "code.generate", label: "Generate…" },
    { kind: "separator" },
    // Contributed groups (Run / Debug '…', More Run/Debug).
    ...menuGroupItems("editor", groupContext, "rest"),
    ...(slot.model.virtual
      ? ([
          { kind: "separator" },
          { label: "Copy Reference", run: () => void writeClipboardText(slot.model.path) },
        ] as MenuItem[])
      : ([
          { kind: "separator" },
          { kind: "action", action: "editor.splitRight" },
          openInMenu(slot.model.path, selectedLineContext(view.state)),
          { kind: "separator" },
          localHistoryMenu(slot.model.path, true),
          {
            label: vcsMenuLabel([slot.model.path]),
            submenu: gitMenuItems({
              paths: [slot.model.path],
              file: true,
              ignore: true,
              editorSelection: true,
              caretLine,
            }),
          },
          { kind: "separator" },
          {
            kind: "action",
            action: "diff.compareWith",
            arg: slot.model.path,
            label: "Compare With…",
          },
          {
            kind: "action",
            action: "diff.compareWithClipboard",
            arg: { path: slot.model.path },
            label: "Compare with Clipboard",
          },
        ] as MenuItem[])),
  ];
  const phone = useFormFactor.getState().formFactor === "phone";
  showContextMenu(e, phone ? phoneEditorMenu(slot, view, hoverItems, caretLine) : items);
}

/** Context menu of a tab (IDEA's EditorTabPopupMenu). */
export function buildTabContextMenu(host: TabMenuHost, paneId: string, tab: Tab): MenuItem[] {
  const path = tab.input.kind === "virtual" ? undefined : tab.input.path;
  const phone = useFormFactor.getState().formFactor === "phone";
  const state = host.tabsState();
  const tabs = state.panes[paneId]?.tabs ?? [];
  const index = tabs.findIndex((t) => t.id === tab.id);
  const split = paneIds(state).length > 1;
  const project = useProject.getState().project;
  const inProject = !!path && !!project && (path === project.root || path.startsWith(`${project.root}/`));
  // The line-number rows read the caret of the active editor, so only the active tab offers them.
  const current = state.activePane === paneId && state.panes[paneId]?.active === tab.id;
  const activateThen = (run: () => void) => () => {
    host.activate(paneId, tab.id, false);
    run();
  };
  return [
    { label: "Close", shortcutAction: "editor.closeTab", run: () => void host.closeTab(paneId, tab.id) },
    { label: "Close Other Tabs", disabled: tabs.length < 2, run: () => void host.closeOthers(paneId, tab.id) },
    { label: "Close All Tabs", run: () => void host.closeAll(paneId) },
    { label: "Close Unmodified Tabs", run: () => void host.closeUnmodified(paneId) },
    ...(tabs.some((t) => t.pinned)
      ? ([{ label: "Close All but Pinned", run: () => void host.closeAll(paneId, true) }] as MenuItem[])
      : []),
    { label: "Close Tabs to the Left", disabled: index <= 0, run: () => void host.closeToLeft(paneId, tab.id) },
    {
      label: "Close Tabs to the Right",
      disabled: index < 0 || index >= tabs.length - 1,
      run: () => void host.closeToRight(paneId, tab.id),
    },
    ...(tabs.some((t) => !t.pinned && !!t.input.path && useDocMeta.getState()[t.input.path]?.readOnly)
      ? ([{ label: "Close All Read-Only Tabs", run: () => void host.closeReadOnly(paneId) }] as MenuItem[])
      : []),
    { kind: "separator" },
    ...(path
      ? ([
          ...(inProject && path !== project!.root
            ? ([{ label: "File Color", submenu: fileColorMenuItems(path) }, { kind: "separator" }] as MenuItem[])
            : []),
          {
            label: "Copy Path/Reference…",
            // The same chooser as the editor and the Project view: each way to copy with its text.
            run: () => openTabCopyPathChooser(path, inProject, current),
          },
          { kind: "separator" },
        ] as MenuItem[])
      : []),
    ...(useContributions.getState().editorKinds.get(tab.input.kind)?.rename
      ? ([
          {
            label: "Rename…",
            run: () => {
              // Show the session without moving focus into it: the name field takes the keyboard.
              host.activate(paneId, tab.id, false);
              host.requestTabRename(paneId, tab.id);
            },
          },
          { kind: "separator" },
        ] as MenuItem[])
      : []),
    ...(phone
      ? []
      : ([
          {
            label: "Split Right",
            icon: "split",
            shortcut: shortcutLabel("editor.splitRight"),
            run: activateThen(() => host.split(paneId, "row")),
          },
          {
            label: "Split and Move Right",
            shortcut: shortcutLabel("editor.splitAndMoveRight"),
            run: () => host.moveTabToSplit(paneId, tab.id, paneId, "right"),
          },
          {
            label: "Split Down",
            icon: "split-horizontal",
            shortcut: shortcutLabel("editor.splitDown"),
            run: activateThen(() => host.split(paneId, "column")),
          },
          {
            label: "Split and Move Down",
            shortcut: shortcutLabel("editor.splitAndMoveDown"),
            run: () => host.moveTabToSplit(paneId, tab.id, paneId, "bottom"),
          },
        ] as MenuItem[])),
    ...(split
      ? ([
          { label: "Move to Opposite Group", run: () => host.moveToOpposite(paneId, tab.id) },
          { label: "Open in Opposite Group", run: () => host.openInOpposite(paneId, tab.id) },
          { label: "Change Splitter Orientation", run: () => host.changeSplitOrientation(paneId) },
          {
            label: isMaximizedInSplit(state.layout, paneId) ? "Normalize Splits" : "Maximize Editor",
            run: () => host.maximizeInSplit(paneId),
          },
          { label: "Unsplit", run: () => void host.unsplit(paneId) },
          { label: "Unsplit All", run: () => void host.unsplitAll(paneId) },
        ] as MenuItem[])
      : []),
    { kind: "separator" },
    { label: tab.pinned ? "Unpin Tab" : "Pin Tab", run: () => host.togglePin(paneId, tab.id) },
    ...(tab.preview ? ([{ label: "Keep Tab Open", run: () => host.keepTab(paneId, tab.id) }] as MenuItem[]) : []),
    ...(!phone &&
    (useContributions.getState().editorKinds.get(tab.input.kind)?.openInWindow ||
      (tab.input.path &&
        (tab.input.kind === "file" || documentLifecycle(tab.input, useContributions.getState().editorKinds))))
      ? ([{ label: "Open in New Window", run: () => void host.detachTab(paneId, tab.id) }] as MenuItem[])
      : []),
    ...(host.canReturnTab(tab)
      ? ([{ label: "Move Tab to Main Window", run: () => void host.returnTab(paneId, tab.id) }] as MenuItem[])
      : []),
    { kind: "action", action: "bookmarks.bookmarkOpenTabs" },
    {
      kind: "action",
      action: "file.settings",
      arg: "editor.general.editorTabs",
      label: "Configure Editor Tabs…",
      icon: null,
    },
    { kind: "separator" },
    { kind: "action", action: "editor.reopenClosedTab", disabled: !reopenClosed(state) },
    { kind: "separator" },
    ...(path
      ? ([
          // Contributed groups (Run / Debug '…', More Run/Debug ›), each followed by a separator.
          ...menuGroupItems("editorTab", { paths: [path], text: host.tabText(tab.id) }),
          openInMenu(path),
          ...(canPhoneDownload() && !isVirtualUri(path)
            ? ([{ kind: "action", action: "file.downloadToPhone", arg: path, label: "Download" }] as MenuItem[])
            : []),
          { kind: "separator" },
          localHistoryMenu(path),
          ...(inProject
            ? ([
                { label: vcsMenuLabel([path]), submenu: gitMenuItems({ paths: [path], file: true, ignore: true }) },
              ] as MenuItem[])
            : []),
          { kind: "separator" },
          { kind: "action", action: "diff.compareWith", arg: path, label: "Compare With…" },
          { kind: "action", action: "diff.compareWithClipboard", arg: { path }, label: "Compare with Clipboard" },
          { kind: "separator" },
          { kind: "action", action: "project.rename", arg: path, label: "Rename File…" },
        ] as MenuItem[])
      : [
          // Contributed groups for tabs without a file (e.g. "Open in Tool Window").
          ...menuGroupItems("editorTab", { paths: [], input: tab.input }),
        ]),
  ];
}

/**
 * File Color submenu of a file tab: the project view's File Color rows as action items carrying
 * the path (features/project-tree owns the model and the titles), so both menus agree.
 */
/**
 * Copy Path/Reference… on a tab. The active text editor's chooser also offers the line-number
 * rows and the reference at the caret; any other tab gets the file's rows. Both open at the same
 * place, wherever the caret is.
 */
function openTabCopyPathChooser(path: string, inProject: boolean, current: boolean) {
  const editorChooser = getAction("editor.copyPathReference");
  if (current && editorChooser && isActionEnabled(editorChooser)) {
    void executeAction("editor.copyPathReference", "center");
    return;
  }
  const row = (id: string, label: string, preview: string | null) => ({
    id,
    label,
    preview,
    run: () => void executeAction(id, path),
  });
  openCopyPathChooser(
    "center",
    [
      row("project.copyAbsolutePath", "Absolute Path", pathToCopy("absolute", path)),
      row("project.copyFileName", "File Name", pathToCopy("name", path)),
      ...(inProject
        ? [
            row("project.copyRelativePath", "Path From Content Root", pathToCopy("relative", path)),
            row("project.copySourceRootPath", "Path From Source Root", pathToCopy("source", path)),
          ]
        : []),
    ],
    { paths: [path] },
  );
}

function fileColorMenuItems(path: string): MenuItem[] {
  const { project, settings } = useProject.getState();
  const current = project ? ownFileColor(relativePath(project.root, path), false, settings)?.toLowerCase() : null;
  return [
    ...FILE_COLOR_NAMES.map((name): MenuItem => ({
      kind: "action",
      action: `file.${name}`,
      arg: path,
      checked: current === name,
    })),
    { kind: "separator" },
    ...(current ? [{ kind: "action" as const, action: "file.clearColor", arg: path }] : []),
    { kind: "action", action: "file.editColors" },
  ];
}

/** Open In › for a file: Project View, Finder / Explorer / Files, associated app, Terminal. */
function openInMenu(path: string, lines?: { line: number; endLine?: number }): MenuItem {
  return {
    label: "Open In",
    submenu: [
      { kind: "action", action: "navigate.selectIn", arg: { path }, label: "Project View" },
      ...(canRevealInFileManager()
        ? [{ kind: "action" as const, action: "project.revealInFinder", arg: path, label: fileManagerName() }]
        : []),
      ...(canOpenWithSystemApp()
        ? [
            {
              kind: "action" as const,
              action: "project.openWithAssociatedApp",
              arg: path,
              label: "Associated Application",
            },
          ]
        : []),
      { kind: "action", action: "project.openInTerminal", arg: path, label: "Terminal" },
      { kind: "separator" },
      ...menuGroupItems("openIn", { paths: [path], ...lines }),
    ],
  };
}

function localHistoryMenu(path: string, selection = false): MenuItem {
  return {
    label: "Local History",
    submenu: [
      { kind: "action", action: "vcs.localHistory", arg: { path }, label: "Show History" },
      ...(selection
        ? [
            {
              kind: "action",
              action: "localHistory.showSelectionHistory",
              label: "Show History for Selection",
            } as const,
          ]
        : []),
      { kind: "action", action: "localHistory.putLabel", label: "Put Label…" },
    ],
  };
}

/**
 * Phone editor popup: flat list of the actions a touch user reaches for (intentions, docs,
 * navigation, clipboard, rename, run/VCS). The desktop's nested submenus (Folding, Refactor,
 * Rename, comparing, opening elsewhere) is left to the desktop.
 */
function phoneEditorMenu(
  slot: EditorSlot,
  view: NonNullable<EditorSlot["view"]>,
  hoverItems: MenuItem[],
  caretLine: number,
): MenuItem[] {
  const hasSel = !view.state.selection.main.empty;
  const editing = !view.state.readOnly;
  return [
    { kind: "action", action: "code.showIntentions", label: "Show Context Actions", icon: "bulb-grey" },
    { kind: "action", action: "code.quickDocumentation" },
    ...(hoverItems.length ? ([{ kind: "separator" }, ...hoverItems] as MenuItem[]) : []),
    { kind: "separator" },
    { kind: "action", action: "navigate.declaration", label: "Go to Declaration or Usages" },
    { kind: "action", action: "navigate.implementation", label: "Go to Implementation(s)" },
    { kind: "action", action: "navigate.typeDeclaration", label: "Go to Type Declaration" },
    { kind: "action", action: "find.usages", label: "Find Usages" },
    { kind: "separator" },
    ...((hasSel
      ? [
          ...(editing ? [{ label: "Cut", icon: "cut", run: () => (view.focus(), document.execCommand("cut")) }] : []),
          { label: "Copy", icon: "copy", run: () => (view.focus(), document.execCommand("copy")) },
        ]
      : []) as MenuItem[]),
    ...(editing ? ([{ label: "Paste", icon: "paste", run: () => void pasteEditorClipboard(view) }] as MenuItem[]) : []),
    slot.model.virtual
      ? { label: "Copy Reference", run: () => void writeClipboardText(slot.model.path) }
      : { kind: "action", action: "editor.copyReference" },
    { kind: "separator" },
    { kind: "action", action: "refactor.rename", label: "Rename…" },
    ...menuGroupItems("editor", { paths: [slot.model.path], text: view.state.doc.toString(), line: caretLine }),
    ...(slot.model.virtual
      ? []
      : ([
          { kind: "separator" },
          {
            label: vcsMenuLabel([slot.model.path]),
            submenu: gitMenuItems({
              paths: [slot.model.path],
              file: true,
              ignore: true,
              editorSelection: true,
              caretLine,
            }),
          },
        ] as MenuItem[])),
  ];
}
