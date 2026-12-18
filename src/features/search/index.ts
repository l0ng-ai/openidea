/**
 * Search & navigation: Search Everywhere (⇧⇧ and the Go to … choosers),
 * Recent Files / Recent Locations, Find / Replace in Files + the Find tool
 * window, the Structure tool window + File Structure popup, and bookmarks.
 */
import { EditorView } from "@codemirror/view";
import { lazyComponent, lazyWhen } from "@/ui";
import { activeEditor, focusedCellEditor, openEditorPaths, registerEditorContribution } from "@/editor/api";
import { executeAction, registerActions } from "@/platform/actions";
import { onFilesMoved, pendingFileMoves } from "@/platform/fileOps";
import { call, commands, IpcError, isTauri, onIdeEvent } from "@/platform/ipc";
import { shortcutLabel } from "@/platform/keymap";
import { isSameOrInside } from "@/platform/paths";
import { useProject } from "@/platform/project";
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
import { BookmarkPopupsOverlay } from "./bookmarks/BookmarkPopups";
import { bookmarkGutter } from "./bookmarks/gutter";
import {
  fileBookmarksInList,
  bookmarkByMnemonic,
  hasBookmark,
  loadBookmarks,
  pathBookmarkAt,
  renameBookmarks,
  renamePathBookmarks,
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

async function removeMissingBookmarks(removed: readonly string[]) {
  const { scope } = useBookmarks.getState();
  const pending = pendingFileMoves(scope);
  if (pending) await pending;
  if (scope !== useBookmarks.getState().scope) return;

  const { items, paths } = useBookmarks.getState();
  const missing = new Set(
    [...items, ...paths].map((b) => b.path).filter((path) => removed.some((p) => isSameOrInside(path, p))),
  );
  if (!missing.size) return;
  // A delayed watcher notification can also arrive after a rollback or Undo restored the path.
  if (isTauri())
    await Promise.all(
      [...missing].map(async (path) => {
        try {
          await call(commands.fsEntryKind(path));
        } catch (e) {
          if (e instanceof IpcError && e.kind === "notFound") return;
        }
        missing.delete(path);
      }),
    );
  if (!missing.size || scope !== useBookmarks.getState().scope) return;
  updateBookmarkData((d) => ({
    ...d,
    items: d.items.filter((b) => !missing.has(b.path)),
    paths: d.paths.filter((b) => !missing.has(b.path)),
  }));
}

/** Single-line editor selection, used to prefill search fields. */
/**
 * The single-line selection a search starts from: the focused editor's (a Find in Files preview,
 * a diff pane), else the active editor's, as IDEA reads it from the editor in the action's context.
 */
export function editorSelectionText(): string | null {
  const focused = document.activeElement?.closest(".cm-editor");
  const view = (focused instanceof HTMLElement ? EditorView.findFromDOM(focused) : null) ?? activeEditor()?.view;
  if (!view) return null;
  const { from, to } = view.state.selection.main;
  if (from === to || to - from > 200) return null;
  const text = view.state.sliceDoc(from, to);
  return text.includes("\n") ? null : text;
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

function jumpBookmark(dir: 1 | -1) {
  const handle = activeEditor();
  const items = useBookmarks.getState().items;
  if (!items.length) return;
  const path = handle?.ctx.path;
  const line = handle ? handle.view.state.doc.lineAt(handle.view.state.selection.main.head).number - 1 : -1;
  const order = items.map((b) => ({ b, k: `${b.path}\u0000${String(b.line).padStart(9, "0")}` }));
  const cur = `${path ?? ""}\u0000${String(line).padStart(9, "0")}`;
  const sorted = order.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  const next =
    dir === 1
      ? (sorted.find((x) => x.k > cur) ?? sorted[0])
      : ([...sorted].reverse().find((x) => x.k < cur) ?? sorted[sorted.length - 1]);
  if (next) void openLocation(next.b.path, { line: next.b.line, col: 0 });
}

const useEverywhereOpen = () => useSearchEverywhere((s) => s.open);
const useRecentOpen = () => useRecentPopup((s) => s.open !== null);
const useFindOpen = () => useFindPopup((s) => s.open);
const useFileStructureOpen = () => useFileStructurePopup((s) => s.open);

export function activate(): void | (() => void) {
  const se = (tab: Parameters<typeof showSearchEverywhere>[0]) => () => {
    closeAllPopups("everywhere");
    showSearchEverywhere(tab, { query: editorSelectionText() ?? undefined });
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
            ...(on ? {} : { icon: "bookmark" as const }),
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
        const on = targets.every((t) => pathBookmarkAt(useBookmarks.getState().paths, t.path));
        return [
          {
            label: on ? "Remove Bookmark" : "Add Bookmark",
            icon: "bookmark",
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
        icon: "search",
        keywords: ["grep", "search in path"],
        when: "projectOpen",
        run: ({ arg, ctx }) => {
          closeAllPopups("find");
          showFindPopup(false, { ...parseFindArg(arg, ctx), selection: editorSelectionText() });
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
        icon: "replace",
        when: "projectOpen",
        run: ({ arg, ctx }) => {
          closeAllPopups("find");
          showFindPopup(true, { ...parseFindArg(arg, ctx), selection: editorSelectionText() });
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
            if (b) void openLocation(b.path, { line: b.line, col: 0 });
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
    ]),
  ];

  const onProject = (root: string | null) => {
    closeAllPopups();
    disposeFindWindow();
    loadBookmarks(root);
  };
  onProject(useProject.getState().project?.root ?? null);
  disposers.push(
    useProject.subscribe((s, prev) => {
      if (s.project?.root === prev.project?.root) return;
      onProject(s.project?.root ?? null);
      resetTracking();
      // A directory scope pointed into the previous project.
      if (useFindPopup.getState().scopeTab === "directory")
        useFindPopup.setState({ scopeTab: "project", directory: "" });
    }),
    onFilesMoved((moves) => {
      if (!moves.length) return;
      updateBookmarkData((d) => ({
        ...d,
        items: moves.reduce((items, { from, to }) => renameBookmarks(items, from, to), d.items),
        paths: moves.reduce((paths, { from, to }) => renamePathBookmarks(paths, from, to), d.paths),
      }));
    }),
    onIdeEvent("fsChanged", (e) => {
      if (e.ignoreRules?.length)
        for (const tab of useFindWindow.getState().tabs) if (!tab.editorResults) rerunFindTab(tab.id);
      if (e.removed.length) void removeMissingBookmarks(e.removed);
    }),
  );

  return () => {
    closeAllPopups();
    disposeFindWindow();
    disposeCategoryActions();
    disposers.reverse().forEach((d) => d());
  };
}
