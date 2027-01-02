/**
 * Search & navigation: Search Everywhere (⇧⇧ and the Go to … choosers),
 * Recent Files / Recent Locations, Find / Replace in Files + the Find tool
 * window, the Structure tool window + File Structure popup, and bookmarks.
 */
import { EditorView } from "@codemirror/view";
import { lazyComponent, lazyWhen } from "@/ui";
import { activeEditor, focusedCellEditor, openEditorPaths, registerEditorContribution } from "@/editor/api";
import { executeAction, registerActions } from "@/platform/actions";
import { onFileOperation, onFilesMoved } from "@/platform/fileOps";
import { onIdeEvent } from "@/platform/ipc";
import { shortcutLabel } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { isSwitchingTransport, projectLocation } from "@/platform/remote";
import { EDIT_SCOPES_ACTION } from "@/platform/search";
import { isVirtualUri } from "@/platform/virtualDocs";
import {
  maybeEditorService,
  onSearchCategoriesChanged,
  provideFindResults,
  registerMenuGroup,
  registerOverlay,
  registerToolWindow,
  searchCategories,
} from "@/workbench/contributions";
import { bookmarkGutter, followClosedBookmarks } from "./bookmarks/gutter";
import {
  fileBookmarksInList,
  bookmarkByMnemonic,
  checkBookmarkFiles,
  checkBookmarksIn,
  followFileMoves,
  hasBookmark,
  isBookmarkThere,
  linesOf,
  loadBookmarks,
  openBookmark,
  pathBookmarkAt,
  recheckBookmarkFiles,
  toggleBookmark,
  togglePathBookmarks,
  toggleMnemonic,
  updateBookmarkData,
  updateBookmarks,
  useBookmarkPopups,
  useBookmarks,
  useBookmarksHeaderMenu,
} from "./bookmarks/store";
import { openLocation } from "./common/open";
import { maybeToolWindowService } from "./common/services";
import { installTracking, resetTracking } from "./common/tracking";
import { hideSearchEverywhere, showSearchEverywhere, useSearchEverywhere } from "./everywhere/store";
import { canExportFind, exportFindToTextFile } from "./find/findExport";
import { ScopesDialogOverlay, showScopesDialog } from "./find/ScopesDialog";
import { hideFindPopup, parseFindArg, runFindPopupCommand, showFindPopup, useFindPopup } from "./find/store";
import {
  disposeFindWindow,
  findTreeActions,
  openEditorResults,
  rerunActiveFindTab,
  rerunFindTab,
  useFindHeaderMenu,
  useFindWindow,
} from "./find/windowStore";
import { cycleSwitcher, hideRecentPopup, showRecentPopup, useRecentPopup } from "./recent/store";
import { useFileStructurePopup } from "./structure/popupStore";
import { useOutline, useStructureHeaderMenu, useStructureOptions } from "./structure/store";
import { tx } from "@/platform/i18n";

const BookmarkPopupsOverlay = lazyWhen(
  () => useBookmarkPopups((s) => !!(s.chooser || s.list || s.editing || s.naming)),
  () => import("./bookmarks/BookmarkPopups").then((m) => m.BookmarkPopupsOverlay),
  { prefetch: true },
);

const MAX_QUERY = 200;

/** `text` as a search query: one line, not too long. */
const queryOf = (text: string): string | null =>
  text && text.length <= MAX_QUERY && !/[\r\n]/.test(text) ? text : null;

/** Text selected on the page outside an editor, such as in an agent's reply. */
function pageSelectionText(): string | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return null;
  const node = selection.anchorNode;
  const element = node instanceof Element ? node : node?.parentElement;
  // An editor's own selection may reach past the lines it has drawn.
  if (!element || element.closest(".cm-editor")) return null;
  return selection.toString().trim() || null;
}

/**
 * The single-line selection a search starts from: text selected on the page, else the focused
 * editor's (a Find in Files preview, a diff pane), else the active editor's, as IDEA reads it from
 * the component in the action's context.
 */
export function searchSelectionText(): string | null {
  const page = pageSelectionText();
  if (page) return queryOf(page);
  const focused = document.activeElement?.closest(".cm-editor");
  const view = (focused instanceof HTMLElement ? EditorView.findFromDOM(focused) : null) ?? activeEditor()?.view;
  if (!view) return null;
  const { from, to } = view.state.selection.main;
  return to - from > MAX_QUERY ? null : queryOf(view.state.sliceDoc(from, to));
}

/** The active editor's caret line (and where to show a popup for it). */
export function caretLine(): { path: string; line: number; text: string; at?: { x: number; y: number } } | null {
  // A notebook cell editor has no line in a bookmarkable file yet: no bookmark rather
  // than the last text tab's caret (the notebook's own lines are a later step).
  if (focusedCellEditor()) return null;
  const handle = activeEditor();
  if (!handle) return null;
  const head = handle.view.state.selection.main.head;
  const line = handle.view.state.doc.lineAt(head);
  const coords = handle.view.coordsAtPos(head);
  return {
    path: handle.ctx.path,
    line: line.number - 1,
    text: line.text,
    at: coords ? { x: coords.left, y: coords.bottom + 2 } : undefined,
  };
}

/** Bookmark description from the editor selection (F3 on a selection, as in IDEA). */
function selectionDescription(): string | null {
  const view = activeEditor()?.view;
  if (!view) return null;
  const { from, to } = view.state.selection.main;
  const text = view.state
    .sliceDoc(from, Math.min(to, from + 1000))
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

type PopupKind = "everywhere" | "recent" | "find" | "fileStructure" | "bookmarks";

function closeAllPopups(except?: PopupKind) {
  if (except !== "bookmarks") useBookmarkPopups.setState({ chooser: null, list: false });
  if (except !== "everywhere") hideSearchEverywhere();
  if (except !== "recent") hideRecentPopup();
  if (except !== "find") hideFindPopup();
  if (except !== "fileStructure" && useFileStructurePopup.getState().open)
    useFileStructurePopup.setState({ open: false });
}

function lineText(path: string, line: number): string {
  const handle = activeEditor();
  const doc = handle?.ctx.path === path ? handle.view.state.doc : null;
  return doc && line < doc.lines ? doc.line(line + 1).text : "";
}

function activeFileBookmarkTargets(): { path: string; dir: boolean }[] {
  const service = maybeEditorService();
  const path = service ? service.activePath() : focusedCellEditor() ? null : activeEditor()?.ctx.path;
  return path && !isVirtualUri(path) ? [{ path, dir: false }] : [];
}

/** Files open in editor tabs that a file bookmark can point to. */
function openTabFiles(): string[] {
  return openEditorPaths().filter((path) => !isVirtualUri(path));
}

async function jumpBookmark(dir: 1 | -1) {
  const handle = activeEditor();
  const { items, scope } = useBookmarks.getState();
  const path = handle?.ctx.path;
  const line = handle ? handle.view.state.doc.lineAt(handle.view.state.selection.main.head).number - 1 : -1;
  const order = items
    .filter((b) => !b.lost)
    .map((b) => ({ b, k: `${b.path}\u0000${String(b.line).padStart(9, "0")}` }));
  const cur = `${path ?? ""}\u0000${String(line).padStart(9, "0")}`;
  const sorted = order.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  if (dir === -1) sorted.reverse();
  const isAhead = (x: { k: string }) => (dir === 1 ? x.k > cur : x.k < cur);
  for (const { b } of [...sorted.filter(isAhead), ...sorted.filter((x) => !isAhead(x))]) {
    // oxlint-disable-next-line no-await-in-loop -- the first one that is on disk
    const there = await isBookmarkThere(b);
    if (useBookmarks.getState().scope !== scope) return;
    if (there) return void openLocation(b.path, { line: b.line, col: 0 });
  }
}

/** The line of the next bookmark in the active editor's file, going round at its end as IDEA does. */
function bookmarkLineInEditor(dir: 1 | -1): { path: string; line: number } | null {
  const at = caretLine();
  const handle = activeEditor();
  if (!at || !handle) return null;
  // The file may have got shorter while nothing watched it.
  const { lines: count } = handle.view.state.doc;
  const there = useBookmarks.getState().items.filter((b) => !b.lost && b.line < count);
  const lines = linesOf(there, at.path);
  const line =
    dir === 1
      ? (lines.find((l) => l > at.line) ?? lines[0])
      : (lines.findLast((l) => l < at.line) ?? lines[lines.length - 1]);
  // The tab's own path: a file opened through a link has the bookmarks of the file it leads to.
  return line === undefined || line === at.line ? null : { path: handle.tabPath ?? at.path, line };
}

function jumpBookmarkInEditor(dir: 1 | -1) {
  const next = bookmarkLineInEditor(dir);
  if (next) return openLocation(next.path, { line: next.line, col: 0 });
}

const useEverywhereOpen = () => useSearchEverywhere((s) => s.open);
const useRecentOpen = () => useRecentPopup((s) => s.open !== null);
const useFindOpen = () => useFindPopup((s) => s.open);
const useFileStructureOpen = () => useFileStructurePopup((s) => s.open);

export function activate(): void | (() => void) {
  const se = (tab: Parameters<typeof showSearchEverywhere>[0]) => () => {
    closeAllPopups("everywhere");
    showSearchEverywhere(tab, { query: searchSelectionText() ?? undefined });
  };

  // Each plugin's Search Everywhere category gets its own action: tabs follow the enabled
  // plugins' order, so Tab-cycling to one is unreliable, while a keymap can name it directly.
  // No default shortcut: the user binds one in Settings › Keymap.
  let disposeCategoryActions: () => void = () => {};
  const registerCategoryActions = () => {
    disposeCategoryActions();
    const categories = searchCategories();
    disposeCategoryActions = categories.length
      ? registerActions(
          categories.map((category) => ({
            id: `navigate.searchEverywhere.${category.id.replace(/[^A-Za-z0-9_.-]/g, ".")}`,
            title: tx`Search Everywhere: ${category.title}`,
            category: "Navigate" as const,
            keywords: ["search everywhere", category.title],
            when: "projectOpen",
            run: se(category.id),
          })),
        )
      : () => {};
  };
  registerCategoryActions();

  const disposers: Array<() => void> = [
    followClosedBookmarks(),
    onSearchCategoriesChanged(registerCategoryActions),
    installTracking(),
    provideFindResults(openEditorResults),

    registerOverlay({
      id: "search.everywhere",
      component: lazyWhen(
        useEverywhereOpen,
        () => import("./everywhere/SearchEverywhere").then((m) => m.SearchEverywhereOverlay),
        { prefetch: true },
      ),
    }),
    registerOverlay({
      id: "search.recent",
      component: lazyWhen(useRecentOpen, () => import("./recent/RecentPopups").then((m) => m.RecentPopupsOverlay), {
        prefetch: true,
      }),
    }),
    registerOverlay({
      id: "search.findInFiles",
      component: lazyWhen(useFindOpen, () => import("./find/FindInFiles").then((m) => m.FindInFilesOverlay), {
        prefetch: true,
      }),
    }),
    registerOverlay({ id: "search.scopes", component: ScopesDialogOverlay }),
    registerOverlay({
      id: "search.fileStructure",
      component: lazyWhen(
        useFileStructureOpen,
        () => import("./structure/StructureView").then((m) => m.FileStructureOverlay),
        { prefetch: true },
      ),
    }),
    registerOverlay({ id: "search.bookmarks", component: BookmarkPopupsOverlay }),

    registerToolWindow({
      id: "structure",
      title: "Structure",
      icon: "toolwindow-structure",
      anchor: "left",
      // Left Bottom (split), as in IDEA: shows below Project.
      secondary: true,
      order: 20,
      component: lazyComponent(() => import("./structure/StructureView").then((m) => m.StructureView)),
      headerActions: lazyComponent(() => import("./structure/StructureView").then((m) => m.StructureHeaderActions)),
      headerMenu: useStructureHeaderMenu,
      plainTitle: true,
    }),
    registerToolWindow({
      id: "bookmarks",
      title: "Bookmarks",
      icon: "toolwindow-bookmarks",
      // Left Bottom (split) with Structure, as in IDEA.
      anchor: "left",
      secondary: true,
      order: 30,
      stripe: "onUse",
      component: lazyComponent(() => import("./bookmarks/BookmarksView").then((m) => m.BookmarksView)),
      headerActions: lazyComponent(() => import("./bookmarks/BookmarksView").then((m) => m.BookmarksActions)),
      headerMenu: useBookmarksHeaderMenu,
      useBadge: () => null,
    }),
    registerToolWindow({
      id: "find",
      title: "Find",
      icon: "toolwindow-find",
      anchor: "bottom",
      stripe: "onUse",
      sessionContent: true,
      order: 5,
      component: lazyComponent(() => import("./find/FindToolWindow").then((m) => m.FindToolWindow)),
      headerContent: lazyComponent(() => import("./find/FindToolWindow").then((m) => m.FindTabs)),
      headerMenu: useFindHeaderMenu,
    }),

    registerEditorContribution({
      id: "search.bookmarks",
      order: 50,
      extensions: (ctx) =>
        bookmarkGutter(ctx.path, (line) => void executeAction("navigate.toggleBookmark", { path: ctx.path, line })),
    }),
    registerMenuGroup({
      // Select In › Structure: the Structure tool window follows the active editor.
      id: "search.structure.selectIn",
      menus: ["selectIn"],
      items: (_menu, { paths: [path] }) =>
        path && activeEditor()?.ctx.path === path
          ? [
              {
                label: "Structure",
                icon: "toolwindow-structure",
                run: () => maybeToolWindowService()?.show("structure", true),
              },
            ]
          : [],
    }),
    registerMenuGroup({
      id: "search.bookmarks",
      menus: ["editorGutter"],
      order: 20,
      items: (_menu, { paths: [path], line }) => {
        if (!path || line == null) return [];
        const on = hasBookmark(useBookmarks.getState().items, path, line);
        return [
          ...(on
            ? [
                {
                  label: "Rename Bookmark…",
                  run: () => useBookmarkPopups.setState({ editing: { path, line } }),
                },
              ]
            : []),
          {
            label: on ? "Delete Bookmark" : "Add Bookmark",
            shortcut: shortcutLabel("navigate.toggleBookmark"),
            run: () => void executeAction("navigate.toggleBookmark", { path, line }),
          },
        ];
      },
    }),

    registerMenuGroup({
      // File / folder bookmarks (IDEA's Bookmarks › Toggle Bookmark on the project view and editor tabs).
      id: "search.bookmarks.files",
      menus: ["projectView", "editorTab"],
      order: 60,
      items: (_menu, { paths, dirs }) => {
        const targets = paths
          .map((path, i) => ({ path, dir: dirs?.[i] ?? false }))
          .filter((t) => !isVirtualUri(t.path));
        if (!targets.length) return [];
        const on = targets.every((t) => pathBookmarkAt(useBookmarks.getState().paths, t));
        return [
          {
            label: on ? "Remove Bookmark" : "Add Bookmark",
            run: () => void executeAction("bookmarks.toggleFileBookmark", { targets }),
          },
        ];
      },
    }),

    registerActions([
      {
        id: "navigate.searchEverywhere",
        title: "Search Everywhere",
        category: "Navigate",
        icon: "search",
        keywords: ["find", "goto", "everything"],
        run: se("all"),
      },
      {
        id: "navigate.gotoClass",
        title: "Go to Class…",
        category: "Navigate",
        keywords: ["type", "interface", "struct"],
        when: "projectOpen",
        run: se("classes"),
      },
      {
        id: "navigate.gotoFile",
        title: "Go to File…",
        category: "Navigate",
        icon: "file",
        keywords: ["open file"],
        when: "projectOpen",
        run: se("files"),
      },
      {
        id: "navigate.gotoSymbol",
        title: "Go to Symbol…",
        category: "Navigate",
        keywords: ["function", "method", "field"],
        when: "projectOpen",
        run: se("symbols"),
      },
      {
        // The request mappings the IDE indexed (Search Everywhere's Endpoints): type a URL, open its
        // handler. No default shortcut; RestfulToolkit users bind `Ctrl+\` in Settings › Keymap.
        id: "navigate.gotoEndpoint",
        title: "Go to Endpoint…",
        category: "Navigate",
        keywords: ["url", "route", "request mapping", "service url"],
        when: "projectOpen",
        run: se("endpoints"),
      },
      {
        id: "navigate.findAction",
        title: "Find Action…",
        category: "Help",
        keywords: ["command", "palette"],
        run: se("actions"),
      },
      {
        id: "navigate.searchText",
        title: "Search Text Everywhere",
        category: "Navigate",
        keywords: ["grep", "find text"],
        when: "projectOpen",
        run: se("text"),
      },
      {
        id: "navigate.recentFiles",
        title: "Recent Files",
        category: "Navigate",
        icon: "history",
        keywords: ["switcher"],
        when: "projectOpen",
        run: () => {
          closeAllPopups("recent");
          showRecentPopup("files");
        },
      },
      {
        id: "navigate.switcher",
        title: "Switcher",
        category: "Navigate",
        keywords: ["recent files", "tabs"],
        when: "projectOpen",
        run: () => {
          closeAllPopups("recent");
          cycleSwitcher(1);
        },
      },
      {
        id: "navigate.switcherBack",
        title: "Switcher (Backward)",
        category: "Navigate",
        hidden: true,
        when: "projectOpen",
        run: () => {
          closeAllPopups("recent");
          cycleSwitcher(-1);
        },
      },
      {
        id: "navigate.recentLocations",
        title: "Recent Locations",
        category: "Navigate",
        icon: "clock",
        when: "projectOpen",
        run: () => {
          closeAllPopups("recent");
          showRecentPopup("locations");
        },
      },
      {
        id: "find.inPath",
        title: "Find in Files…",
        category: "Find",
        keywords: ["grep", "search in path"],
        when: "projectOpen",
        run: ({ arg, ctx }) => {
          closeAllPopups("find");
          showFindPopup(false, { ...parseFindArg(arg, ctx), selection: searchSelectionText() });
        },
      },
      {
        // Rerun the selected search; ⌘R in the Find tool window, as in IDEA.
        id: "find.rerun",
        title: "Rerun Search",
        category: "Find",
        icon: "refresh",
        when: "projectOpen && activeToolWindow == 'find'",
        run: rerunActiveFindTab,
      },
      {
        id: "find.expandAll",
        title: "Expand All",
        category: "Find",
        icon: "expand-all",
        when: "projectOpen && activeToolWindow == 'find'",
        keyWhen: "!embeddedEditorFocus && !findBarFocus",
        run: () => findTreeActions.setAll?.(false),
      },
      {
        id: "find.collapseAll",
        title: "Collapse All",
        category: "Find",
        icon: "collapse-all",
        when: "projectOpen && activeToolWindow == 'find'",
        keyWhen: "!embeddedEditorFocus && !findBarFocus",
        run: () => findTreeActions.setAll?.(true),
      },
      {
        // IDEA's ExportToTextFile in the Find tool window (Alt+O in the results' context menu).
        id: "find.exportToTextFile",
        title: "Export to Text File…",
        description: "Save the Find results as a text file",
        category: "Find",
        icon: "export",
        when: "projectOpen && activeToolWindow == 'find'",
        keywords: ["find", "results", "save", "report", "txt"],
        enabled: () => canExportFind(),
        run: () => exportFindToTextFile(),
      },
      {
        id: EDIT_SCOPES_ACTION,
        title: "Edit Scopes…",
        category: "Find",
        keywords: ["custom scope", "file pattern"],
        when: "projectOpen",
        run: ({ arg }) => showScopesDialog(arg),
      },
      {
        id: "find.replaceInPath",
        title: "Replace in Files…",
        category: "Find",
        when: "projectOpen",
        run: ({ arg, ctx }) => {
          closeAllPopups("find");
          showFindPopup(true, { ...parseFindArg(arg, ctx), selection: searchSelectionText() });
        },
      },
      // Keys of the Find in Files popup that are global shortcuts elsewhere (bound after them).
      ...(
        [
          ["find.popup.nextResult", "Next Result", "nextResult"],
          ["find.popup.previousResult", "Previous Result", "previousResult"],
          ["find.popup.openResult", "Open Result", "openResult"],
          ["find.popup.recentSearches", "Recent Searches", "recentSearches"],
        ] as const
      ).map(([id, title, command]) => ({
        id,
        title,
        category: "Find",
        hidden: true,
        when: "findPopupOpen",
        run: () => void runFindPopupCommand(command),
      })),
      {
        id: "navigate.fileStructure",
        title: "File Structure",
        category: "Navigate",
        icon: "structure",
        keywords: ["outline", "members"],
        run: () => {
          // Pressed again, IDEA toggles "Show inherited members" (when the server knows supertypes).
          if (useFileStructurePopup.getState().open) {
            if (useOutline.getState().inheritedSupported)
              useStructureOptions.setState((s) => ({ showInherited: !s.showInherited }));
            return;
          }
          closeAllPopups("fileStructure");
          useFileStructurePopup.setState({ open: true });
        },
      },
      {
        id: "navigate.toggleBookmark",
        title: "Toggle Bookmark",
        category: "Bookmarks",
        icon: "bookmark",
        when: "projectOpen",
        run: ({ arg }) => {
          const a = (arg ?? {}) as { path?: unknown; line?: unknown };
          if (typeof a.path === "string" && typeof a.line === "number") {
            const { path, line } = a as { path: string; line: number };
            updateBookmarks((list) => toggleBookmark(list, path, line, lineText(path, line)));
            return;
          }
          if (focusedCellEditor()) {
            const targets = activeFileBookmarkTargets();
            updateBookmarkData((d) => togglePathBookmarks(d, targets));
            return;
          }
          const at = caretLine();
          if (!at) return;
          const description = selectionDescription();
          updateBookmarks((list) => toggleBookmark(list, at.path, at.line, at.text, Date.now(), description));
        },
      },
      {
        id: "bookmarks.toggleFileBookmark",
        title: "Toggle File Bookmark",
        category: "Bookmarks",
        icon: "bookmark",
        when: "projectOpen",
        run: ({ arg }) => {
          const given = (arg as { targets?: unknown } | undefined)?.targets;
          const targets = Array.isArray(given)
            ? given.filter((t): t is { path: string; dir: boolean } => typeof t?.path === "string")
            : activeFileBookmarkTargets();
          updateBookmarkData((d) =>
            togglePathBookmarks(
              d,
              targets.map((t) => ({ path: t.path, dir: !!t.dir })),
            ),
          );
        },
      },
      {
        id: "bookmarks.newList",
        title: "New Bookmark List…",
        category: "Bookmarks",
        when: "projectOpen",
        run: () => {
          useBookmarkPopups.setState({ naming: {} });
        },
      },
      {
        // IDEA's BookmarkOpenTabs: the files of every open tab into a new list.
        id: "bookmarks.bookmarkOpenTabs",
        title: "Bookmark Open Tabs…",
        category: "Bookmarks",
        when: "projectOpen",
        enabled: () => openTabFiles().length > 0,
        run: () => {
          const files = openTabFiles();
          useBookmarkPopups.setState({
            naming: { then: (id) => updateBookmarkData((d) => fileBookmarksInList(d, files, id)) },
          });
        },
      },
      {
        id: "navigate.toggleBookmarkWithMnemonic",
        title: "Toggle Bookmark with Mnemonic",
        category: "Bookmarks",
        when: "projectOpen && textEditorActive",
        run: () => {
          const at = caretLine();
          if (!at) return;
          closeAllPopups("bookmarks");
          useBookmarkPopups.setState({ chooser: at });
        },
      },
      ...[..."0123456789"].flatMap((d) => [
        {
          id: `navigate.toggleBookmark${d}`,
          title: tx`Toggle Bookmark ${d}`,
          category: "Bookmarks",
          when: "projectOpen && textEditorActive",
          run: () => {
            const at = caretLine();
            if (at) updateBookmarks((list) => toggleMnemonic(list, at.path, at.line, at.text, d));
          },
        },
        {
          id: `navigate.gotoBookmark${d}`,
          title: tx`Go to Bookmark ${d}`,
          category: "Bookmarks",
          when: "projectOpen",
          run: () => {
            const b = bookmarkByMnemonic(useBookmarks.getState().items, d);
            if (b) openBookmark(b, () => openLocation(b.path, { line: b.line, col: 0 }));
          },
        },
      ]),
      {
        // ⌘F3 opens the Bookmarks popup, as IDEA; the tool window stays on its own shortcut.
        id: "navigate.showBookmarks",
        title: "Show Bookmarks",
        category: "Bookmarks",
        icon: "bookmark",
        when: "projectOpen",
        run: () => {
          closeAllPopups("bookmarks");
          useBookmarkPopups.setState({ list: true });
        },
      },
      {
        id: "navigate.nextBookmark",
        title: "Next Bookmark",
        category: "Bookmarks",
        when: "projectOpen",
        run: () => jumpBookmark(1),
      },
      {
        id: "navigate.prevBookmark",
        title: "Previous Bookmark",
        category: "Bookmarks",
        when: "projectOpen",
        run: () => jumpBookmark(-1),
      },
      {
        id: "navigate.nextBookmarkInEditor",
        title: "Next Line Bookmark in Editor",
        category: "Bookmarks",
        when: "projectOpen",
        enabled: () => !!bookmarkLineInEditor(1),
        run: () => jumpBookmarkInEditor(1),
      },
      {
        id: "navigate.prevBookmarkInEditor",
        title: "Previous Line Bookmark in Editor",
        category: "Bookmarks",
        when: "projectOpen",
        enabled: () => !!bookmarkLineInEditor(-1),
        run: () => jumpBookmarkInEditor(-1),
      },
    ]),
  ];

  const onProject = (root: string | null) => {
    closeAllPopups();
    disposeFindWindow();
    loadBookmarks(root);
  };
  let location = projectLocation(useProject.getState().project?.root);
  onProject(useProject.getState().project?.root ?? null);
  window.addEventListener("focus", recheckBookmarkFiles);
  disposers.push(
    () => window.removeEventListener("focus", recheckBookmarkFiles),
    useProject.subscribe((s, prev) => {
      const from = location;
      location = projectLocation(s.project?.root);
      if (s.project?.root === prev.project?.root) {
        if (location !== from && !isSwitchingTransport()) {
          closeAllPopups();
          disposeFindWindow();
        }
        // A folder was attached again, or another host has the same path.
        if (s.project !== prev.project || (prev.opening && !s.opening)) void checkBookmarkFiles();
        return;
      }
      onProject(s.project?.root ?? null);
      resetTracking();
      // A directory scope pointed into the previous project.
      if (useFindPopup.getState().scopeTab === "directory")
        useFindPopup.setState({ scopeTab: "project", directory: "" });
    }),
    onFilesMoved((moves) => {
      if (moves.length) followFileMoves(moves);
    }),
    onIdeEvent("fsChanged", (e) => {
      if (e.ignoreRules?.length)
        for (const tab of useFindWindow.getState().tabs) if (!tab.editorResults) rerunFindTab(tab.id);
      checkBookmarksIn([...e.removed, ...e.created, ...e.modified]);
    }),
    // The disk is not watched everywhere: not in excluded folders on Linux, nor outside the project.
    onFileOperation((op) => checkBookmarksIn(op.paths)),
    onIdeEvent("excludedDirsChanged", (e) => checkBookmarksIn(e.dirs)),
  );

  return () => {
    closeAllPopups();
    disposeFindWindow();
    disposeCategoryActions();
    disposers.reverse().forEach((d) => d());
  };
}
