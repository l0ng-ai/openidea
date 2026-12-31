import { writeClipboardText } from "@/platform/clipboard";
import { fileTypeDetector } from "@/platform/fileTypes";
import {
  onSearchCategoriesChanged,
  onEndpointsChanged,
  useFileDecoration,
  useSearchPlugins,
} from "@/workbench/contributions";
import { useFilePresentation } from "@/ui/filePresentation";
import { useRowHeight } from "@/ui/density";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import clsx from "clsx";
import { actionToggled, executeAction, executeActionFrom, getAction } from "@/platform/actions";
import { onIdeEvent, type LanguageInfo, type ProjectFileSet } from "@/platform/ipc";
import { tx as translate, useTx } from "@/platform/i18n";
import {
  formatBinding,
  hasPrimaryModifier,
  hostBinding,
  isMacHost,
  registerKeyClaim,
  shortcutLabel,
} from "@/platform/keymap";
import {
  Checkbox,
  Dialog,
  HighlightedText,
  Icon,
  IconButton,
  List,
  Menu,
  Spinner,
  SplitGroup,
  SplitPanel,
  SplitHandle,
  SymbolBadge,
  Select,
  Toggle,
  listNavigate,
  selectRow,
  selectedRows,
  rowSelectionMode,
  showContextMenu,
  type RowSelection,
  type MenuItem,
  T,
} from "@/ui";
import { onLibraryRootsChanged } from "@/editor/api";
import { isClassFile } from "@/platform/classFiles";
import { highlightTokens, languageForPath, type CodeToken } from "@/editor/lsp/markdown";
import { badgeKind, basename, openInListOrder, openLocation, projectRoot, relDir, relPath } from "../common/open";
import { parseLocationQuery } from "../common/query";
import { useFormFactor } from "@/platform/formFactor";
import { setTextSearchOption, useFindPopup } from "../find/store";
import { CodePreview, type PreviewHighlight } from "../find/parts";
import { SeController, type SeSnapshot } from "./controller";
import { ipcDeps, loadLanguages } from "./deps";
import { filterActive, isFilterTab, resolveFilter } from "./filters";
import { FilterPopup } from "./FilterPopup";
import {
  MORE_STEP_ALL,
  MORE_STEP_TAB,
  sectionTitle,
  searchTabs,
  isCustomTab,
  buildRows,
  groupJump,
  isSectionRow,
  parseCommand,
  pluginRows,
  stableIndex,
  topResultSettled,
  type SeRow,
  type SeTab,
  type SectionId,
} from "./model";
import {
  SE_MIN_HEIGHT,
  SE_MIN_WIDTH,
  hideSearchEverywhere,
  loadSearchEverywhereSize,
  onSearchEverywhereQuery,
  pushRecentAction,
  pushSearchHistory,
  saveSearchEverywhereSize,
  searchHistory,
  selectSearchEverywhereTab,
  setIncludeNonProject,
  setSearchEverywherePreview,
  useSearchEverywhere,
  widenSearchEverywhere,
} from "./store";
import styles from "./SearchEverywhere.module.css";
import { isImeKey } from "@/platform/ime";
import { nativePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import {
  materializedLibraryContainer,
  sourceOriginArchiveName,
  sourceOriginContainer,
  useLibrarySourceOrigin,
  useLibrarySourceOrigins,
} from "@/platform/libraryOrigin";
import { isVirtualUri, virtualContainer } from "@/platform/virtualDocs";

type SeScope = "allPlaces" | ProjectFileSet;

const SE_SCOPES: Array<{ value: SeScope; label: string }> = [
  { value: "allPlaces", label: "All Places" },
  { value: "all", label: "Project Files" },
  { value: "production", label: "Project Production Files" },
  { value: "test", label: "Project Test Files" },
];

/** Keys the query field handles itself (`onKeyDown`), in every modifier combination. */
const SEARCH_KEYS: ReadonlySet<string> = new Set(["Enter", "Tab", "ArrowUp", "ArrowDown", "PageUp", "PageDown"]);

const TEXT_OPTION_MNEMONICS: Readonly<Record<string, "caseSensitive" | "wholeWord" | "isRegex">> = {
  KeyC: "caseSensitive",
  KeyW: "wholeWord",
  KeyX: "isRegex",
};

/**
 * macOS's Ctrl+N / Ctrl+P (Emacs-style, as in the completion popup): the arrow key they stand for.
 * Elsewhere Ctrl+N is a keymap action (Go to Class), so they stay unclaimed.
 */
function emacsArrow(e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): "ArrowDown" | "ArrowUp" | null {
  if (!isMacHost() || !e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return null;
  const key = e.key.toLowerCase();
  return key === "n" ? "ArrowDown" : key === "p" ? "ArrowUp" : null;
}

/** Keeps the global keymap off the keys the query field handles while it has focus. */
export function claimSearchKeys(input: () => HTMLElement | null): () => void {
  return registerKeyClaim((e) => e.target === input() && (SEARCH_KEYS.has(e.key) || emacsArrow(e) !== null));
}
const ROW = 24;
const MIN_LIST_ROWS = 10;
const DEBOUNCE_MS = 60;

export function SearchEverywhereOverlay() {
  const open = useSearchEverywhere((s) => s.open);
  return open ? <SearchEverywhereDialog /> : null;
}

type Selection = RowSelection & { key: string | null; anchorKey: string | null; moved: boolean };
const INITIAL_SELECTION: Selection = { key: null, anchorKey: null, lead: -1, anchor: -1, keys: null, moved: false };

type Tx = ReturnType<typeof useTx>;
const historyTitles = new WeakMap<Tx, string>();

/** The history button's title, with its shortcut labels formatted once per locale. */
function historyTitleOf(tx: Tx): string {
  let title = historyTitles.get(tx);
  if (title === undefined) {
    title = tx`Search history (${formatBinding("Alt+Up")} / ${formatBinding("Alt+Down")})`;
    historyTitles.set(tx, title);
  }
  return title;
}

const assignShortcuts = new WeakMap<Tx, string>();

/** The action footer's "assign a shortcut" hint, formatted once per locale. */
function assignShortcutOf(tx: Tx): string {
  let hint = assignShortcuts.get(tx);
  if (hint === undefined) {
    hint = tx`${formatBinding("Alt+Enter")} to assign a shortcut`;
    assignShortcuts.set(tx, hint);
  }
  return hint;
}

function SearchEverywhereDialog() {
  const tx = useTx();
  const historyTitle = historyTitleOf(tx);
  const rowHeight = useRowHeight(ROW);
  const [initialSize] = useState(loadSearchEverywhereSize);
  const tab = useSearchEverywhere((s) => s.tab);
  const hint = hintFor(tab, tx);
  const [tabs, setTabs] = useState(searchTabs);
  const custom = isCustomTab(tab);
  const query = useSearchEverywhere((s) => s.query);
  const includeNonProject = useSearchEverywhere((s) => s.includeNonProject);
  const fileSet = useSearchEverywhere((s) => s.fileSet);
  const session = useSearchEverywhere((s) => s.session);
  const ctx = useSearchEverywhere((s) => s.ctx);
  // A phone has no room for the preview, the scope options or the footer: just the query and its results.
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const preview = useSearchEverywhere((s) => s.preview) && !phone;
  const filters = useSearchEverywhere((s) => s.filters);
  const caseSensitive = useFindPopup((s) => s.caseSensitive);
  const wholeWord = useFindPopup((s) => s.wholeWord);
  const isRegex = useFindPopup((s) => s.isRegex);
  const { plugins, ready: pluginsReady, toggle: togglePlugin } = useSearchPlugins();

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const strip = tabsRef.current;
    const selected = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!strip || !selected) return;
    const reveal = () => {
      const left = selected.offsetLeft;
      const right = left + selected.offsetWidth;
      if (left < strip.scrollLeft) strip.scrollLeft = left;
      else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    for (const child of strip.children) observer.observe(child);
    return () => observer.disconnect();
  }, [tab, tabs]);
  const [debounced, setDebounced] = useState(query);
  const [debouncedTab, setDebouncedTab] = useState(tab);
  const immediate = tab === "actions";
  if (debouncedTab !== tab) {
    setDebouncedTab(tab);
    if (!immediate && debounced !== query) setDebounced(query);
  }
  // The Actions tab matches local data synchronously; debouncing it only delays the result.
  const searchedQuery = immediate ? query : debounced;
  const [extra, setExtra] = useState<Partial<Record<SectionId, number>>>({});
  const [snap, setSnap] = useState<SeSnapshot | null>(null);
  const [controller] = useState(() => new SeController(ipcDeps(ctx), setSnap));
  const [sel, setSel] = useState<Selection>(INITIAL_SELECTION);
  const [menu, setMenu] = useState<{
    anchor: Element;
    items: MenuItem[];
    placement: "right-start" | "bottom-start";
  } | null>(null);
  /** Position in the tab's history while ⌥↑/⌥↓ browse it (-1 = the typed draft). */
  const history = useRef({ pos: -1, draft: "" });
  const [filterAnchor, setFilterAnchor] = useState<HTMLElement | null>(null);
  const [languages, setLanguages] = useState<LanguageInfo[] | null>(null);
  const fileSettings = useProject((s) => s.settings?.files);
  const needsLanguages = (tab === "files" || tab === "classes" || tab === "symbols") && filterActive(filters, tab);
  useEffect(() => {
    if (!needsLanguages || languages) return;
    let alive = true;
    void loadLanguages().then((l) => alive && setLanguages(l));
    return () => {
      alive = false;
    };
  }, [needsLanguages, languages]);
  const languageOf = useMemo(
    () => (languages ? fileTypeDetector(languages, fileSettings, projectRoot()) : undefined),
    [languages, fileSettings],
  );
  // Declared before the search effect: that one skips a section whose request looks the same.
  useEffect(() => controller.invalidateFiles(), [controller, languageOf]);
  const filter = useMemo(
    () =>
      resolveFilter(filters, tab, languageOf, {
        caseSensitive,
        wholeWord,
        isRegex,
      }),
    [filters, tab, languageOf, caseSensitive, wholeWord, isRegex],
  );
  const [toggleTick, setToggleTick] = useState(0);
  const bumpToggles = () => setToggleTick((t) => t + 1);

  useEffect(() => () => controller.dispose(), [controller]);
  useEffect(
    () =>
      onSearchCategoriesChanged(() => {
        controller.invalidateCategories();
        setTabs(searchTabs());
      }),
    [controller],
  );
  useLayoutEffect(() => {
    if (custom && !tabs.some((t) => t.id === tab)) selectSearchEverywhereTab("all");
  }, [custom, tab, tabs]);
  const [endpointVersion, setEndpointVersion] = useState(0);
  const [filesVersion, setFilesVersion] = useState(0);
  useEffect(
    () =>
      onIdeEvent("indexState", (e) => {
        if (e.indexing) return;
        controller.invalidateFiles();
        setFilesVersion((v) => v + 1);
      }),
    [controller],
  );
  useEffect(
    () =>
      includeNonProject
        ? onLibraryRootsChanged(() => {
            controller.invalidateLibraryFiles();
            setFilesVersion((v) => v + 1);
          })
        : undefined,
    [controller, includeNonProject],
  );
  useEffect(
    () =>
      onEndpointsChanged(() => {
        controller.invalidateEndpoints();
        setEndpointVersion((v) => v + 1);
      }),
    [controller],
  );

  useEffect(() => {
    if (query === debounced || immediate) return;
    const t = setTimeout(() => setDebounced(query), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query, debounced, immediate]);

  // Reset selection immediately, including while the new query is debouncing.
  const [selectionInputs, setSelectionInputs] = useState({ query, tab });
  if (selectionInputs.query !== query || selectionInputs.tab !== tab) {
    setSelectionInputs({ query, tab });
    setSel(INITIAL_SELECTION);
  }

  // New query / scope: forget "Show more" and the user's selection.
  const [prevInputs, setPrevInputs] = useState({ query: searchedQuery, tab });
  if (prevInputs.query !== searchedQuery || prevInputs.tab !== tab) {
    setPrevInputs({ query: searchedQuery, tab });
    setExtra({});
    setSel(INITIAL_SELECTION);
  }

  // "/fi" lists scope commands and "/plugins ..." lists plugins instead of searching.
  const command = useMemo(() => (custom ? null : parseCommand(query)), [query, custom]);
  const listing = command?.kind === "list" ? command.rows : null;
  const pluginsMode = command?.kind === "plugins";
  const pluginsQuery = command?.kind === "plugins" ? command.rest : "";
  const searchedCommand = useMemo(() => (custom ? null : parseCommand(searchedQuery)), [searchedQuery, custom]);
  const searchQuery =
    !custom && (searchedCommand?.kind === "list" || searchedCommand?.kind === "plugins") ? "" : searchedQuery;

  useEffect(() => {
    if (pluginsMode) {
      controller.dispose();
      return;
    }
    if (custom && query !== searchedQuery) {
      controller.dispose();
      return;
    }
    // A language filter waits for the language list (nothing would be filtered yet).
    if (filter?.excludedLanguages?.length && !filter.languageOf) return;
    controller.run({
      query: searchQuery,
      tab,
      includeNonProject,
      fileSet: tab === "all" ? null : fileSet,
      filter,
      // IDEA: the Actions tab's "everywhere" checkbox is "Include disabled actions".
      includeDisabled: tab === "actions" ? includeNonProject : undefined,
      extra,
    });
  }, [
    controller,
    query,
    searchedQuery,
    custom,
    searchQuery,
    tab,
    includeNonProject,
    fileSet,
    filter,
    extra,
    endpointVersion,
    filesVersion,
    tabs,
    pluginsMode,
  ]);

  useEffect(() => {
    inputRef.current?.select();
  }, [session]);

  useEffect(() => onSearchEverywhereQuery(query), [query]);

  const parsed = useMemo(
    () => (custom ? { text: searchQuery, line: null, col: null } : parseLocationQuery(searchQuery)),
    [searchQuery, custom],
  );
  // The All tab interleaves its sources by relevance once there is a query.
  const mix = tab === "all" ? parsed.text : undefined;
  const rows = useMemo<SeRow[]>(
    () =>
      pluginsMode
        ? pluginsReady
          ? pluginRows(plugins, pluginsQuery)
          : []
        : (listing ??
          (snap && (!custom || (snap.tab === tab && snap.query === query))
            ? buildRows(snap.sections, { headers: !parsed.text.trim() && !custom, mix })
            : [])),
    [pluginsMode, pluginsReady, plugins, pluginsQuery, listing, snap, parsed.text, mix, custom, tab, query],
  );
  const active = stableIndex(rows, sel.key, sel.lead, sel.moved);
  const activeRow = active >= 0 ? rows[active] : undefined;
  const current = snap && query === searchedQuery && snap.query === searchedQuery && snap.tab === tab;
  // Enter on a visible match needn't wait for slower providers. A section can
  // still be showing the previous query until its first batch arrives.
  const fresh = current && activeRow && "section" in activeRow && !snap.sections.get(activeRow.section)?.stale;
  const settled = pluginsMode || (snap !== null && !!current && topResultSettled(snap.sections, mix));
  const pendingEnter = useRef<{ side: boolean } | null>(null);
  const opening = useRef(false);

  const chosen = selectedRows(rows, { ...sel, lead: active });
  const select = (index: number, e?: KeyboardEvent | MouseEvent) => {
    const anchor = rows.findIndex((r) => r.key === sel.anchorKey);
    const next = selectRow(
      rows,
      { ...sel, lead: active, anchor: anchor < 0 ? active : anchor },
      index,
      rowSelectionMode(e),
      isSectionRow,
    );
    setSel({ ...next, key: rows[next.lead]?.key ?? null, anchorKey: rows[next.anchor]?.key ?? null, moved: true });
  };
  /** Typed or picked query; "/files foo" switches to Files with "foo". */
  const setQuery = (value: string) => {
    history.current.pos = -1;
    const c = custom ? null : parseCommand(value);
    if (c?.kind === "run") selectSearchEverywhereTab(c.tab, { query: c.rest });
    else useSearchEverywhere.setState({ query: value });
  };
  const browseHistory = (dir: 1 | -1) => {
    const h = searchHistory(tab);
    const cur = history.current;
    const pos = Math.max(-1, Math.min(h.length - 1, cur.pos + dir));
    if (pos === cur.pos) return;
    if (cur.pos < 0) cur.draft = query;
    cur.pos = pos;
    useSearchEverywhere.setState({ query: pos < 0 ? cur.draft : h[pos]! });
  };
  const openHistory = (anchor: Element) => {
    const h = searchHistory(tab).slice(0, 15);
    const items: MenuItem[] = h.length
      ? [
          { kind: "header", label: "Recent Searches" },
          ...h.map((q) => ({ label: q, verbatim: true, run: () => setQuery(q) })),
        ]
      : [{ label: "No recent searches", disabled: true, run: () => {} }];
    setMenu({ anchor, items, placement: "bottom-start" });
  };
  const setTab = (t: SeTab) => {
    history.current.pos = -1;
    selectSearchEverywhereTab(t);
    inputRef.current?.focus();
  };
  const cycleTab = (dir: 1 | -1) => {
    const i = tabs.findIndex((t) => t.id === tab);
    setTab(tabs[(i + dir + tabs.length) % tabs.length]!.id);
  };

  const close = () => hideSearchEverywhere();
  /** Close first so the dialog's focus restore doesn't fight the editor opening. */
  const closeThen = (fn: () => void) => {
    close();
    setTimeout(fn, 0);
  };
  const togglePluginRow = (id: string, enabled: boolean) => {
    void togglePlugin(id, enabled).catch(() => {});
  };

  const activate = (row: SeRow | undefined, side = false) => {
    if (!row) return;
    const isResult = row.kind !== "section" && row.kind !== "more" && row.kind !== "command";
    if (isResult && !(row.kind === "action" && !row.enabled) && !(row.kind === "plugin" && row.busy))
      pushSearchHistory(tab, query);
    switch (row.kind) {
      case "section":
        return;
      case "command":
        if (row.tab) {
          selectSearchEverywhereTab(row.tab, { query: "" });
          inputRef.current?.focus();
        } else {
          setQuery(row.name);
          inputRef.current?.focus();
        }
        return;
      case "plugin":
        if (row.busy) return;
        togglePluginRow(row.id, !row.enabled);
        return;
      case "more": {
        const step = tab === "all" ? MORE_STEP_ALL : MORE_STEP_TAB;
        setExtra((e) => ({ ...e, [row.section]: (e[row.section] ?? 0) + step }));
        setSel({ ...INITIAL_SELECTION, lead: rows.indexOf(row), moved: true });
        return;
      }
      case "file":
        if (row.folder) return closeThen(() => void executeAction("navigate.selectInProjectView", row.path));
        return closeThen(() => void openResult(row, { side }));
      case "symbol":
      case "text":
        return closeThen(() => void openResult(row, { side }));
      case "action":
        if (!row.enabled) return;
        if (row.run) return closeThen(() => void row.run!(ctx));
        pushRecentAction(row.id);
        if (getAction(row.id)?.toggled) {
          void executeActionFrom("search", row.id).then(() => bumpToggles());
          return;
        }
        return closeThen(() => void executeActionFrom("search", row.id));
      case "setting":
        return closeThen(() => void executeAction("file.settings", row.pageId));
    }
  };

  const activateSelection = (side = false) => {
    if (opening.current) return;
    if (chosen.length <= 1) return activate(chosen[0], side);
    const navigable = chosen.filter(isNavigationRow);
    if (!navigable.length) return close();
    opening.current = true;
    pushSearchHistory(tab, query);
    void openInListOrder(
      navigable,
      activeRow && isNavigationRow(activeRow) ? activeRow : undefined,
      openResult,
      side,
      () => new Promise((resolve) => closeThen(resolve)),
    );
  };

  useEffect(() => {
    if (pluginsMode) {
      pendingEnter.current = null;
      return;
    }
    const pending = pendingEnter.current;
    if (!pending || !settled) return;
    pendingEnter.current = null;
    activateSelection(pending.side);
  });

  // The keys the input handles below are its own: with an editor open, the global keymap would
  // otherwise run editor actions on them (⌥↵ Show Context Actions, ⌥↑ Extend Selection…).
  useEffect(() => claimSearchKeys(() => inputRef.current), []);

  /** IDEA's ⌥↵ on an action: record a shortcut for it (written to the active keymap). */
  const assignShortcut = (id: string) => closeThen(() => void executeAction("settings.assignShortcut", id));

  /** Actions of a file, symbol or text result: IDEA's ⌥↵ menu and the row's context menu. */
  const resultMenu = (row: NavigationRow): MenuItem[] => {
    const copy = (text: string) => void writeClipboardText(text).catch(() => {});
    const folder = row.kind === "file" && row.folder;
    const root = projectRoot();
    const inProject = !!root && (row.path === root || row.path.startsWith(root.endsWith("/") ? root : `${root}/`));
    const items: MenuItem[] = [
      { label: "Open", run: () => activate(row) },
      {
        label: "Open to the Side",
        shortcut: formatBinding("Shift+Enter"),
        disabled: !!folder,
        run: () => activate(row, true),
      },
      // IDEA's Select in Project View (Select Opened File): shows a result opened in another
      // application (.doc in WPS) in the Project view, where its place in the project is visible.
      ...(inProject
        ? [
            {
              label: "Select in Project View",
              shortcut: shortcutLabel("navigate.selectInProjectView") ?? undefined,
              run: () => closeThen(() => void executeActionFrom("search", "navigate.selectInProjectView", row.path)),
            },
          ]
        : []),
      { kind: "separator" },
    ];
    items.push(
      { label: "Copy Path", run: () => copy(nativePath(row.path)) },
      // An archive entry's `rel` is its path inside the archive.
      {
        label: "Copy Path from Project Root",
        run: () => copy(row.kind === "file" && row.archive ? relPath(row.path) : row.rel),
      },
      ...(row.kind === "symbol" ? [{ label: "Copy Name", run: () => copy(row.name) }] : []),
      ...((row.kind === "file" && !row.archive) || row.kind === "text"
        ? [
            {
              label: "Find in Directory…",
              run: () => closeThen(() => void executeAction("find.inPath", { directory: dirOf(row.path) })),
            },
          ]
        : []),
    );
    return items;
  };

  const openIntentions = () => {
    const row = activeRow;
    if (!row || row.kind === "section" || row.kind === "more" || row.kind === "command" || row.kind === "plugin") {
      return;
    }
    if (row.kind === "action") return row.run ? undefined : assignShortcut(row.id);
    const anchor = listRef.current?.querySelector('[data-lead="true"]') ?? inputRef.current;
    if (!anchor) return;
    const items: MenuItem[] =
      row.kind === "setting" ? [{ label: "Open Settings Page", run: () => activate(row) }] : resultMenu(row);
    setMenu({ anchor, items, placement: "right-start" });
  };

  const onRowContextMenu = (row: SeRow, index: number, e: MouseEvent) => {
    if (row.kind !== "file" && row.kind !== "symbol" && row.kind !== "text") return;
    e.preventDefault();
    select(index, e);
    showContextMenu(e, resultMenu(row));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isImeKey(e.nativeEvent)) return;
    if (tab === "text" && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      const option = TEXT_OPTION_MNEMONICS[e.code] ?? TEXT_OPTION_MNEMONICS[`Key${e.key.toUpperCase()}`];
      if (option) {
        e.preventDefault();
        setTextSearchOption(option, !useFindPopup.getState()[option]);
        return;
      }
    }
    if (e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      cycleTab(e.shiftKey ? -1 : 1);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (pluginsMode) {
        if (!e.altKey && !e.shiftKey && !hasPrimaryModifier(e)) {
          pendingEnter.current = null;
          activate(activeRow);
        }
        return;
      }
      if (e.altKey) openIntentions();
      else if (hasPrimaryModifier(e) && tab === "text")
        closeThen(
          () =>
            void executeAction("find.inPath", {
              query: searchQuery.trim(),
              projectAndLibraries: tab === "text" && includeNonProject,
            }),
        );
      else if (listing) activate(activeRow);
      else if (!fresh && !settled && !sel.moved) pendingEnter.current = { side: e.shiftKey };
      else activateSelection(e.shiftKey);
      return;
    }
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      browseHistory(e.key === "ArrowUp" ? 1 : -1);
      return;
    }
    const groupKey =
      e.key === "PageDown" ||
      e.key === "PageUp" ||
      (hasPrimaryModifier(e) && (e.key === "ArrowDown" || e.key === "ArrowUp"));
    if (groupKey) {
      const jump = groupJump(rows, active, e.key === "PageDown" || e.key === "ArrowDown" ? 1 : -1);
      if (jump !== null) {
        e.preventDefault();
        select(jump, e);
        return;
      }
    }
    const key = emacsArrow(e) ?? e.key;
    if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(key)) return;
    const next = listNavigate(key, { items: rows, active, isSection: isSectionRow, wrap: !e.shiftKey, pageSize: 10 });
    if (next === null) return;
    e.preventDefault();
    select(next, e);
  };

  // While a query is typed the list keeps a minimum height so the popup doesn't jump with every keystroke.
  const minList = parsed.text.trim() && !listing && !pluginsMode ? MIN_LIST_ROWS * rowHeight : 0;
  const listHeight = Math.max(minList, rows.length * rowHeight);
  const previewTarget = previewOf(activeRow);
  const previewShown = preview && rows.length > 0 && !pluginsMode;
  const emptyQuery = !parsed.text.trim();
  const showEmpty = !pluginsMode && !rows.length && snap !== null && !snap.loading && (!emptyQuery || tab !== "all");
  const pluginEmpty = pluginsMode && !rows.length;
  const emptyShown = showEmpty || pluginEmpty;
  // Nothing in the project: retry everywhere (IDEA), unless the user picked the scope.
  const nothingInProject =
    !custom &&
    !pluginsMode &&
    showEmpty &&
    tab !== "actions" &&
    tab !== "text" &&
    !emptyQuery &&
    !listing &&
    !includeNonProject &&
    query === searchedQuery &&
    snap?.query === searchQuery &&
    snap?.tab === tab;
  useEffect(() => {
    if (nothingInProject) widenSearchEverywhere(searchQuery);
  }, [nothingInProject, searchQuery]);
  const canSplit =
    (activeRow?.kind === "file" && !activeRow.folder) || activeRow?.kind === "symbol" || activeRow?.kind === "text";
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    cycleTab(e.key === "ArrowRight" ? 1 : -1);
  };

  const results = (
    <div
      ref={listRef}
      className={styles.results}
      style={
        rows.length && !previewShown && !phone
          ? ({ "--se-list-height": `${listHeight + 8}px` } as CSSProperties)
          : undefined
      }
    >
      {rows.length > 0 && (
        <List<SeRow>
          id="se-results"
          items={rows}
          getKey={(r) => r.key}
          isSection={isSectionRow}
          renderSection={(r) => (
            <span className={styles.section}>
              {r.kind === "section" ? isCustomTab(r.section) ? r.title : <T>{r.title}</T> : ""}
            </span>
          )}
          activeIndex={active}
          onSelect={select}
          isSelected={(r) => !!sel.keys?.has(r.key)}
          onActivate={(r, _i, e) => {
            // IDEA inspects previewable results on the first click; only a double-click opens them.
            if (preview && previewOf(r) && e.type === "click" && e.detail !== 2) return;
            activate(r, e.shiftKey);
          }}
          onContextMenu={onRowContextMenu}
          focusable={false}
          rowHeight={rowHeight}
          sectionHeight={rowHeight}
          className={styles.list}
          aria-label={tx("Results")}
          renderItem={(r, state) => (
            <ResultRow
              row={r}
              active={state.active}
              repeat={sameFile(rows[state.index - 1], r)}
              toggleTick={toggleTick}
              onToggled={bumpToggles}
              onTogglePlugin={togglePluginRow}
            />
          )}
        />
      )}
      {snap?.sections.get("text")?.libraryLimitHit && (
        <div className={styles.empty} role="status">
          {tx("Library search incomplete. Narrow the file mask or try again.")}
        </div>
      )}
      {emptyShown && !snap?.sections.get("text")?.libraryLimitHit && (
        <div className={styles.empty}>
          {pluginsMode
            ? !pluginsReady
              ? tx("Loading plugins")
              : plugins.length === 0
                ? tx("No plugins installed.")
                : tx("Nothing found")
            : tx(
                emptyQuery
                  ? "Type to search"
                  : custom || includeNonProject || tab === "actions"
                    ? "Nothing found"
                    : "Nothing found in project files",
              )}
        </div>
      )}
    </div>
  );

  return (
    <Dialog
      open
      onClose={close}
      width={700}
      resizable="both"
      minWidth={SE_MIN_WIDTH}
      minHeight={SE_MIN_HEIGHT}
      initialSize={initialSize}
      onResized={saveSearchEverywhereSize}
      position="top"
      transparentBackdrop
      aria-label={tx("Search Everywhere")}
      className={styles.dialog}
    >
      <div className={styles.header} data-dialog-drag="">
        <div ref={tabsRef} role="tablist" aria-label={tx("Search scope")} className={styles.tabs} onKeyDown={onTabKey}>
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={t.id === tab}
              tabIndex={t.id === tab ? 0 : -1}
              className={clsx(styles.tab, t.id === tab && styles.tabActive)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setTab(t.id)}
            >
              {isCustomTab(t.id) ? t.label : <T>{t.label}</T>}
            </button>
          ))}
        </div>
        <div className={styles.tools}>
          {phone ? null : tab === "all" || tab === "actions" ? (
            <Checkbox
              className={styles.include}
              checked={includeNonProject}
              onChange={(v) => {
                setIncludeNonProject(v);
                inputRef.current?.focus();
              }}
              label={tab === "actions" ? "Include disabled actions" : "Include non-project items"}
            />
          ) : (
            !custom && (
              // IDEA's scope chooser of the Classes / Files / Symbols / Text tabs.
              <Select<SeScope>
                variant="ghost"
                className={clsx(styles.include, styles.scope)}
                value={includeNonProject ? "allPlaces" : fileSet}
                options={
                  tab === "text"
                    ? SE_SCOPES.map((scope) =>
                        scope.value === "allPlaces" ? { ...scope, label: "Project and Libraries" } : scope,
                      )
                    : SE_SCOPES
                }
                onChange={(v) => {
                  if (v === "allPlaces") setIncludeNonProject(true);
                  else setIncludeNonProject(false, { fileSet: v });
                  inputRef.current?.focus();
                }}
                aria-label="Search scope"
              />
            )
          )}
          {!phone && (
            <IconButton
              icon="list"
              size="small"
              className={styles.headerButton}
              title={tx("Preview")}
              pressed={preview}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setSearchEverywherePreview(!preview)}
            />
          )}
          {isFilterTab(tab) && (
            <IconButton
              icon="filter"
              size="small"
              className={styles.headerButton}
              title={tx("Filter")}
              pressed={filterActive(filters, tab)}
              aria-haspopup="dialog"
              aria-expanded={!!filterAnchor}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => setFilterAnchor(filterAnchor ? null : e.currentTarget)}
            />
          )}
          {!phone && (
            <IconButton
              icon="open-in-tool-window"
              size="small"
              className={styles.headerButton}
              title={tx("Open in Find Tool Window")}
              shortcut={tab === "text" ? formatBinding(hostBinding("Meta+Enter")) : undefined}
              onClick={() =>
                closeThen(
                  () =>
                    void executeAction("find.inPath", {
                      query: searchQuery.trim(),
                      projectAndLibraries: tab === "text" && includeNonProject,
                    }),
                )
              }
            />
          )}
        </div>
      </div>
      <div className={styles.queryRow}>
        <div className={styles.field}>
          <button
            type="button"
            className={styles.magnifier}
            aria-label={tx("Search history")}
            title={historyTitle}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => openHistory(e.currentTarget)}
          >
            <Icon name="search" size={16} />
            <Icon name="chevron-down" size={10} />
          </button>
          <input
            id="se-query"
            ref={inputRef}
            data-autofocus
            className={styles.query}
            value={query}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            role="combobox"
            aria-expanded
            aria-controls="se-results"
            aria-autocomplete="list"
            aria-activedescendant={active >= 0 ? `se-results-${active}` : undefined}
            aria-label={tx("Search query")}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
          />
          {tab === "text" && (
            <div className={styles.textOptions}>
              <IconButton
                icon="case"
                size="small"
                iconSize={14}
                title={tx("Match Case")}
                shortcut={formatBinding("Alt+C")}
                pressed={caseSensitive}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setTextSearchOption("caseSensitive", !caseSensitive)}
              />
              <IconButton
                icon="word"
                size="small"
                iconSize={14}
                title={tx("Words")}
                shortcut={formatBinding("Alt+W")}
                pressed={wholeWord}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setTextSearchOption("wholeWord", !wholeWord)}
              />
              <IconButton
                icon="regex"
                size="small"
                iconSize={14}
                title={tx("Regex")}
                shortcut={formatBinding("Alt+X")}
                pressed={isRegex}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setTextSearchOption("isRegex", !isRegex)}
              />
            </div>
          )}
          {snap?.loading && !emptyQuery && !pluginsMode && <Spinner size={14} className={styles.spinner} />}
          {hint && !pluginsMode && (
            <span className={styles.hint} aria-hidden>
              {hint}
            </span>
          )}
        </div>
      </div>
      <div className={clsx(styles.content, previewShown && styles.withPreview)}>
        {previewShown ? (
          <SplitGroup
            orientation="vertical"
            storageKey="openidea.search.everywhere.layout"
            defaultLayout={{ results: 33, preview: 67 }}
          >
            <SplitPanel id="results" minSize="20%">
              {results}
            </SplitPanel>
            <SplitHandle
              aria-label={tx("Preview")}
              onPointerDown={() => inputRef.current?.focus({ preventScroll: true })}
            />
            <SplitPanel id="preview" minSize="20%" className={styles.preview}>
              <CodePreview
                path={previewTarget?.path ?? null}
                line={previewTarget?.line ?? 0}
                highlights={previewTarget?.highlights ?? []}
              />
            </SplitPanel>
          </SplitGroup>
        ) : rows.length > 0 || emptyShown ? (
          results
        ) : null}
        {!rows.length && <div id="se-results" hidden />}
      </div>
      {rows.length > 0 && !phone && (
        <footer className={styles.footer}>
          <FooterDescription row={activeRow} />
          {canSplit && (
            <button type="button" className={styles.footerLink} onClick={() => activate(activeRow, true)}>
              <T>Open In Right Split</T>
            </button>
          )}
        </footer>
      )}
      {filterAnchor && isFilterTab(tab) && (
        <FilterPopup
          tab={tab}
          filters={filters}
          anchor={filterAnchor}
          onClose={() => {
            setFilterAnchor(null);
            inputRef.current?.focus();
          }}
        />
      )}
      <Menu
        open={!!menu}
        anchor={menu?.anchor ?? null}
        items={menu?.items ?? []}
        placement={menu?.placement ?? "right-start"}
        onClose={() => {
          setMenu(null);
          inputRef.current?.focus();
        }}
      />
    </Dialog>
  );
}

function FooterDescription({ row }: { row: SeRow | undefined }) {
  useLibrarySourceOrigins((s) => s.version);
  const tx = useTx();
  const assignShortcut = assignShortcutOf(tx);
  return <span className={styles.footerInfo}>{describe(row, assignShortcut)}</span>;
}

function describe(row: SeRow | undefined, assignShortcut: string): string {
  if (!row) return "";
  switch (row.kind) {
    case "section":
    case "more":
    case "command":
      return "";
    case "plugin":
      return row.description;
    case "action": {
      if (row.run || isCustomTab(row.section)) return row.description ?? row.title;
      const a = getAction(row.id);
      const text = a?.description ?? (row.category ? `${row.category} | ${row.title}` : row.title);
      return `${text}  ·  ${assignShortcut}`;
    }
    case "setting":
      return [...row.path, row.title].map((p) => translate(p)).join(" | ");
    case "file":
      return materializedLibraryContainer(row.path) ?? row.rel;
    case "symbol": {
      // A library class: its archive and package, not the server's document URI or cache path.
      const container = isVirtualUri(row.path) ? virtualContainer(row.path) : materializedLibraryContainer(row.path);
      return container ?? `${row.rel}:${row.line + 1}`;
    }
    case "text":
      return `${row.rel}:${row.line + 1}`;
  }
}

function previewOf(row: SeRow | undefined): { path: string; line: number; highlights: PreviewHighlight[] } | null {
  switch (row?.kind) {
    case "file":
      // A library `.class` is binary until its source is resolved, which opening it does.
      return row.folder || (row.archive && isClassFile(row.path))
        ? null
        : { path: row.path, line: row.line ?? 0, highlights: [] };
    case "symbol":
      return {
        path: row.path,
        line: row.line,
        highlights: [{ line: row.line, ranges: [[row.col, row.col + row.name.length]] }],
      };
    case "text":
      return { path: row.path, line: row.line, highlights: [{ line: row.line, ranges: [[row.col, row.endCol]] }] };
    default:
      return null;
  }
}

function hintFor(tab: SeTab, tx: ReturnType<typeof useTx>): string {
  switch (tab) {
    case "all":
      return tx("Type / to see commands");
    case "text":
      return tx`${formatBinding(hostBinding("Meta+Enter"))} to open in Find tool window`;
    default:
      return "";
  }
}

function dirOf(path: string) {
  const i = path.lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : path;
}

/** A text hit in the same file as the row above (its file name is dimmed, like IDEA). */
function sameFile(prev: SeRow | undefined, row: SeRow): boolean {
  return row.kind === "text" && prev?.kind === "text" && prev.path === row.path;
}

function ResultRow({
  row,
  active,
  repeat,
  toggleTick,
  onToggled,
  onTogglePlugin,
}: {
  row: SeRow;
  active: boolean;
  repeat: boolean;
  toggleTick: number;
  onToggled: () => void;
  onTogglePlugin: (id: string, enabled: boolean) => void;
}) {
  const tx = useTx();
  const tone = "strong";
  switch (row.kind) {
    case "section":
      return null;
    case "command":
      return (
        <>
          <Icon name="search" size={16} className={styles.icon} />
          <span className={styles.main}>
            <span className={styles.name}>{row.name}</span>
          </span>
          <span className={styles.right}>
            <T>{row.label}</T>
          </span>
        </>
      );
    case "more":
      return (
        <span className={clsx(styles.name, styles.more)}>
          … {tx("more")}{" "}
          {isCustomTab(row.section) ? sectionTitle(row.section) : tx(sectionTitle(row.section)).toLowerCase()}
        </span>
      );
    case "file":
      return (
        <FileRow
          path={row.path}
          name={row.name}
          dir={row.dir}
          indices={row.nameIndices}
          line={row.line}
          folder={row.folder}
          archive={row.archive}
        />
      );
    case "symbol":
      return <SymbolRow row={row} tone={tone} />;
    case "action": {
      const shortcut = row.run ? "" : shortcutLabel(row.id);
      const toggled = row.run ? undefined : actionToggled(getAction(row.id));
      return (
        <span
          className={clsx(styles.actionRow, !row.enabled && styles.disabled)}
          aria-disabled={!row.enabled || undefined}
          title={row.title}
        >
          <span className={styles.icon}>{row.icon ? <Icon name={row.icon} size={16} /> : null}</span>
          <span className={styles.main}>
            <HighlightedText className={styles.name} text={row.title} indices={row.indices} tone={tone} />
            {shortcut && (
              <kbd className={styles.shortcut} title={shortcut}>
                {shortcut}
              </kbd>
            )}
            {row.abbreviation && (
              <kbd className={styles.shortcut} title={tx("Abbreviation")}>
                {row.abbreviation}
              </kbd>
            )}
          </span>
          {toggled !== undefined ? (
            <span
              className={styles.toggle}
              data-tick={toggleTick}
              onClick={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.preventDefault()}
            >
              <Toggle
                checked={toggled}
                disabled={!row.enabled}
                aria-label={row.title}
                onChange={() => {
                  pushRecentAction(row.id);
                  void executeActionFrom("search", row.id).then(onToggled);
                }}
              />
            </span>
          ) : (
            row.category && (
              <span className={styles.right} title={row.category}>
                {row.category}
              </span>
            )
          )}
        </span>
      );
    }
    case "plugin": {
      const label = row.enabled ? tx`Disable ${row.name}` : tx`Enable ${row.name}`;
      return (
        <span
          className={clsx(styles.actionRow, row.busy && styles.disabled)}
          aria-disabled={row.busy || undefined}
          title={row.description || row.name}
        >
          <span className={styles.icon}>
            <Icon name="plugin" size={16} />
          </span>
          <span className={styles.main}>
            <HighlightedText className={styles.name} text={row.name} indices={row.nameIndices} tone={tone} />
          </span>
          <span className={styles.right}>{row.version}</span>
          <span className={styles.toggle} onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.preventDefault()}>
            <Toggle
              checked={row.enabled}
              disabled={row.busy}
              aria-label={label}
              onChange={(next) => onTogglePlugin(row.id, next)}
            />
          </span>
        </span>
      );
    }
    case "setting":
      return (
        <>
          <span className={styles.icon}>
            <Icon name="settings" size={16} />
          </span>
          <span className={styles.main}>
            <HighlightedText className={styles.name} text={row.title} indices={row.indices} tone={tone} />
          </span>
          <span className={styles.right}>
            {tx("Settings")}
            {row.path.length ? `: ${row.path.map((p) => tx(p)).join(" | ")}` : ""}
          </span>
        </>
      );
    case "text":
      return (
        <>
          <span className={styles.icon}>
            <Icon name="text-match" size={16} />
          </span>
          <span className={styles.main}>
            <CodeText path={row.path} text={row.text} indices={row.indices} />
          </span>
          <span className={clsx(styles.right, styles.textLocation, active && styles.rightActive)}>
            <span className={clsx(styles.textFile, repeat && !active && styles.repeat)} title={row.rel}>
              {basename(row.rel)}
            </span>{" "}
            <span className={styles.textLine}>{row.line + 1}</span>
          </span>
        </>
      );
  }
}

const tokenCache = new Map<string, CodeToken[]>();

/** A text hit's line, syntax-coloured by the file's language (one line parsed on its own). */
function CodeText({ path, text, indices }: { path: string; text: string; indices: readonly number[] }) {
  const language = useMemo(() => languageForPath(path), [path]);
  const key = `${language}\u0000${text}`;
  const [loaded, setLoaded] = useState<{ key: string; tokens: CodeToken[] } | null>(null);
  const tokens = tokenCache.get(key) ?? (loaded?.key === key ? loaded.tokens : null);
  useEffect(() => {
    if (tokens || !language) return;
    let alive = true;
    void highlightTokens(text, language).then((t) => {
      tokenCache.set(key, t);
      if (tokenCache.size > 500) tokenCache.delete(tokenCache.keys().next().value!);
      if (alive) setLoaded({ key, tokens: t });
    });
    return () => {
      alive = false;
    };
  }, [key, language, text, tokens]);

  const parts: Array<[number, number, string]> = [];
  let pos = 0;
  for (const t of tokens ?? []) {
    if (t.from > pos) parts.push([pos, t.from, ""]);
    parts.push([t.from, t.to, t.cls]);
    pos = t.to;
  }
  if (pos < text.length) parts.push([pos, text.length, ""]);
  return (
    <span className={clsx(styles.name, styles.code)}>
      {parts.map(([s, e, cls]) => (
        <HighlightedText
          key={s}
          className={cls || undefined}
          text={text.slice(s, e)}
          indices={indices.filter((i) => i >= s && i < e).map((i) => i - s)}
        />
      ))}
    </span>
  );
}

function ResultPath({ path, className }: { path: string; className?: string }) {
  const separator = Math.max(0, path.lastIndexOf("/"));
  return (
    <span className={clsx(className, styles.path)} title={path}>
      {separator > 0 && <span className={clsx(styles.pathPart, styles.pathPrefix)}>{path.slice(0, separator)}</span>}
      <span className={styles.pathPart}>{path.slice(separator)}</span>
    </span>
  );
}

function SymbolRow({ row, tone }: { row: Extract<SeRow, { kind: "symbol" }>; tone: "strong" }) {
  const origin = useLibrarySourceOrigin(row.path, !!row.lsp);
  const rel = origin ? sourceOriginArchiveName(origin) : row.rel;
  return (
    <>
      <SymbolBadge kind={badgeKind(row.symbolKind, row.path, row.symbolFlavor)} className={styles.icon} />
      <span className={clsx(styles.main, row.section !== "classes" && styles.symbolMain)}>
        <HighlightedText className={styles.name} text={row.display} indices={row.indices} tone={tone} />
        {row.container && <span className={styles.location}>{row.container}</span>}
      </span>
      {row.section === "classes" ? (
        <ResultPath path={relDir(rel) || basename(rel)} className={styles.right} />
      ) : (
        <span className={clsx(styles.right, styles.symbolPath)} title={rel}>
          {relDir(rel) && <ResultPath path={relDir(rel)} className={styles.symbolDir} />}
          <span className={styles.pathPart}>{basename(rel)}</span>
        </span>
      )}
    </>
  );
}

function FileRow({
  path,
  name,
  dir,
  indices,
  line,
  folder,
  archive,
}: {
  path: string;
  name: string;
  dir: string;
  indices: number[];
  line: number | null;
  folder?: boolean;
  archive?: string;
}) {
  const deco = useFileDecoration(path);
  const { icon } = useFilePresentation(path);
  const origin = useLibrarySourceOrigin(path, !folder && !archive);
  const displayDir = origin ? sourceOriginContainer(origin) : dir;
  return (
    <>
      <Icon name={folder ? "folder" : icon} size={16} className={styles.icon} />
      <span className={styles.main}>
        <span className={clsx(styles.name, styles.fileName)} style={deco.color ? { color: deco.color } : undefined}>
          <HighlightedText text={name} indices={indices} tone="strong" />
          {line !== null && <span className={styles.lineSuffix}>:{line + 1}</span>}
        </span>
        {displayDir && <ResultPath path={displayDir} className={styles.location} />}
      </span>
      {archive && <span className={styles.right}>{archive}</span>}
    </>
  );
}

type NavigationRow = Extract<SeRow, { kind: "file" | "symbol" | "text" }>;
/** A row that opens in an editor (a directory selects in the Project view instead). */
function isNavigationRow(row: SeRow): row is NavigationRow {
  return (row.kind === "file" && !row.folder) || row.kind === "symbol" || row.kind === "text";
}
function openResult(row: NavigationRow, options: Parameters<typeof openLocation>[2]): Promise<void> {
  if (row.kind === "file")
    return openLocation(row.path, row.line !== null ? { line: row.line, col: row.col ?? 0 } : null, options);
  return openLocation(
    row.path,
    {
      line: row.line,
      col: row.col,
      ...(row.kind === "text" ? { endLine: row.line, endCol: row.endCol } : {}),
    },
    options,
  );
}
