/**
 * The all-in-one diff tab (`combined-diff`): one block per file of a change, each a diff
 * as tall as its content under a sticky header, in one scrolling view. Only the blocks near
 * the viewport are mounted; a header collapses its block or opens the file's own diff tab.
 */
import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  defaultRangeExtractor,
  elementScroll,
  measureElement,
  observeElementRect,
  useVirtualizer,
  type Range,
} from "@tanstack/react-virtual";
import clsx from "clsx";
import { smoothScrollIntoView } from "@/editor/core/cm/smoothScroll";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { relativeDir, useProject } from "@/platform/project";
import {
  Icon,
  IconButton,
  Menu,
  type MenuItem,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  fileIconName,
  isPopupOpen,
} from "@/ui";
import { editorService, usePaneShown, type EditorInput } from "@/workbench/contributions";
import { combinedDiffDocumentOwner, setAllInOneDiff, type CombinedDiffData } from "./allInOneDiff";
import {
  ResolvedDiffEditor,
  plainEscape,
  type DiffEditorProps,
  type DiffSidesCache,
  type DiffViewState,
} from "./DiffEditor";
import { focusedDiffNavigator, setFocusedDiffNavigator, type DiffNavigator } from "./diffNavigator";
import { DiffFontZoomIndicator, DiffFontZoomProvider, useDiffFontZoomSurface } from "./diffFontZoom";
import { diffInput, hasGitlink, openDiff, withChain, type DiffData } from "./diffInput";
import { loadDiffOptions, saveDiffOptions } from "./diffOptions";
import { useGitDiffEntries, type DiffEntriesCache } from "./gitDiffEntries";
import { KIND_COLOR, KIND_LABEL, baseName, fileCount, stripSlash } from "./model";
import { useVcs } from "./store";
import { ownedStagedDocument } from "./stagedDocument";
import styles from "./CombinedDiff.module.css";

const NO_CHANGES = <T>No changes</T>;

type Kind = "added" | "deleted" | "modified";

/** What happened to the file: one side absent means added or deleted. */
export function blockKind(item: DiffData): Kind {
  const absent = (s: DiffData["left"]) => s.type === "text" && !!s.absent;
  return absent(item.left) ? "added" : absent(item.right) ? "deleted" : "modified";
}

/** Height of a block not measured yet: its header and a short diff. */
const ESTIMATE = 200;
/**
 * The panel library puts `overflow: auto` on its content div. The file tree and the diff list
 * scroll themselves; a sub-pixel overflow of the panel would add a second native scrollbar.
 */
const CLIP = { overflow: "hidden" } as const;

/** A file of the view: `key` tells apart the same file shown twice (staged and unstaged, in two commits). */
export interface CombinedDiffItem {
  key: string;
  data: DiffData;
  /** Shown after the file name instead of its folder under the project. */
  detail?: string;
}

type BlockNavigation = NonNullable<DiffEditorProps["combined"]>;
type Destination = { key: string; move: "first" | "last" | 1 | -1; focus: boolean };
const noRequest = () => undefined;

// React detaches this ref before removing a refreshed block and its focused editor.
function keepBlockFocus(block: HTMLElement | null) {
  if (!block) return;
  return () => {
    if (block.contains(document.activeElement))
      block.closest<HTMLElement>("[data-combined-scroll]")?.focus({ preventScroll: true });
  };
}

export interface CombinedDiffHandle {
  /** Scroll to a file, a difference, or the previous offset inside the file. */
  reveal(key: string, edge?: "first" | "last" | number): void;
  position(): { key: string; offset: number } | null;
  step(dir: 1 | -1): void;
}

// Memoized: selecting a file elsewhere (a file list beside the view) mustn't render every diff again.
const Block = memo(function Block({
  entry,
  index,
  items,
  collapsed,
  onToggle,
  mode,
  tabKey,
  onClose,
  heights,
  viewStates,
  entriesCache,
  sidesCache,
  headerEnd,
  take,
  onFile,
  scroll,
}: {
  entry: CombinedDiffItem;
  index: number;
  items: readonly DiffData[];
  collapsed: boolean;
  onToggle: (key: string) => void;
  mode: "split" | "unified";
  tabKey: string;
  onClose?: () => void;
  /** Height of each block's loaded diff, by layout and diff, kept while blocks are unmounted. */
  heights: Map<string, number>;
  /** Each block's selection and expanded unchanged lines, by layout and diff, kept the same way. */
  viewStates: Map<string, DiffViewState>;
  /** Git entries of the blocks, so a block back in view shows without asking Git again. */
  entriesCache: DiffEntriesCache;
  /** Immutable revision contents of the blocks, so blocks back in view render synchronously. */
  sidesCache: DiffSidesCache;
  headerEnd?: (entry: CombinedDiffItem) => ReactNode;
  take: BlockNavigation["take"];
  onFile: (index: number, dir: 1 | -1) => void;
  scroll: BlockNavigation["scroll"];
}) {
  const item = entry.data;
  // A block mounted collapsed creates its diff once expanded.
  const [loaded, setLoaded] = useState(!collapsed);
  if (!collapsed && !loaded) setLoaded(true);
  const request = useMemo(() => ({ ...item, mode }), [item, mode]);
  const input = useMemo(() => diffInput(request), [request]);
  const diff = useGitDiffEntries(request, entriesCache);
  const combined = useMemo<BlockNavigation>(
    () => ({ take, file: (dir) => onFile(index, dir), scroll }),
    [take, onFile, index, scroll],
  );

  // Back in view, the diff loads again: until it is as tall as before (or for a second), the block
  // keeps its last height, so the blocks around it don't move while the view scrolls.
  const bodyRef = useRef<HTMLDivElement>(null);
  const heightKey = `${mode}\0${input.key}`;
  const [hold, setHold] = useState(() => heights.get(heightKey) ?? 0);
  const viewState = useMemo(() => {
    if (!viewStates.has(heightKey)) viewStates.set(heightKey, {});
    return viewStates.get(heightKey)!;
  }, [viewStates, heightKey]);
  useEffect(() => {
    const content = bodyRef.current?.firstElementChild;
    if (!(content instanceof HTMLElement)) return;
    const timer = hold ? setTimeout(() => setHold(0), 1000) : undefined;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.borderBoxSize?.[0];
      const height = box ? Math.round(box.blockSize) : content.offsetHeight;
      // Collapsed (hidden), or still loading.
      if (!height || height < hold) return;
      if (hold) setHold(0);
      else heights.set(heightKey, height);
    });
    observer.observe(content);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [loaded, hold, heightKey, heights]);
  const gitlink = hasGitlink(diff.data);
  const kind = blockKind(item);
  const name = baseName(item.path);
  const root = useProject((s) => s.project?.root ?? "");
  const dir = entry.detail ?? relativeDir(root, item.path);
  const statusDir = useVcs((s) => s.status.some((f) => stripSlash(f.path) === stripSlash(item.path) && f.dir));
  return (
    <section
      ref={keepBlockFocus}
      className={styles.block}
      data-combined-block={item.path}
      data-collapsed={collapsed || undefined}
      aria-label={name}
    >
      <div className={styles.header}>
        <IconButton
          icon={collapsed ? "chevron-right" : "chevron-down"}
          title={collapsed ? "Expand File" : "Collapse File"}
          size="small"
          aria-expanded={!collapsed}
          onClick={() => onToggle(entry.key)}
        />
        <IconButton
          icon="diff"
          title="Open in Separate Tab"
          size="small"
          // The file's own diff, still knowing its siblings for Compare Next File.
          onClick={() => void editorService().openInput(diffInput(withChain(items, index)), { focus: true })}
        />
        {!diff.loading && !gitlink && !statusDir && item.right.type === "worktree" && (
          <IconButton
            icon="edit"
            title="Jump to Source"
            size="small"
            onClick={() => void editorService().openFile(item.path, { focus: true })}
          />
        )}
        <span className={styles.sep} aria-hidden="true" />
        <div className={styles.file} title={`${item.path}\n${tx(KIND_LABEL[kind])}`}>
          <Icon name={fileIconName(name)} size={16} />
          <span className={styles.name} style={{ color: KIND_COLOR[kind] }}>
            {name}
          </span>
          {gitlink && <span className={styles.dir}>{tx("Submodule")}</span>}
          {dir && <span className={styles.dir}>{dir}</span>}
        </div>
        {headerEnd?.(entry)}
      </div>
      {/* Collapsing hides the diff instead of unmounting it, so expanding it doesn't load it again.
          A block scrolled away does unmount: its unsaved working-tree edits stay open in their
          document (saved first with autosave on). Unmounting saves staged edits to the index, so
          with autosave off a block holding some stays mounted (`rangeExtractor`). */}
      {loaded && (
        <div ref={bodyRef} className={styles.body} hidden={collapsed} style={hold ? { minHeight: hold } : undefined}>
          <ResolvedDiffEditor
            diff={diff}
            input={input}
            documentOwner={combinedDiffDocumentOwner(tabKey, input.key)}
            onClose={onClose}
            viewState={viewState}
            sidesCache={sidesCache}
            combined={combined}
            fit
          />
        </div>
      )}
    </section>
  );
});

export function CombinedDiffTab({ input }: { input: EditorInput }) {
  const data = input.data as CombinedDiffData;
  const close = useCallback(() => void editorService().closeInput?.(input.key), [input.key]);
  // A partially staged file is listed twice (staged and unstaged), so blocks go by diff, not path.
  const entries = useMemo(() => data.items.map((item) => ({ key: diffInput(item).key, data: item })), [data.items]);
  // The diff opened (`revealKey`) picks the staged or the unstaged block of a partially staged file.
  const reveal =
    entries.find((e) => e.key === data.revealKey)?.key ??
    (data.reveal ? entries.find((e) => e.data.path === data.reveal)?.key : undefined);
  return (
    <CombinedDiffView
      items={entries}
      tabKey={input.key}
      reveal={reveal}
      onClose={close}
      onSeparateTabs={(at) => {
        // Back to one diff per file, at the file in view.
        setAllInOneDiff(false);
        void openDiff(withChain(data.items, at)).then(close);
      }}
    />
  );
}

/**
 * Every file of `items` in one scrolling view, with its toolbar. `tabKey` owns the working
 * documents its diffs edit; `onSeparateTabs` (given the index in view) offers one tab per file.
 * A view with a list of its files (`files`, beside the diffs) shares the toolbar: its controls
 * go before (`toolbarStart`) and after (`toolbarEnd`) the diff's.
 */
export function CombinedDiffView({
  items: entries,
  tabKey,
  reveal,
  handle,
  empty = NO_CHANGES,
  onClose,
  onSeparateTabs,
  toolbarStart,
  toolbarEnd,
  phoneActions,
  files,
  toolbarNavigation = "files",
  collapsed: controlled,
  onCollapsedChange,
  headerEnd,
  onActiveChange,
  onBoundary,
  canMove,
}: {
  items: readonly CombinedDiffItem[];
  tabKey: string;
  /** Key of the item to scroll to when the view opens. */
  reveal?: string;
  handle?: Ref<CombinedDiffHandle>;
  /** Shown instead of the diffs when there are none. */
  empty?: ReactNode;
  /** Only a standalone diff tab closes on an unhandled Esc in a block. */
  onClose?: () => void;
  onSeparateTabs?: (index: number) => void;
  toolbarStart?: ReactNode;
  toolbarEnd?: ReactNode;
  /** On a phone, merge review actions and viewer options into one overflow menu. */
  phoneActions?: MenuItem[];
  files?: { content: ReactNode; label: string; storageKey: string };
  toolbarNavigation?: "files" | "differences";
  collapsed?: ReadonlySet<string>;
  onCollapsedChange?: (keys: ReadonlySet<string>) => void;
  headerEnd?: (entry: CombinedDiffItem) => ReactNode;
  onActiveChange?: (key: string) => void;
  onBoundary?: (dir: 1 | -1) => void;
  /** A review can ask for confirmation before crossing a repository boundary. */
  canMove?: (from: string, to: string) => boolean;
}) {
  const [actionsAnchor, setActionsAnchor] = useState<HTMLElement | null>(null);
  const items = useMemo(() => entries.map((e) => e.data), [entries]);
  const [localCollapsed, setLocalCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const collapsed = controlled ?? localCollapsed;
  const setCollapsed = onCollapsedChange ?? setLocalCollapsed;
  const [mode, setMode] = useState(() => loadDiffOptions().mode);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // A returning tab receives focus on its host. Keep it on the scroller so no block
  // scrolls into view or takes focus just because it was mounted.
  const shown = usePaneShown();
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const host = shown && onClose && scroll?.closest<HTMLElement>("[data-editor-focus]");
    if (!host || !scroll) return;
    const forward = () => scroll.focus({ preventScroll: true });
    host.addEventListener("focus", forward);
    if (document.activeElement === host) forward();
    return () => host.removeEventListener("focus", forward);
  }, [shown, onClose]);
  const { surfaceKey, fontZoom, indicator: zoomIndicator } = useDiffFontZoomSurface(rootRef);
  const [heights] = useState(() => new Map<string, number>());
  const prevZoomRef = useRef(fontZoom);
  useEffect(() => {
    if (prevZoomRef.current === fontZoom) return;
    prevZoomRef.current = fontZoom;
    heights.clear();
  }, [fontZoom, heights]);
  const [viewStates] = useState(() => new Map<string, DiffViewState>());
  const [entriesCache] = useState<DiffEntriesCache>(() => new Map());
  const [sidesCache] = useState<DiffSidesCache>(() => new Map());
  const keys = useMemo(() => entries.map((e) => e.key), [entries]);
  const lastKeys = useRef(keys);
  // Each diff's own key, hashing its texts: worked out once, not on every scroll frame.
  const diffKeys = useMemo(() => items.map((item) => diffInput(item).key), [items]);

  // Blocks that stay mounted when scrolled away: the one holding the keyboard focus, so typing still
  // reaches it, and with autosave off those with unsaved staged edits, which unmounting would save.
  const rangeExtractor = useCallback(
    (range: Range) => {
      const shown = new Set(defaultRangeExtractor(range));
      const active = document.activeElement;
      const slot = scrollRef.current?.contains(active) ? active?.closest<HTMLElement>("[data-index]") : null;
      if (slot) {
        const old = Number(slot.dataset.index);
        const index = lastKeys.current === keys ? old : keys.indexOf(lastKeys.current[old]!);
        if (index >= 0 && index < diffKeys.length) shown.add(index);
      }
      if (useProject.getState().settings?.files?.autoSave === false)
        diffKeys.forEach((key, index) => {
          if (ownedStagedDocument(combinedDiffDocumentOwner(tabKey, key))?.dirty) shown.add(index);
        });
      return [...shown].sort((a, b) => a - b);
    },
    [diffKeys, keys, tabKey],
  );
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => keys[index]!,
    estimateSize: () => ESTIMATE,
    overscan: 2,
    // A reveal can change which slots are mounted during a measurement batch.
    // Defer it until the observer has finished delivering the current sizes.
    useAnimationFrameWithResizeObserver: toolbarNavigation === "differences",
    rangeExtractor,
    // A view with no height (hidden behind a maximized tool window) makes the library render nothing,
    // skipping `rangeExtractor`: report at least 1 px so the focused and unsaved blocks stay mounted.
    observeElementRect: (instance, cb) =>
      observeElementRect(instance, (rect) => cb({ ...rect, height: Math.max(rect.height, 1) })),
    // While the view is hidden its blocks are 0 px tall: recording that would collapse every block onto
    // one offset and mount them all. Keep the last known size (or the estimate) instead.
    measureElement: (node, entry, instance) =>
      measureElement(node, entry, instance) ||
      instance.itemSizeCache.get(keys[instance.indexFromElement(node)]!) ||
      ESTIMATE,
    // A correction for a block above moves the view by its delta from wherever it is now: a `scrollTo`
    // (the library's offset plus the delta) can drop wheel scrolling still in flight in WebKit.
    scrollToFn: (offset, options, instance) => {
      if (options.adjustments)
        instance.scrollElement?.scrollBy({ top: options.adjustments, behavior: options.behavior });
      else elementScroll(offset, options, instance);
    },
  });
  // A block's real height is only known once its diff loads, up to thousands of lines past the
  // estimate. The view moves with every block above it that grows, scrolling up too (the library
  // skips that), or a reveal, Previous File and scrolling up land blocks early.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    item.end <= (instance.scrollOffset ?? 0);

  // A short last block may never reach the top. Keep the selected file until scrolled out of view.
  const active = useRef(reveal ?? keys[0]);
  // Near the end, scrollToIndex initially clamps to the estimated scroll height.
  // Its own reconciliation can finish before the revision contents arrive. Reapply
  // that alignment as the list grows, until the file reaches the top or the user moves.
  const revealing = useRef<{ key: string; index: number } | null>(null);
  const restoring = useRef<{ key: string; index: number; offset: number } | null>(null);
  const interruptReveal = () => {
    restoring.current = null;
    if (!revealing.current) return;
    revealing.current = null;
    virtualizer.cancelScroll();
  };
  useLayoutEffect(() => {
    const target = revealing.current;
    const scroll = scrollRef.current;
    if (!target || !scroll) return;
    const { index, key } = target;
    const item = virtualizer.getVirtualItems().find((i) => i.index === index);
    if (keys[index] !== key || (item && Math.abs(item.start - scroll.scrollTop) <= 1)) {
      revealing.current = null;
      return;
    }
    const offset = virtualizer.getOffsetForIndex(index, "start")?.[0];
    if (offset !== undefined && Math.abs(scroll.scrollTop - offset) > 1)
      virtualizer.scrollToIndex(index, { align: "start" });
  });
  const activate = useCallback(
    (key: string) => {
      if (active.current === key) return;
      active.current = key;
      onActiveChange?.(key);
    },
    [onActiveChange],
  );
  const top = () => virtualizer.getVirtualItemForOffset(scrollRef.current?.scrollTop ?? 0)?.index ?? 0;
  const current = () => {
    const index = active.current == null ? -1 : keys.indexOf(active.current);
    return index < 0 ? top() : index;
  };
  // A refresh can insert or remove files above a scrolled review. Keep the active
  // file at the same pixel, or pick its closest surviving neighbour.
  const position = useRef<{ key: string; offset: number } | null>(null);
  const rememberPosition = () => {
    if (toolbarNavigation !== "differences") return;
    const item = virtualizer.getVirtualItems().find((v) => v.key === active.current);
    if (item) position.current = { key: keys[item.index]!, offset: (scrollRef.current?.scrollTop ?? 0) - item.start };
  };
  useLayoutEffect(() => {
    const old = lastKeys.current;
    lastKeys.current = keys;
    const saved = position.current;
    if (old !== keys && saved && keys.length && saved.key === active.current) {
      const oldIndex = old.indexOf(saved.key);
      let index = keys.indexOf(saved.key);
      const removed = index < 0;
      if (removed) {
        const next = new Map(keys.map((key, i) => [key, i]));
        for (let d = 1; d < old.length && index < 0; d++)
          index = next.get(old[oldIndex + d]!) ?? next.get(old[oldIndex - d]!) ?? -1;
        index = Math.max(0, index);
        activate(keys[index]!);
      }
      if (removed || oldIndex !== index) {
        interruptReveal();
        virtualizer.cancelScroll();
        restoring.current = { key: keys[index]!, index, offset: removed ? 0 : saved.offset };
      }
    }
    // Newly inserted slots initially use ESTIMATE. Measurements and the restored
    // Viewed folds arrive in later renders, sometimes after WebKit resumes a window.
    const target = restoring.current;
    if (target) {
      const item = virtualizer.measurementsCache[target.index];
      const scroll = scrollRef.current;
      if (!item || item.key !== target.key || active.current !== target.key) restoring.current = null;
      else if (scroll) {
        const top = item.start + Math.min(target.offset, item.size - 1);
        if (Math.abs(scroll.scrollTop - top) > 1) scroll.scrollTop = top;
        position.current = target;
        return;
      }
    }
    rememberPosition();
  });
  const [target, setTarget] = useState<Destination | null>(() =>
    active.current == null ? null : { key: active.current, move: "first", focus: false },
  );
  const consumed = useRef<Destination | null>(null);
  const stop = useRef(() => {});
  useEffect(() => () => stop.current(), []);
  const scroll = useCallback<BlockNavigation["scroll"]>(
    (view, pos) => {
      const scroller = scrollRef.current;
      if (!scroller) return;
      // Once mounted, CodeMirror owns the final position, even as the virtualizer measures the file.
      virtualizer.cancelScroll();
      stop.current();
      stop.current = smoothScrollIntoView(view, pos, { scroller, smooth: false });
    },
    [virtualizer],
  );
  const take = useCallback(() => {
    if (!target || consumed.current === target) return;
    consumed.current = target;
    if (target.focus && document.activeElement !== scrollRef.current) return;
    return target;
  }, [target]);
  const scrollTo = useCallback(
    (key: string, edge?: "first" | "last" | number) => {
      restoring.current = null;
      const index = keys.indexOf(key);
      if (index < 0) return;
      stop.current();
      activate(key);
      if (typeof edge === "number") {
        revealing.current = null;
        virtualizer.cancelScroll();
        restoring.current = { key, index, offset: edge };
        setTarget(null);
        virtualizer.scrollToIndex(index, { align: "start" });
        return;
      }
      revealing.current = edge ? null : { index, key };
      if (edge) scrollRef.current?.focus({ preventScroll: true });
      setTarget(edge ? { key, move: edge, focus: true } : null);
      virtualizer.scrollToIndex(index, { align: "start" });
    },
    [activate, keys, virtualizer],
  );
  const adjacentHeader = (dir: 1 | -1) => {
    const key = keys[current() + dir];
    if (key != null) scrollTo(key);
  };
  const file = useCallback(
    (index: number, dir: 1 | -1) => {
      for (let i = index + dir; i >= 0 && i < keys.length; i += dir) {
        const key = keys[i]!;
        if (collapsed.has(key)) continue;
        const from = keys[index];
        if (from && canMove && !canMove(from, key)) return;
        return scrollTo(key, dir === 1 ? "first" : "last");
      }
      onBoundary?.(dir);
    },
    [keys, collapsed, scrollTo, onBoundary, canMove],
  );
  const step = (dir: 1 | -1) => {
    interruptReveal();
    const index = current();
    const key = keys[index];
    if (key == null || collapsed.has(key)) return file(index, dir);
    scrollRef.current?.focus({ preventScroll: true });
    setTarget({ key, move: dir, focus: true });
  };
  useImperativeHandle(handle, () => ({ reveal: scrollTo, step, position: () => position.current }));

  // Open at the file the diff was asked for.
  useLayoutEffect(() => {
    if (reveal && keys.includes(reveal)) virtualizer.scrollToIndex(keys.indexOf(reveal), { align: "start" });
    // Once per view: later revisits keep their scroll position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const setViewer = (next: "split" | "unified") => {
    setMode(next);
    saveDiffOptions({ ...loadDiffOptions(), mode: next });
  };
  const toggle = useCallback(
    (key: string) => {
      const next = new Set(collapsed);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      setCollapsed(next);
    },
    [collapsed, setCollapsed],
  );
  const allCollapsed = items.length > 0 && keys.every((key) => collapsed.has(key));

  // A tab initially focuses the scroller. Focusing a pane replaces this navigator with its own.
  const nav = useRef<DiffNavigator>({
    next: () => {},
    prev: () => {},
    file: () => {},
    jumpToSource: () => {},
    showSettings: () => {},
    applyChange: () => false,
    focusOpposite: () => false,
    close: () => false,
    swapSides: () => false,
    showInExternalTool: () => false,
  });
  useLayoutEffect(() => {
    nav.current.next = () => step(1);
    nav.current.prev = () => step(-1);
    nav.current.file = (dir) => file(current(), dir);
    nav.current.close = () => {
      onClose?.();
      return !!onClose;
    };
  });
  const blur = () => {
    if (focusedDiffNavigator() !== nav.current) return;
    setFocusedDiffNavigator(null);
    setContext("diffEditorFocus", false);
  };
  useEffect(() => blur, []);

  const scroller = (
    <div
      ref={scrollRef}
      className={styles.scroll}
      tabIndex={-1}
      data-combined-scroll
      onWheelCapture={interruptReveal}
      onPointerDownCapture={interruptReveal}
      onKeyDownCapture={interruptReveal}
      onFocusCapture={(e) => {
        setFocusedDiffNavigator(nav.current);
        setContext("diffEditorFocus", true);
        const slot = e.target.closest<HTMLElement>("[data-index]");
        const key = slot && keys[Number(slot.dataset.index)];
        if (key != null) activate(key);
        rememberPosition();
      }}
      onBlurCapture={blur}
      onScroll={(e) => {
        if (revealing.current || restoring.current) return;
        rememberPosition();
        const { scrollTop, clientHeight } = e.currentTarget;
        const selected = virtualizer.getVirtualItems().find((item) => item.key === active.current);
        if (selected && selected.end > scrollTop && selected.start < scrollTop + clientHeight) return;
        const key = keys[top()];
        if (key != null) activate(key);
      }}
    >
      {items.length ? (
        <div className={styles.blocks} style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map(({ index, key, start }) => (
            <div
              // Keyed by diff alone: switching the layout keeps each block's diff and its documents.
              key={key}
              ref={virtualizer.measureElement}
              data-index={index}
              className={styles.slot}
              // `top`, not a transform: a sticky header inside a transformed box sticks off by the transform.
              style={{ top: start }}
            >
              <Block
                entry={entries[index]!}
                index={index}
                items={items}
                collapsed={collapsed.has(keys[index]!)}
                onToggle={toggle}
                mode={mode}
                tabKey={tabKey}
                onClose={onClose}
                heights={heights}
                viewStates={viewStates}
                entriesCache={entriesCache}
                sidesCache={sidesCache}
                headerEnd={headerEnd}
                take={!collapsed.has(keys[index]!) && target?.key === key ? take : noRequest}
                onFile={file}
                scroll={scroll}
              />
            </div>
          ))}
        </div>
      ) : (
        <div className={clsx(styles.placeholder, styles.empty)}>{empty}</div>
      )}
    </div>
  );

  return (
    <DiffFontZoomProvider surfaceKey={surfaceKey} ownedByParent>
      <div
        ref={rootRef}
        className={styles.root}
        onFocusCapture={
          toolbarNavigation === "differences"
            ? (e) => {
                if (!e.currentTarget.contains(e.target) || scrollRef.current?.contains(e.target)) return;
                setFocusedDiffNavigator(nav.current);
                setContext("diffEditorFocus", true);
              }
            : undefined
        }
        onBlurCapture={toolbarNavigation === "differences" ? blur : undefined}
        onKeyDown={(e) => {
          if (!onClose || e.defaultPrevented || !plainEscape(e) || isPopupOpen()) return;
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }}
      >
        <div
          className={clsx(styles.toolbar, phoneActions && styles.phoneToolbar)}
          role="toolbar"
          aria-label={tx("Combined Changes Diff")}
        >
          {toolbarStart}
          {toolbarStart && !phoneActions && <span className={styles.sep} />}
          {toolbarNavigation === "differences" ? (
            <>
              <IconButton
                icon="arrow-up"
                title="Previous Difference"
                shortcut={shortcutLabel("diff.prevDifference")}
                size="small"
                onClick={() => step(-1)}
              />
              <IconButton
                icon="arrow-down"
                title="Next Difference"
                shortcut={shortcutLabel("diff.nextDifference")}
                size="small"
                onClick={() => step(1)}
              />
            </>
          ) : (
            (!phoneActions || items.length > 1) && (
              <>
                <IconButton icon="arrow-up" title="Previous File" size="small" onClick={() => adjacentHeader(-1)} />
                <IconButton icon="arrow-down" title="Next File" size="small" onClick={() => adjacentHeader(1)} />
              </>
            )
          )}
          {phoneActions ? (
            <>
              <IconButton
                icon="more"
                title="More Actions"
                aria-haspopup="menu"
                aria-expanded={!!actionsAnchor}
                size="small"
                onClick={(e) => setActionsAnchor(actionsAnchor ? null : e.currentTarget)}
              />
              {actionsAnchor && (
                <Menu
                  open
                  anchor={actionsAnchor}
                  onClose={() => setActionsAnchor(null)}
                  items={[
                    {
                      label: allCollapsed ? "Expand All Files" : "Collapse All Files",
                      icon: allCollapsed ? "expand-all" : "collapse-all",
                      run: () => setCollapsed(allCollapsed ? new Set() : new Set(keys)),
                    },
                    {
                      label: "Side-by-side Viewer",
                      checked: mode === "split",
                      run: () => setViewer("split"),
                    },
                    {
                      label: "Unified Viewer",
                      checked: mode === "unified",
                      run: () => setViewer("unified"),
                    },
                    { kind: "separator" },
                    ...phoneActions,
                  ]}
                />
              )}
            </>
          ) : (
            <>
              <IconButton
                icon={allCollapsed ? "expand-all" : "collapse-all"}
                title={allCollapsed ? "Expand All Files" : "Collapse All Files"}
                size="small"
                onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(keys))}
              />
              <span className={styles.sep} />
              <IconButton
                icon="diff-side-by-side"
                title="Side-by-side Viewer"
                size="small"
                pressed={mode === "split"}
                onClick={() => setViewer("split")}
              />
              <IconButton
                icon="diff-unified"
                title="Unified Viewer"
                size="small"
                pressed={mode === "unified"}
                onClick={() => setViewer("unified")}
              />
              {!files && <span className={styles.count}>{fileCount(items.length)}</span>}
              <span className={styles.grow} />
              {toolbarEnd}
              {onSeparateTabs && (
                <IconButton
                  icon="editor-only"
                  title="Show Files in Separate Diff Tabs"
                  size="small"
                  onClick={() => onSeparateTabs(Math.max(0, current()))}
                />
              )}
            </>
          )}
        </div>
        {files ? (
          <SplitGroup orientation="horizontal" storageKey={files.storageKey} className={styles.split}>
            <SplitPanel
              id="combined-files"
              defaultSize={240}
              minSize={160}
              maxSize="50%"
              className={styles.files}
              style={CLIP}
            >
              {files.content}
            </SplitPanel>
            <SplitHandle aria-label={files.label} />
            <SplitPanel id="combined-diffs" minSize={240} className={styles.diffs} style={CLIP}>
              {scroller}
            </SplitPanel>
          </SplitGroup>
        ) : (
          scroller
        )}
        <DiffFontZoomIndicator indicator={zoomIndicator} />
      </div>
    </DiffFontZoomProvider>
  );
}
