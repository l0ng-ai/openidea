import { SearchHistoryMenu } from "@/ui/SearchHistoryMenu";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import clsx from "clsx";
import { openEditorPaths, useEditorRegistry } from "@/editor/api";
import { disambiguateTitles } from "@/editor/core/model/tabTitles";
import { ResultLine, currentRange, useResultEdits } from "@/editor/resultPositions";
import { useFormFactor } from "@/platform/formFactor";
import { executeAction } from "@/platform/actions";
import { choosePath } from "@/platform/choosePath";
import { setContext } from "@/platform/context";
import { t, useTxTemplate, tx, txPart } from "@/platform/i18n";
import { formatBinding, hostBinding, registerKeyClaim, shortcutLabel } from "@/platform/keymap";
import { call, commands, onIdeEvent, type FileMatches } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useProjectModules } from "@/platform/projectRoots";
import { EDIT_SCOPES_ACTION, useCustomScopeList } from "@/platform/search";
import {
  Button,
  Checkbox,
  Dialog,
  IconButton,
  List,
  Menu,
  Mnemonic,
  SearchField,
  Select,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  listNavigate,
  type MenuItem,
  T,
} from "@/ui";
import { useRowHeight } from "@/ui/density";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { basename, dirname, openLocation } from "../common/open";
import { CodePreview, MatchText, ReplaceDiffPreview } from "./parts";
import { useEnclosingFunction } from "./enclosing";
import { clearPreviewCache } from "./preview";
import { confirmReplacement } from "./ReplaceAllConfirmation";
import {
  NO_MARKS,
  SEARCH_AGAIN_NOTICE,
  countUsages,
  groupState,
  isOutdated,
  loadReplacePreview,
  markDone,
  markOutdated,
  mayMatchLineBreak,
  nextPending,
  pendingUsages,
  replacePreviewLines,
  replaceTargets,
  replacedText,
  skipTargets,
  startReplace,
  type PreviewLine,
  type ReplaceMarks,
  type ReplaceProgress,
  type ReplaceRun,
  type Usage,
} from "./replaceFlow";
import { SINGLE_FIRST, isRowSelected, selectRow, selectedRows, type RowSelection } from "./rowSelection";
import {
  FindSession,
  IDLE,
  MatchRowBuilder,
  highlightsOf,
  placeToOpen,
  type FindState,
  type MatchRow,
} from "./session";
import {
  FIND_POPUP_SPLIT_KEY,
  SEARCH_CONTEXTS,
  buildQuery,
  customScopeName,
  customScopeValue,
  describeQuery,
  hideFindPopup,
  recentMasks,
  rememberFindString,
  refreshProjectMasks,
  rememberMask,
  resolveDirectory,
  resolveFindScope,
  setFindPopupCommandHandler,
  loadFindPopupSize,
  saveFindPopupSize,
  setFindPopupNewTab,
  setFindPopupPinned,
  useFindPopup,
  useProjectMasks,
  type FindOptions,
  type BuiltinScope,
  type FindPopupCommand,
  type NamedScope,
  type ScopeTab,
} from "./store";
import { useReplacementError } from "./useReplacementError";
import { ipcFindDeps, openInFindWindow } from "./windowStore";
import styles from "./FindInFiles.module.css";

/** The Directory scope's browse button: a folder chooser opened at the current directory. */
async function chooseDirectory(current: string): Promise<string | null> {
  return choosePath({ directory: true, title: tx("Select Search Directory"), defaultPath: current });
}

const POPUP_MAX_MATCHES = 2000;
const SEARCH_DEBOUNCE_MS = 150;
const ROW = 24;

const FIND_FIELD_SELECTOR = "[data-find-field] :is(input, textarea)";

export function FindInFilesOverlay() {
  const open = useFindPopup((s) => s.open);
  return open ? <FindInFilesDialog /> : null;
}

/** IDEA's scope tabs and their Alt mnemonics. */
const SCOPE_TABS: Array<{ id: ScopeTab; label: string; mnemonic: string }> = [
  { id: "project", label: "In Project", mnemonic: "P" },
  { id: "module", label: "Module", mnemonic: "M" },
  { id: "directory", label: "Directory", mnemonic: "D" },
  { id: "scope", label: "Scope", mnemonic: "S" },
];

const NAMED_SCOPES: Array<{ value: BuiltinScope; label: string }> = [
  { value: "projectFiles", label: "Project Files" },
  { value: "projectAndLibraries", label: "Project and Libraries" },
  { value: "productionFiles", label: "Project Production Files" },
  { value: "testFiles", label: "Project Test Files" },
  { value: "openFiles", label: "Open Files" },
  { value: "recentFiles", label: "Recently Viewed Files" },
];

function FindInFilesDialog() {
  const s = useFindPopup();
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const [showOptions, setShowOptions] = useState(false);
  const pinned = s.pinned && !phone;
  const rowHeight = useRowHeight(phone ? 32 : ROW);
  const txt = useTxTemplate();
  const project = useProject((p) => p.project);
  const root = project?.workspace?.projects[0] ?? (project?.workspace ? null : (project?.root ?? null));
  const workspace = useProject((p) => !!p.project?.workspace);
  const editors = useEditorRegistry((r) => r.editors);
  const modules = useProjectModules();
  const customScopes = useCustomScopeList();
  const [state, setState] = useState<FindState>(IDLE);
  const [session] = useState(() => new FindSession(ipcFindDeps(), setState));
  const [sel, setSel] = useState<RowSelection>(SINGLE_FIRST);
  const setIndex = (i: number) => setSel({ lead: i, anchor: i, keys: null });
  const [recentPaths, setRecentPaths] = useState<string[] | null>(null);
  const [maskMenu, setMaskMenu] = useState(false);
  const [historyMenu, setHistoryMenu] = useState<"find" | "replace" | null>(null);
  const [contextMenu, setContextMenu] = useState(false);
  const [previewVersion, setPreviewVersion] = useState(0);
  // OpenIDEA's Replace › Preview: the preview shows the replacement as a diff.
  const [previewMode, setPreviewMode] = useState(false);
  const [diffPreview, setDiffPreview] = useState<{ key: string; lines: PreviewLine[]; line: number } | null>(null);
  const [initialSize] = useState(loadFindPopupSize);
  const [marks, setMarks] = useState<ReplaceMarks>(NO_MARKS);
  const [running, setRunning] = useState<ReplaceRun | null>(null);
  const [progress, setProgress] = useState<ReplaceProgress | null>(null);
  const busy = !!running;
  const patternRef = useRef<HTMLInputElement>(null);
  const lastFieldRef = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const patternBoxRef = useRef<HTMLDivElement>(null);
  const replaceBoxRef = useRef<HTMLDivElement>(null);
  const maskRef = useRef<HTMLDivElement>(null);
  const maskInputRef = useRef<HTMLInputElement>(null);
  const contextRef = useRef<HTMLButtonElement>(null);
  const directoryPromptId = useId();
  const set = (patch: Partial<FindOptions>) => useFindPopup.setState(patch);

  useEffect(() => () => session.dispose(), [session]);
  const projectMasks = useProjectMasks((p) => p.masks);
  useEffect(() => void refreshProjectMasks(), []);
  /** Turning the mask on with nothing typed takes the first suggestion, as IDEA's combo box shows one. */
  const enableMask = (on: boolean) =>
    set(on && !s.mask.trim() ? { maskEnabled: true, mask: recentMasks()[0] ?? "" } : { maskEnabled: on });
  useEffect(() => {
    if (modules.length && !modules.some((m) => m.path === s.module))
      useFindPopup.setState({ module: modules[0]!.path });
  }, [modules, s.module]);

  // Hidden popup actions (⌘G, F4, ⌥↓ …) win over the editor's bindings while this is set.
  useEffect(() => {
    setContext("findPopupOpen", true);
    const release = registerKeyClaim(
      (e) =>
        e.key === "Enter" &&
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.target instanceof HTMLElement &&
        e.target.matches(FIND_FIELD_SELECTOR),
    );
    return () => {
      release();
      setContext("findPopupOpen", false);
    };
  }, []);

  useEffect(() => {
    patternRef.current?.select();
  }, [s.session]);

  useEffect(() => {
    if (s.scopeTab !== "scope" || s.namedScope !== "recentFiles" || recentPaths) return;
    call(commands.recentFiles()).then(
      (p) => setRecentPaths(p.map(String)),
      () => setRecentPaths([]),
    );
  }, [s.scopeTab, s.namedScope, recentPaths]);

  const scope = useMemo(
    () =>
      resolveFindScope(s, {
        root,
        // Every open tab, not just the visible editors; `editors` only re-triggers this memo.
        openPaths: () => [...new Set([...openEditorPaths(), ...[...editors].map((e) => e.ctx.path)])],
        recentPaths,
      }),
    // `customScopes`: an edited scope pattern re-runs the search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [s.scopeTab, s.module, s.directory, s.namedScope, root, editors, recentPaths, customScopes],
  );

  const options: FindOptions = {
    pattern: s.pattern,
    replacement: s.replacement,
    caseSensitive: s.caseSensitive,
    wholeWord: s.wholeWord,
    isRegex: s.isRegex,
    preserveCase: s.preserveCase,
    maskEnabled: s.maskEnabled,
    mask: s.mask,
    includeExcluded: s.includeExcluded,
    scopeTab: s.scopeTab,
    module: s.module,
    directory: s.directory,
    namedScope: s.namedScope,
    context: s.context,
  };
  const query = useMemo(
    () => (scope ? buildQuery(options, scope, POPUP_MAX_MATCHES) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [s.pattern, s.caseSensitive, s.wholeWord, s.isRegex, s.maskEnabled, s.mask, s.includeExcluded, s.context, scope],
  );
  const queryKey = JSON.stringify(query);

  const stale = !!query && (state.stale || (state.query ? JSON.stringify(state.query) !== queryKey : !!s.pattern));
  // An invalid pattern is reported at the pattern only, so the replacement waits for a checked one.
  const replacementError = useReplacementError(
    s.replace && !stale && state.status !== "invalid" ? query : null,
    s.replacement,
  );
  const currentQuery = useRef(queryKey);
  const [rerun, setRerun] = useState(0);
  useEffect(
    () =>
      onIdeEvent("fsChanged", (e) => {
        if (e.ignoreRules?.length) setRerun((v) => v + 1);
      }),
    [],
  );
  useLayoutEffect(() => {
    const again = currentQuery.current === queryKey;
    currentQuery.current = queryKey;
    if (!query) {
      void session.search(null);
      return;
    }
    session.invalidate();
    const t = setTimeout(() => {
      // The row at the same place can be another match now: which one to replace is chosen again.
      const chooseAgain = again && isOutdated(session.current.files);
      void session.search(query);
      setIndex(chooseAgain ? -1 : 0);
      setMarks(NO_MARKS);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, queryKey, rerun]);

  const rowBuilder = useMemo(() => new MatchRowBuilder(), []);
  const rows = useMemo(() => rowBuilder.sync(state.files), [rowBuilder, state.files]);
  const resultsByPath = useMemo(() => new Map(state.files.map((f) => [f.path, f])), [state.files]);
  // A very long line has several results. Once one is replaced, the others go by position: the
  // text they show may include it.
  const changedLines = useMemo(() => new Set([...marks.done].map((k) => k.slice(0, k.lastIndexOf(":")))), [marks.done]);
  const resultsOf = (path: string): FileMatches | undefined => resultsByPath.get(path);
  // Files that share a name get the parent directory that tells them apart.
  const directories = useMemo(
    () => (workspace ? new Map<string, string>() : disambiguateTitles(state.files.map((f) => f.relPath))),
    [state.files, workspace],
  );
  const active = rows.length ? Math.min(sel.lead, rows.length - 1) : -1;
  const selected = active >= 0 ? rows[active] : undefined;
  const previewDirectory = selected?.relPath.includes("/") ? dirname(selected.relPath) : "";
  const previewParentStart = Math.max(0, previewDirectory.lastIndexOf("/"));
  const chosen = useMemo(() => selectedRows(rows, sel), [rows, sel]);
  const highlightsNow = () => highlightsOf(stale || !selected ? undefined : resultsOf(selected.path));
  const fileHighlights = useMemo(() => highlightsNow(), [stale, selected, state.files]); // eslint-disable-line react-hooks/exhaustive-deps

  const close = () => {
    rememberFindString("find", s.pattern);
    if (s.replace) rememberFindString("replace", s.replacement);
    clearPreviewCache();
    hideFindPopup();
  };
  // ⌘/Ctrl-click in the preview opens the declaration in an editor tab, which takes focus: the
  // popup closes as when opening a result, unless it is pinned. Only focus leaving the popup counts:
  // a menu that opened it gives focus back to the editor as it closes.
  // Remove this listener before Dialog restores editor focus when switching to modeless.
  useLayoutEffect(() => {
    if (pinned) return;
    const onFocus = (e: FocusEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      const from = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null;
      if (target?.closest(".cm-editor") && !target.closest('[role="dialog"]') && from?.closest('[role="dialog"]')) {
        close();
      }
    };
    document.addEventListener("focusin", onFocus);
    return () => document.removeEventListener("focusin", onFocus);
  });
  /** Opens a result; a pinned popup stays open (IDEA's pin). */
  const openRow = (row: MatchRow | undefined, side = false) => {
    if (!row) return;
    const pos = placeToOpen(row.place);
    if (pinned) {
      rememberFindString("find", s.pattern);
      void openLocation(row.path, pos, { side, focus: false });
      return;
    }
    close();
    setTimeout(() => void openLocation(row.path, pos, { side }), 0);
  };
  const pin = () => {
    if (!query?.pattern) return;
    if (s.maskEnabled) rememberMask(s.mask);
    const pinned = { ...query, maxMatches: 0 };
    close();
    openInFindWindow(pinned, describeQuery(pinned, root), {
      replacement: s.replace ? s.replacement : null,
      preserveCase: s.preserveCase,
      newTab: s.newTab,
    });
  };

  // Check again after a confirmation: its captured rows may have been superseded.
  const canReplace = () =>
    !!query &&
    !stale &&
    !replacementError &&
    !session.current.stale &&
    currentQuery.current === queryKey &&
    session.current.files === state.files;

  const searchAgainFirst = () => {
    if (!isOutdated(state.files)) return false;
    notifications().notify(SEARCH_AGAIN_NOTICE);
    setRerun((r) => r + 1);
    return true;
  };

  /**
   * IDEA asks before Replace All only when the results span more than one file, or when the
   * search hit its limit: then every match in the scope is replaced, listed or not.
   */
  const confirmReplaceAll = async () => {
    if (!canReplace()) return;
    const usages = pendingUsages(rows, marks);
    if (!usages.length) return;
    const allInScope = !!state.summary?.limitHit;
    if (searchAgainFirst()) return;
    const counts = countUsages(usages);
    if (!allInScope && (rows.length <= 1 || counts.files <= 1)) {
      void replaceAll(usages);
      return;
    }
    const ok = await confirmReplacement({
      counts: allInScope ? null : counts,
      pattern: s.pattern,
      replacement: s.replacement || "",
      hasExclusions: marks.excluded.size > 0,
    });
    if (ok) void replaceAll(usages, allInScope);
  };

  /** Replaces `usages` in the backend, then marks them done (IDEA's Replace / Replace All). */
  const replaceUsages = async (usages: Usage[], allInScope = false): Promise<ReplaceMarks | null> => {
    if (!query || !canReplace() || !usages.length || running || searchAgainFirst()) return null;
    const targets = () =>
      allInScope ? skipTargets(marks, resultsOf) : replaceTargets(usages, resultsOf, changedLines);
    const run = startReplace(
      {
        query,
        replacement: s.replacement,
        preserveCase: s.preserveCase,
        targets: targets(),
        retarget: targets,
        allInScope,
      },
      { onProgress: setProgress },
    );
    setRunning(run);
    try {
      const summary = await run.result;
      notifications().notify({
        group: "search",
        level: summary.failed || summary.unsaved || summary.skipped ? "warning" : "info",
        title: replacedText(summary),
        body: summary.files === 1 && !summary.skipped ? basename(usages[0]!.path) : undefined,
        key: "search.replace",
      });
      clearPreviewCache();
      setPreviewVersion((v) => v + 1);
      // Stay on what was skipped: searching again would select another match for the next Replace.
      if (summary.skipped) {
        const current = session.current;
        markOutdated(current.files);
        // Those of a search still running may be from before the replacement.
        if (current.stale) setRerun((r) => r + 1);
        return null;
      }
      // Positions found are stale when lines were added or removed (a multi-line replacement or
      // match), the run stopped, or a target no longer matched (#4082): search again.
      if (
        summary.cancelled ||
        /\n|\\n/.test(s.replacement) ||
        mayMatchLineBreak(s.pattern, s.isRegex) ||
        // Past the limit all is replaced, a file listed under two names once.
        (allInScope ? summary.failed > 0 : summary.replacements < usages.length)
      ) {
        setRerun((r) => r + 1);
        return null;
      }
      const next = markDone(marks, usages);
      setMarks(next);
      return next;
    } catch (e) {
      notifications().notify({
        group: "search",
        level: "error",
        title: "Replace failed",
        body: String((e as Error)?.message ?? e),
      });
      return null;
    } finally {
      setRunning(null);
      setProgress(null);
    }
  };

  /** Replace Selected (↵ in Replace mode): every selected row, then the next row to replace. */
  const replaceSelected = async () => {
    if (!chosen.length) return;
    const last = rows.indexOf(chosen[chosen.length - 1]!);
    const next = await replaceUsages(pendingUsages(chosen, marks));
    if (next) {
      const i = nextPending(rows, last, next);
      if (i >= 0) setIndex(i);
    }
  };
  const replaceAll = async (usages: Usage[], allInScope = false) => {
    const done = await replaceUsages(usages, allInScope);
    if (done) close();
  };

  const selectedEdits = useResultEdits(selected?.path ?? "");
  const diffPreviewKey = JSON.stringify([
    selected?.key,
    queryKey,
    s.replacement,
    s.preserveCase,
    rerun,
    previewVersion,
    selectedEdits,
  ]);
  useEffect(() => {
    if (!query || stale || !previewMode || !s.replace || !selected || !pendingUsages([selected], marks).length) return;
    let alive = true;
    const key = diffPreviewKey;
    const usages = pendingUsages([selected], marks);
    const t = setTimeout(() => {
      const { line } = currentRange(selected.place);
      loadReplacePreview(query, s.replacement, s.preserveCase, selected.path, usages, resultsOf, changedLines).then(
        (p) => alive && setDiffPreview({ key, lines: replacePreviewLines(p.before, p.edits), line }),
        () => alive && setDiffPreview(null),
      );
    }, 80);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stale, previewMode, s.replace, diffPreviewKey, marks]);

  const moveTo = (next: number, extend: boolean) =>
    setSel((cur) => selectRow(rows, cur, next, extend ? "range" : "single"));
  const onRowClick = (index: number, e: MouseEvent) => {
    const mode = e.shiftKey ? "range" : e.metaKey || e.ctrlKey ? "toggle" : "single";
    setSel((cur) => selectRow(rows, cur, index, mode));
  };

  const toggleMnemonic = (code: string): boolean => {
    const toggle = { KeyC: "caseSensitive", KeyW: "wholeWord", KeyX: "isRegex" }[code] as
      | "caseSensitive"
      | "wholeWord"
      | "isRegex"
      | undefined;
    if (toggle) set({ [toggle]: !s[toggle] });
    else if (code === "KeyK") {
      enableMask(!s.maskEnabled);
      if (!s.maskEnabled) setTimeout(() => maskInputRef.current?.select(), 0);
    } else if (code === "KeyE" && s.replace) set({ preserveCase: !s.preserveCase });
    else if (code === "KeyB") setFindPopupNewTab(!s.newTab);
    else if (SCOPE_TABS.some((t) => code === `Key${t.mnemonic}`))
      selectScope(SCOPE_TABS.find((t) => code === `Key${t.mnemonic}`)!.id);
    else if (code === "KeyA" && s.replace) {
      if (rows.length && !busy) void confirmReplaceAll();
    } else return false;
    return true;
  };

  const selectScope = (id: ScopeTab) => {
    // IDEA starts the Directory scope at the current file's folder.
    if (id === "directory" && s.scopeTab !== "directory" && !s.directory.trim()) {
      const active = maybeEditorService()?.activePath();
      const folders = project?.workspace?.projects ?? (root ? [root] : []);
      const dir = active && folders.some((r) => active.startsWith(r + "/")) ? dirname(active) : root;
      set({ scopeTab: "directory", directory: dir ?? "" });
    } else set({ scopeTab: id });
  };

  /** IDEA's "Clear all options" (⇧⌥⌫): back to a plain search everywhere. */
  const clearOptions = () =>
    set({
      caseSensitive: false,
      wholeWord: false,
      isRegex: false,
      maskEnabled: false,
      includeExcluded: false,
      context: "any",
    });

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const inField = target.matches(FIND_FIELD_SELECTOR);
    if (e.key === "Backspace" && e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      clearOptions();
      return;
    }
    if (e.key === "Enter" && e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey) {
      // ⇧⌥↵: Replace All.
      e.preventDefault();
      if (s.replace && rows.length && !busy) void confirmReplaceAll();
      return;
    }
    if (e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && toggleMnemonic(e.code)) {
      e.preventDefault();
      return;
    }
    if (!inField) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) pin();
      else if (s.replace && !e.shiftKey) {
        if (!busy) void replaceSelected();
      } else openRow(selected, e.shiftKey);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(e.key) || e.altKey) return;
    // Inside a multi-line query the arrows move the caret between its lines.
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && (target as HTMLTextAreaElement).value?.includes("\n")) return;
    const next = listNavigate(e.key, { items: rows, active, pageSize: 9 });
    if (next === null) return;
    e.preventDefault();
    moveTo(next, e.shiftKey);
  };

  // Keys that are global shortcuts too arrive through hidden actions (see store).
  const commandRef = useRef<(c: FindPopupCommand) => void>(() => {});
  useLayoutEffect(() => {
    commandRef.current = (c) => {
      if (c === "nextResult" || c === "previousResult") {
        if (!rows.length) return;
        const step = c === "nextResult" ? 1 : -1;
        // Without a selection the previous one is the last.
        const from = active < 0 && step < 0 ? 0 : active;
        moveTo((from + step + rows.length) % rows.length, false);
      } else if (c === "openResult") openRow(selected);
      else {
        const el = document.activeElement;
        setHistoryMenu(replaceBoxRef.current?.contains(el) ? "replace" : "find");
      }
    };
  });
  useEffect(() => {
    setFindPopupCommandHandler((c) => commandRef.current(c));
    return () => setFindPopupCommandHandler(null);
  }, []);

  const summary = stale ? (s.pattern ? tx("Updating results…") : "") : statusText(state);
  const maskItems: MenuItem[] = recentMasks().map((m) => ({
    verbatim: true,
    label: m,
    checked: m === s.mask ? true : undefined,
    run: () => set({ mask: m, maskEnabled: true }),
  }));
  const contextItems: MenuItem[] = SEARCH_CONTEXTS.map((c) => ({
    label: c.label,
    checked: c.value === s.context ? true : undefined,
    run: () => set({ context: c.value }),
  }));
  const pendingSelected = s.replace && !stale ? pendingUsages(chosen, marks).length : 0;
  // A multi-line query takes the arrow keys, so IDEA names the keys that still move through results.
  const nextKey = shortcutLabel("find.popup.nextResult");
  const previousKey = shortcutLabel("find.popup.previousResult");
  const navigationHint =
    s.pattern.includes("\n") && nextKey && previousKey ? tx`Use ${nextKey} and ${previousKey} to select usages` : "";

  const onFieldFocus = ({ target }: React.FocusEvent<HTMLDivElement>) => {
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) lastFieldRef.current = target;
  };

  const focusLastField = () => {
    const last = lastFieldRef.current;
    (last?.isConnected ? last : patternRef.current)?.focus({ preventScroll: true });
  };

  // Clicking the label focuses the checkbox. Space (detail 0) should leave focus there.
  const onToolsClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.detail > 0 && e.target instanceof Element && e.target.closest(`label.${styles.maskToggle}`)) {
      focusLastField();
    }
  };

  // The list doesn't take focus. Return it to the field that handles keyboard navigation.
  const onResultsMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || document.activeElement?.matches(FIND_FIELD_SELECTOR)) return;
    e.preventDefault();
    focusLastField();
  };

  const resultsBox = (
    <div
      ref={resultsRef}
      onMouseDown={onResultsMouseDown}
      className={clsx(styles.results, stale && styles.outdated)}
      data-stale={stale || undefined}
      aria-busy={stale || state.status === "searching"}
    >
      <List<MatchRow>
        items={rows}
        getKey={(r, i) => `${r.key}:${i}`}
        activeIndex={active}
        isSelected={(r) => isRowSelected(sel, r.key)}
        onActivate={(r, i, e) => {
          const select = phone ? s.replace || e.metaKey || e.ctrlKey || e.shiftKey : e.detail < 2;
          if (e.type === "click" && select) {
            return onRowClick(i, e as MouseEvent);
          }
          openRow(r, e.shiftKey);
        }}
        focusable={false}
        rowHeight={rowHeight}
        aria-label="Matches"
        empty={
          query ? (
            <EmptyResults
              state={state}
              options={options}
              onClear={clearOptions}
              onRegex={() => set({ isRegex: true })}
            />
          ) : (
            <div id={directoryPromptId} className={styles.empty} role="status">
              <T>Enter a directory to search</T>
            </div>
          )
        }
        renderItem={(r, st) => {
          const state = s.replace ? groupState(r, marks) : "pending";
          const repeatedFile = !st.active && rows[st.index - 1]?.path === r.path;
          return (
            <>
              <span
                className={clsx(
                  styles.rowText,
                  state === "done" && styles.rowDone,
                  state === "excluded" && styles.rowExcluded,
                )}
              >
                <MatchText
                  text={r.text}
                  ranges={stale ? [] : r.ranges}
                  source={{ path: r.path, line: r.line, col: r.textCol }}
                />
              </span>
              {!phone && <RowFunction row={r} active={st.active} />}
              <span className={clsx(styles.rowLocation, st.active && styles.rowLocationActive)}>
                <span
                  className={clsx(styles.rowFile, repeatedFile && styles.rowFileRepeated)}
                  title={r.relPath}
                  dir="auto"
                >
                  {state === "done" && (
                    <>
                      <T>replaced ·</T>{" "}
                    </>
                  )}
                  {workspace ? r.relPath : basename(r.relPath)}
                  {directories.has(r.relPath) && (
                    <span className={styles.rowDirectory}> {directories.get(r.relPath)}</span>
                  )}
                </span>{" "}
                <span className={styles.rowLine}>
                  <ResultLine path={r.path} result={r.place} />
                </span>
              </span>
            </>
          );
        }}
      />
    </div>
  );

  return (
    <Dialog
      open
      onClose={close}
      width={820}
      resizable="both"
      minWidth={560}
      minHeight={400}
      initialSize={initialSize}
      onResized={saveFindPopupSize}
      position="top"
      transparentBackdrop
      modeless={pinned}
      closeOnDeactivate={false}
      dismissOnBackdrop={!pinned}
      aria-label={s.replace ? "Replace in Files" : "Find in Files"}
      className={styles.dialog}
    >
      <div className={styles.root} onKeyDown={onKeyDown}>
        <header className={styles.header} data-dialog-drag="">
          {!phone && <span className={styles.title}>{s.replace ? tx("Replace in Files") : tx("Find in Files")}</span>}
          <span className={styles.status} aria-live="polite">
            {stale || state.status === "searching" || state.status === "validating" ? (
              <Spinner size={16} variant="spokes" />
            ) : null}
            <span className={styles.count}>{summary}</span>
          </span>
          <span className={styles.spacer} />
          {phone && (
            <>
              <IconButton
                icon="filter"
                title="Options"
                aria-expanded={showOptions}
                pressed={showOptions || s.maskEnabled || s.includeExcluded || s.context !== "any"}
                onClick={() => setShowOptions(!showOptions)}
              />
              <IconButton
                icon="open-in-tool-window"
                title="Open in Find Window"
                disabled={!query?.pattern}
                onClick={pin}
              />
            </>
          )}
          {(!phone || showOptions) && (
            <div className={styles.tools} onClick={onToolsClick}>
              <Checkbox
                className={styles.maskToggle}
                checked={s.maskEnabled}
                onChange={enableMask}
                label={<Mnemonic text={tx("File mask:")} char="K" />}
              />
              <div ref={maskRef} className={clsx(styles.mask, !s.maskEnabled && styles.maskOff)}>
                <input
                  ref={maskInputRef}
                  className={styles.maskInput}
                  value={s.mask}
                  placeholder={projectMasks[0] ?? ""}
                  aria-label={tx("File mask")}
                  spellCheck={false}
                  onChange={(e) => set({ mask: e.target.value, maskEnabled: true })}
                  onBlur={() => s.maskEnabled && rememberMask(s.mask)}
                />
                <IconButton
                  icon="chevron-down"
                  title="Recent file masks"
                  size="small"
                  iconSize={11}
                  onClick={() => setMaskMenu(true)}
                />
              </div>
              <Checkbox
                checked={s.includeExcluded}
                onChange={(v) => set({ includeExcluded: v })}
                label={tx("Include ignored files")}
              />
              <IconButton
                ref={contextRef}
                icon="filter"
                title="Search Context"
                pressed={s.context !== "any"}
                onClick={() => setContextMenu(true)}
              />
              {!phone && (
                <IconButton
                  icon="pin"
                  title="Pin Window"
                  pressed={s.pinned}
                  onClick={() => setFindPopupPinned(!s.pinned)}
                />
              )}
            </div>
          )}
          {phone && showOptions && (
            <Checkbox checked={s.newTab} onChange={setFindPopupNewTab} label="Open results in new tab" />
          )}
        </header>
        <div className={styles.fields}>
          <div data-find-field ref={patternBoxRef} onFocus={onFieldFocus}>
            <SearchField
              ref={patternRef}
              data-autofocus
              value={s.pattern}
              onChange={(v) => set({ pattern: v })}
              placeholder="Search"
              aria-label="Text to find"
              invalid={state.status === "invalid"}
              className={styles.field}
              multiline
              maxRows={3}
              onHistory={() => setHistoryMenu("find")}
              toggles={[
                {
                  id: "case",
                  icon: "case",
                  title: "Match Case",
                  shortcut: formatBinding("Alt+C"),
                  pressed: s.caseSensitive,
                  onToggle: (v) => set({ caseSensitive: v }),
                },
                {
                  id: "word",
                  icon: "word",
                  title: "Words",
                  shortcut: formatBinding("Alt+W"),
                  pressed: s.wholeWord,
                  onToggle: (v) => set({ wholeWord: v }),
                },
                {
                  id: "regex",
                  icon: "regex",
                  title: "Regex",
                  shortcut: formatBinding("Alt+X"),
                  pressed: s.isRegex,
                  onToggle: (v) => set({ isRegex: v }),
                },
              ]}
            />
          </div>
          {state.status === "invalid" && state.error && <div className={styles.error}>{state.error}</div>}
          {s.replace && (
            <div data-find-field ref={replaceBoxRef} onFocus={onFieldFocus}>
              <SearchField
                value={s.replacement}
                onChange={(v) => set({ replacement: v })}
                leadingIcon="replace"
                placeholder="Replace"
                aria-label="Replace with"
                invalid={!!replacementError}
                className={styles.field}
                multiline
                maxRows={3}
                onHistory={() => setHistoryMenu("replace")}
                toggles={[
                  {
                    id: "preserveCase",
                    icon: "preserve-case",
                    title: "Preserve Case",
                    shortcut: formatBinding("Alt+E"),
                    pressed: s.preserveCase,
                    onToggle: (v) => set({ preserveCase: v }),
                  },
                ]}
              />
            </div>
          )}
          {replacementError && <div className={styles.error}>{txt(replacementError)}</div>}
        </div>
        <div className={styles.scopeRow}>
          <Tabs
            variant="compact"
            aria-label="Search scope"
            items={SCOPE_TABS.map((t) => ({
              id: t.id,
              label: <Mnemonic text={tx(t.label)} char={t.mnemonic} />,
              text: t.label,
            }))}
            activeId={s.scopeTab}
            onSelect={(id) => selectScope(id as ScopeTab)}
            keepFocusOnClick
          />
          <div className={styles.scopeDetail}>
            {s.scopeTab === "directory" && (
              <input
                className={styles.dirInput}
                value={s.directory}
                placeholder={tx("Directory (relative to project root)")}
                aria-label={tx("Directory")}
                aria-invalid={!query || undefined}
                aria-describedby={!query ? directoryPromptId : undefined}
                spellCheck={false}
                onChange={(e) => set({ directory: e.target.value })}
              />
            )}
            {s.scopeTab === "directory" && (
              <IconButton
                icon="folder-open"
                title="Browse…"
                onClick={() =>
                  void chooseDirectory(resolveDirectory(s.directory, root)).then(
                    (dir) => dir && set({ directory: dir }),
                  )
                }
              />
            )}
            {s.scopeTab === "module" && (
              <Select<string>
                value={s.module}
                options={modules.map((m) => ({
                  value: m.path,
                  label: m.name || m.path || "Project",
                  verbatim: !!(m.name || m.path),
                  icon: "module",
                  detail: m.path || undefined,
                  verbatimDetail: true,
                }))}
                onChange={(v) => set({ module: v })}
                aria-label="Module"
                searchable
              />
            )}
            {s.scopeTab === "scope" && (
              <>
                <Select<NamedScope>
                  value={
                    customScopeName(s.namedScope) !== null &&
                    !customScopes.some((c) => customScopeValue(c.name) === s.namedScope)
                      ? "projectFiles"
                      : s.namedScope
                  }
                  options={[
                    ...NAMED_SCOPES.filter((scope) => !s.replace || scope.value !== "projectAndLibraries"),
                    ...(customScopes.length
                      ? [
                          { value: "custom:" as NamedScope, label: "Custom Scopes", section: true },
                          ...customScopes.map((c) => ({
                            value: customScopeValue(c.name),
                            label: c.name,
                            verbatim: true,
                            detail: c.pattern,
                            verbatimDetail: true,
                          })),
                        ]
                      : []),
                  ]}
                  onChange={(v) => set({ namedScope: v })}
                  aria-label="Named scope"
                />
                <IconButton
                  icon="more-horizontal"
                  title="Edit Scopes…"
                  onClick={() => {
                    const name = customScopeName(s.namedScope);
                    void executeAction(EDIT_SCOPES_ACTION, name ? { select: name } : undefined);
                  }}
                />
              </>
            )}
          </div>
        </div>
        <div className={styles.split}>
          {rows.length && (!phone || (s.replace && previewMode)) ? (
            <SplitGroup
              orientation="vertical"
              id="find-popup-split"
              storageKey={phone ? undefined : FIND_POPUP_SPLIT_KEY}
            >
              {!phone && (
                <SplitPanel id="results" minSize={rowHeight * 3} defaultSize="33%">
                  {resultsBox}
                </SplitPanel>
              )}
              {!phone && <SplitHandle hairline={false} />}
              <SplitPanel id="preview" minSize={96}>
                {selected && (
                  <div className={styles.previewHeader} title={selected.relPath}>
                    <span className={styles.previewName}>{basename(selected.relPath)}</span>
                    {previewDirectory && (
                      <span className={styles.previewDirectory} dir="ltr">
                        {previewParentStart > 0 && (
                          <span className={styles.previewSegment}>{previewDirectory.slice(0, previewParentStart)}</span>
                        )}
                        <span className={clsx(styles.previewSegment, styles.previewParent)}>
                          {previewDirectory.slice(previewParentStart)}
                        </span>
                      </span>
                    )}
                  </div>
                )}
                <div className={styles.previewBox}>
                  {!stale && previewMode && s.replace && selected && !replacementError && !isOutdated(state.files) ? (
                    <ReplaceDiffPreview
                      lines={diffPreview?.key === diffPreviewKey ? diffPreview.lines : null}
                      line={diffPreview?.line ?? selected.line}
                    />
                  ) : (
                    <CodePreview
                      path={selected?.path ?? null}
                      line={selected?.line ?? 0}
                      highlights={fileHighlights}
                      locate={() => ({
                        line: selected ? currentRange(selected.place).line : 0,
                        highlights: highlightsNow(),
                      })}
                      findInFiles="dialog"
                      version={previewVersion}
                      findScope={resultsRef}
                    />
                  )}
                </div>
              </SplitPanel>
            </SplitGroup>
          ) : (
            resultsBox
          )}
        </div>
        {(!phone || s.replace) && (
          <footer className={styles.footer}>
            <div className={styles.footerOptions}>
              {!phone && (
                <Checkbox
                  checked={s.newTab}
                  onChange={setFindPopupNewTab}
                  label={<Mnemonic text={tx("Open results in new tab")} char="B" />}
                />
              )}
              {s.replace && <Checkbox checked={previewMode} onChange={setPreviewMode} label="Preview" />}
            </div>
            {!phone && navigationHint && <span className={styles.hint}>{navigationHint}</span>}
            {s.replace && (progress || running) && (
              <div className={styles.footerGroup}>
                {progress && (
                  <span className={styles.hint} aria-live="polite">
                    {tx`Replacing… ${progress.done}/${progress.total} files`}
                  </span>
                )}
                {running && (
                  <Button onClick={() => running.cancel()}>
                    <T>Stop</T>
                  </Button>
                )}
              </div>
            )}
            {!phone && (
              <div className={styles.footerGroup}>
                <kbd className={styles.okHint}>{formatBinding(hostBinding("Meta+Enter"))}</kbd>
                <Button disabled={!query?.pattern} onClick={pin}>
                  <T>Open in Find Window</T>
                </Button>
              </div>
            )}
            {s.replace && (
              <div className={styles.footerGroup}>
                <Button
                  title={formatBinding("Shift+Alt+Enter")}
                  disabled={
                    stale ||
                    !pendingUsages(rows, marks).length ||
                    busy ||
                    !!replacementError ||
                    state.status === "searching"
                  }
                  onClick={() => void confirmReplaceAll()}
                >
                  <Mnemonic text={tx("Replace All")} char="A" />
                </Button>
                <Button
                  variant="primary"
                  disabled={stale || !pendingSelected || busy || !!replacementError}
                  onClick={() => void replaceSelected()}
                >
                  {pendingSelected > 1 ? txt(`Replace ${pendingSelected} Occurrences`) : <T>Replace</T>}
                </Button>
              </div>
            )}
          </footer>
        )}
      </div>
      <Menu
        open={maskMenu}
        anchor={maskRef}
        items={maskItems}
        placement="bottom-end"
        onClose={() => setMaskMenu(false)}
      />
      <SearchHistoryMenu
        kind={historyMenu}
        anchor={historyMenu === "replace" ? replaceBoxRef : patternBoxRef}
        onSelect={(value) => set(historyMenu === "replace" ? { replacement: value } : { pattern: value })}
        onClose={() => setHistoryMenu(null)}
      />
      <Menu
        open={contextMenu}
        anchor={contextRef}
        items={contextItems}
        placement="bottom-end"
        aria-label="Search context"
        onClose={() => setContextMenu(false)}
      />
    </Dialog>
  );
}

/** IDEA's header count: shown once something matched. */
/** The function or method the result is in, beside its file as in IDEA. */
function RowFunction({ row, active }: { row: MatchRow; active: boolean }) {
  const name = useEnclosingFunction(row);
  return name === null ? null : (
    <span className={clsx(styles.rowFunction, active && styles.rowLocationActive)} title={name}>
      {name}
    </span>
  );
}

function statusText(s: FindState): string {
  const warning = s.summary?.libraryLimitHit ? tx("Library search incomplete. Narrow the file mask or try again.") : "";
  if (!s.matchCount) return warning;
  const key = s.summary?.limitHit ? "search.find.matchesIncomplete" : "search.find.matches";
  return t(key, { matches: s.matchCount, files: s.files.length }) + (warning ? ` · ${warning}` : "");
}

const REGEX_CHARS = /[.$|()[\]{}^?*+\\]/;

/** Whether text with regex syntax in it is also a valid pattern: IDEA then offers "Search with Regex". */
function couldBeRegex(text: string): boolean {
  if (!REGEX_CHARS.test(text)) return false;
  try {
    new RegExp(text);
    return true;
  } catch {
    return false;
  }
}

/** IDEA's empty results text: why nothing is listed, the search options in use and how to clear them. */
function EmptyResults({
  state,
  options: o,
  onClear,
  onRegex,
}: {
  state: FindState;
  options: FindOptions;
  onClear: () => void;
  onRegex: () => void;
}) {
  const masked = o.maskEnabled && !!o.mask.trim();
  if (!o.pattern && !masked) return <div className={styles.empty}>{tx("Type search query to find in files")}</div>;
  if (state.status === "invalid") return <div className={styles.empty}>{state.error ?? tx("Invalid pattern")}</div>;
  if (state.status === "error") return <div className={styles.empty}>{state.error ?? tx("Search failed")}</div>;
  if (o.pattern && state.status !== "done") return <div className={styles.empty}>{tx("Searching…")}</div>;
  const used = [
    o.caseSensitive && { label: "Match Case", key: "Alt+C" },
    o.wholeWord && { label: "Words", key: "Alt+W" },
    o.isRegex && { label: "Regex", key: "Alt+X" },
    masked && { label: "File mask", key: "Alt+K" },
    o.context !== "any" && { label: "Filter", key: "" },
  ].filter((u) => !!u);
  const regex = !!o.pattern && !o.isRegex && couldBeRegex(o.pattern);
  const clearKey = formatBinding("Shift+Alt+Backspace");
  return (
    <div className={styles.empty}>
      <div>
        {o.pattern ? tx("Nothing found") : tx("No search text entered")}
        {used.length || regex ? "." : ""}
      </div>
      {regex ? (
        <div className={styles.emptyOptions}>
          <div>
            <button type="button" className={styles.link} onClick={onRegex}>
              <T>Search with Regex</T>
            </button>{" "}
            {formatBinding("Alt+X")}
          </div>
        </div>
      ) : used.length ? (
        <div className={styles.emptyOptions}>
          {used.length === 1 ? (
            <div>{tx`Search option used: ${txPart(used[0]!.label)}`}</div>
          ) : (
            <>
              <div>
                <T>Search options used:</T>
              </div>
              <div>
                {used.map((u) => [tx(u.label), u.key && formatBinding(u.key)].filter(Boolean).join(" ")).join("  ")}
              </div>
            </>
          )}
          <div>
            <button type="button" className={styles.link} onClick={onClear}>
              {used.length === 1 ? <T>Clear option</T> : <T>Clear all options</T>}
            </button>{" "}
            {clearKey}
          </div>
        </div>
      ) : null}
    </div>
  );
}
