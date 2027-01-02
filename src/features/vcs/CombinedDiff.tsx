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
  type FocusEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import {
  defaultRangeExtractor,
  elementScroll,
  measureElement,
  observeElementRect,
  useVirtualizer,
  type Range,
  type Virtualizer,
} from "@tanstack/react-virtual";
import clsx from "clsx";
import { nearestMark, scrollbarThumb } from "@/editor/core/cm/lanes";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { relativeDir, useProject } from "@/platform/project";
import { IconButton, Menu, type MenuItem, SplitGroup, SplitHandle, SplitPanel, T, isPopupOpen } from "@/ui";
import { ChangedFileIcon } from "@/ui/ChangedFileIcon";
import { lockScrollbarCursor } from "@/ui/dragCursor";
import { scrollNow } from "@/ui/Scrollbar";
import { editorService, usePaneShown, type EditorInput } from "@/workbench/contributions";
import {
  clearCombinedDiffFile,
  combinedDiffDocumentOwner,
  setAllInOneDiff,
  setCombinedDiffFile,
  type CombinedDiffData,
} from "./allInOneDiff";
import type { DiffKind } from "./cm";
import {
  ResolvedDiffEditor,
  plainEscape,
  type DiffBlockChunk,
  type DiffBlockHandle,
  type DiffSidesCache,
  type DiffViewState,
} from "./DiffEditor";
import { DiffFontZoomIndicator, DiffFontZoomProvider, useDiffFontZoomSurface } from "./diffFontZoom";
import { diffInput, hasGitlink, openDiff, sideFile, takeOpenedCombined, withChain, type DiffData } from "./diffInput";
import { combinedDiffToolbars } from "./diffViewerProviders";
import { focusedDiffNavigator, setFocusedDiffNavigator, type DiffNavigator } from "./diffNavigator";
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

const STRIPE_COLOR: Record<DiffKind, string> = {
  modified: "var(--diff-modified-stripe)",
  inserted: "var(--diff-inserted-stripe)",
  deleted: "var(--diff-deleted-stripe)",
};

const blockDiffKind = (item: DiffData): DiffKind => {
  const kind = blockKind(item);
  return kind === "added" ? "inserted" : kind;
};

const MAX_OVERVIEW_MARKS = 4000;
const DEFAULT_HEADER_HEIGHT = 42;
const DEFAULT_SLOT_GAP = 10;

interface PendingJump {
  key: string;
  target: "first" | "last" | number;
  focus: boolean;
  /** When stepping Next / Previous Difference across blocks, keep scanning past 0-chunk files. */
  advanceOnEmpty?: 1 | -1;
}

function sameChunks(a: readonly DiffBlockChunk[] | undefined, b: readonly DiffBlockChunk[]): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.index !== y.index ||
      x.kind !== y.kind ||
      x.posB !== y.posB ||
      Math.abs(x.fromRatio - y.fromRatio) > 1e-4 ||
      Math.abs(x.toRatio - y.toRatio) > 1e-4
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Shared viewport overview lane and vertical scrollbar for `CombinedDiffView`: maps every file's
 * diff chunks proportionally onto the scroller track (matching `OverviewLane` in `cm/lanes.ts`)
 * so change marks stay visible while scrolling and clicking a mark jumps straight to that change.
 */
function CombinedDiffOverview({
  scrollRef,
  blocksRef,
  entries,
  diffKeys,
  collapsed,
  mode,
  virtualizer,
  chunksCache,
  readyCache,
  opaqueCache,
  redrawRef,
  onJump,
  onUserScroll,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  blocksRef: RefObject<HTMLDivElement | null>;
  entries: readonly CombinedDiffItem[];
  diffKeys: readonly string[];
  collapsed: ReadonlySet<string>;
  mode: "split" | "unified";
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  chunksCache: RefObject<Map<string, readonly DiffBlockChunk[]>>;
  readyCache: RefObject<Set<string>>;
  opaqueCache: RefObject<Set<string>>;
  redrawRef: RefObject<(() => void) | null>;
  onJump: (key: string, chunkIndex: number | null) => void;
  onUserScroll: () => void;
}) {
  const laneRef = useRef<HTMLDivElement>(null);
  const marksRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const lastKeyRef = useRef("");
  const lastThumbHeightRef = useRef(-1);
  const scrollSizeRef = useRef<{ scrollHeight: number; clientHeight: number } | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    grabOffset: number;
    unlock: () => void;
  } | null>(null);
  const propsRef = useRef({ entries, diffKeys, collapsed, mode, virtualizer, onJump, onUserScroll });
  useLayoutEffect(() => {
    propsRef.current = { entries, diffKeys, collapsed, mode, virtualizer, onJump, onUserScroll };
  });

  const updateThumb = useCallback(() => {
    const scrollEl = scrollRef.current;
    const thumbEl = thumbRef.current;
    if (!scrollEl || !thumbEl) return;
    // Reading the scroller's size forces a layout when a previous frame's DOM writes are still
    // pending. The size only changes when drawMarks (ResizeObserver/content changes) refreshes
    // this cache; scroll events only need scrollTop, which does not read layout.
    const size = scrollSizeRef.current;
    const thumb = scrollbarThumb(
      scrollEl.scrollTop,
      size?.scrollHeight ?? scrollEl.scrollHeight,
      size?.clientHeight ?? scrollEl.clientHeight,
    );
    thumbEl.style.display = thumb ? "" : "none";
    if (!thumb) return;
    thumbEl.style.transform = `translateY(${thumb.top}px)`;
    const height = thumb.bottom - thumb.top;
    if (height !== lastThumbHeightRef.current) {
      lastThumbHeightRef.current = height;
      thumbEl.style.height = `${height}px`;
    }
  }, [scrollRef]);

  const drawMarks = useCallback(() => {
    const scrollEl = scrollRef.current;
    const marksEl = marksRef.current;
    if (!scrollEl || !marksEl) return;
    const {
      entries: list,
      diffKeys: contentKeys,
      collapsed: collapsedSet,
      mode: layoutMode,
      virtualizer: virt,
    } = propsRef.current;
    const laneHeight = scrollEl.clientHeight;
    const padTop = blocksRef.current?.offsetTop ?? 0;
    const totalSize = virt.getTotalSize();
    const scrollHeight = scrollEl.scrollHeight;
    const totalHeight = Math.max(scrollHeight, padTop + totalSize, 1);
    scrollSizeRef.current = { scrollHeight, clientHeight: laneHeight };
    const fits = laneHeight > 0 && totalHeight <= laneHeight + 1;
    const scale = fits || laneHeight <= 0 ? 1 : laneHeight / totalHeight;
    const unit = fits ? "px" : "%";
    const toPos = (y: number) => (fits ? Math.floor(y) : +((y / totalHeight) * 100).toFixed(3));
    const toSize = (h: number) => (fits ? Math.round(h) : +((h / totalHeight) * 100).toFixed(3));

    const sampleHeader = scrollEl.querySelector<HTMLElement>("[data-combined-header]");
    const rawHeaderH = sampleHeader?.offsetHeight || DEFAULT_HEADER_HEIGHT;
    const defaultHeaderH = rawHeaderH > DEFAULT_HEADER_HEIGHT * 2 ? DEFAULT_HEADER_HEIGHT : rawHeaderH;
    const sampleBody = scrollEl.querySelector<HTMLElement>("[data-combined-body]:not([hidden])");
    const sampleEditor = sampleBody?.querySelector<HTMLElement>(".cm-mergeView, .cm-editor");
    const defaultLabelsH =
      sampleBody && sampleEditor
        ? Math.max(0, Math.round(sampleEditor.getBoundingClientRect().top - sampleBody.getBoundingClientRect().top))
        : 0;

    type Row = { top: number; height: number; kind: DiffKind; key: string; chunkIndex: number | null; title: string };
    const rows = new Map<string, Row>();
    const addMark = (y0: number, y1: number, kind: DiffKind, key: string, chunkIndex: number | null, title: string) => {
      if (rows.size >= MAX_OVERVIEW_MARKS) return;
      const clamped0 = Math.max(0, Math.min(totalHeight, y0));
      const clamped1 = Math.max(clamped0, Math.min(totalHeight, y1));
      const px = Math.floor(clamped0 * scale);
      const top = toPos(clamped0);
      const height = toSize(clamped1 - clamped0);
      const rowKey = `${px}:${kind}`;
      const prev = rows.get(rowKey);
      if (!prev || height > prev.height) {
        rows.set(rowKey, {
          top: prev?.top ?? top,
          height: Math.max(height, prev?.height ?? 0),
          kind,
          key: prev?.key ?? key,
          chunkIndex: prev ? prev.chunkIndex : chunkIndex,
          title: prev?.title ?? title,
        });
      }
    };

    const measurements = virt.measurementsCache;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      const m = measurements[i];
      const start = m ? m.start : i * ESTIMATE;
      const size = m ? m.size : ESTIMATE;
      const slotTop = padTop + start;
      const cacheKey = `${layoutMode}\0${contentKeys[i] ?? entry.key}`;
      const isReady = readyCache.current.has(cacheKey);
      const isOpaque = opaqueCache.current.has(cacheKey);
      const chunks = chunksCache.current.get(cacheKey);
      const title = baseName(entry.data.path);

      if (collapsedSet.has(entry.key)) {
        if (isReady && !isOpaque && (!chunks || chunks.length === 0)) continue;
        const kind = chunks?.[0]?.kind ?? blockDiffKind(entry.data);
        const y = slotTop + Math.min(size / 2, defaultHeaderH / 2);
        addMark(y, y, kind, entry.key, null, title);
        continue;
      }

      if (isReady && !isOpaque) {
        if (!chunks || chunks.length === 0) continue;
        const bodyTop = slotTop + defaultHeaderH + defaultLabelsH;
        const bodyH = Math.max(1, size - DEFAULT_SLOT_GAP - defaultHeaderH - defaultLabelsH);
        for (const c of chunks) {
          addMark(bodyTop + c.fromRatio * bodyH, bodyTop + c.toRatio * bodyH, c.kind, entry.key, c.index, title);
        }
      } else {
        const y0 = slotTop + defaultHeaderH;
        const y1 = Math.max(y0, slotTop + size - DEFAULT_SLOT_GAP);
        addMark(y0, y1, blockDiffKind(entry.data), entry.key, null, title);
      }
    }

    const listRows = [...rows.values()];
    const renderKey =
      listRows.map((r) => `${r.top},${r.height},${r.kind},${r.key},${r.chunkIndex}`).join("|") +
      `#${unit}${laneHeight}:${totalHeight}`;
    if (renderKey !== lastKeyRef.current) {
      lastKeyRef.current = renderKey;
      const frag = document.createDocumentFragment();
      for (const r of listRows) {
        const el = document.createElement("div");
        el.className = styles.overviewMark ?? "";
        el.dataset.overviewMark = "";
        el.dataset.kind = r.kind;
        el.dataset.key = r.key;
        el.dataset.chunk = r.chunkIndex === null ? "" : String(r.chunkIndex);
        el.style.top = `clamp(0px, ${r.top}${unit}, calc(100% - 2px))`;
        el.style.height = `${r.height}${unit}`;
        el.style.background = STRIPE_COLOR[r.kind];
        el.title = r.title;
        frag.appendChild(el);
      }
      marksEl.replaceChildren(frag);
    }
    updateThumb();
  }, [scrollRef, blocksRef, chunksCache, readyCache, opaqueCache, updateThumb]);

  const drawFrameRef = useRef(0);
  const scheduleDraw = useCallback(() => {
    if (drawFrameRef.current) return;
    drawFrameRef.current = requestAnimationFrame(() => {
      drawFrameRef.current = 0;
      drawMarks();
    });
  }, [drawMarks]);
  const cancelDraw = useCallback(() => {
    if (drawFrameRef.current) {
      cancelAnimationFrame(drawFrameRef.current);
      drawFrameRef.current = 0;
    }
  }, []);

  const endDrag = useCallback(() => {
    const cur = dragRef.current;
    if (!cur) return;
    dragRef.current = null;
    cur.unlock();
    delete thumbRef.current?.dataset.dragging;
    const lane = laneRef.current;
    if (lane?.hasPointerCapture(cur.pointerId)) lane.releasePointerCapture(cur.pointerId);
  }, []);

  useLayoutEffect(() => {
    redrawRef.current = scheduleDraw;
    drawMarks();
    return () => {
      if (redrawRef.current === scheduleDraw) redrawRef.current = null;
      cancelDraw();
    };
  }, [redrawRef, scheduleDraw, cancelDraw, drawMarks, entries, collapsed, mode]);

  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const onScroll = () => updateThumb();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    const observer = new ResizeObserver(() => scheduleDraw());
    observer.observe(scrollEl);
    if (blocksRef.current) observer.observe(blocksRef.current);
    window.addEventListener("blur", endDrag);
    return () => {
      endDrag();
      window.removeEventListener("blur", endDrag);
      scrollEl.removeEventListener("scroll", onScroll);
      observer.disconnect();
      cancelDraw();
    };
  }, [scrollRef, blocksRef, updateThumb, scheduleDraw, cancelDraw, endDrag]);

  return (
    <div
      ref={laneRef}
      className={styles.overview}
      data-combined-overview=""
      aria-hidden="true"
      onPointerDown={(e) => {
        if (e.button !== 0 || dragRef.current) return;
        const scrollEl = scrollRef.current;
        const laneEl = laneRef.current;
        const marksEl = marksRef.current;
        if (!scrollEl || !laneEl || !marksEl) return;
        const laneRect = laneEl.getBoundingClientRect();
        const thumb = scrollbarThumb(scrollEl.scrollTop, scrollEl.scrollHeight, scrollEl.clientHeight);

        // Right 10px track: dedicated vertical scrollbar drag / page, matching `cm/lanes.ts`.
        if (e.clientX >= laneRect.left + 6) {
          e.preventDefault();
          if (!thumb) return;
          const y = e.clientY - laneRect.top;
          if (y >= thumb.top && y <= thumb.bottom) {
            laneEl.setPointerCapture(e.pointerId);
            dragRef.current = {
              pointerId: e.pointerId,
              grabOffset: y - thumb.top,
              unlock: lockScrollbarCursor(),
            };
            if (thumbRef.current) thumbRef.current.dataset.dragging = "";
            propsRef.current.onUserScroll();
          } else if (y < thumb.top) {
            propsRef.current.onUserScroll();
            scrollNow(scrollEl, scrollEl.scrollTop - scrollEl.clientHeight);
          } else {
            propsRef.current.onUserScroll();
            scrollNow(scrollEl, scrollEl.scrollTop + scrollEl.clientHeight);
          }
          return;
        }

        // Left 6px error stripe: click nearest change mark to jump straight to that change.
        const marks = [...marksEl.querySelectorAll<HTMLElement>("[data-overview-mark]")].map((el) => {
          const r = el.getBoundingClientRect();
          const rawChunk = el.dataset.chunk;
          return {
            top: r.top,
            bottom: r.bottom,
            key: el.dataset.key ?? "",
            chunkIndex: rawChunk ? Number(rawChunk) : null,
          };
        });
        const hit = nearestMark(marks, e.clientY);
        e.preventDefault();
        if (hit && hit.key) {
          propsRef.current.onJump(hit.key, hit.chunkIndex);
          return;
        }
        if (!thumb) return;
        const y = e.clientY - laneRect.top;
        propsRef.current.onUserScroll();
        if (y < thumb.top) scrollNow(scrollEl, scrollEl.scrollTop - scrollEl.clientHeight);
        else if (y > thumb.bottom) scrollNow(scrollEl, scrollEl.scrollTop + scrollEl.clientHeight);
      }}
      onPointerMove={(e) => {
        const cur = dragRef.current;
        const scrollEl = scrollRef.current;
        const laneEl = laneRef.current;
        if (!cur || cur.pointerId !== e.pointerId || !scrollEl || !laneEl) return;
        const travel = scrollEl.scrollHeight - scrollEl.clientHeight;
        if (travel <= 0) return;
        // Re-read live scrollHeight & thumb size each move so virtualized blocks expanding
        // mid-drag never leave the thumb stuck short of the bottom.
        const liveThumb = scrollbarThumb(scrollEl.scrollTop, scrollEl.scrollHeight, scrollEl.clientHeight);
        const thumbHeight = liveThumb ? liveThumb.bottom - liveThumb.top : 32;
        const track = Math.max(1, scrollEl.clientHeight - thumbHeight);
        const y = e.clientY - laneEl.getBoundingClientRect().top;
        const ratio = Math.min(1, Math.max(0, (y - cur.grabOffset) / track));
        scrollNow(scrollEl, ratio * travel);
      }}
      onPointerUp={(e) => {
        if (dragRef.current?.pointerId === e.pointerId) endDrag();
      }}
      onLostPointerCapture={(e) => {
        if (dragRef.current?.pointerId === e.pointerId) endDrag();
      }}
    >
      <div ref={marksRef} className={styles.overviewMarks} />
      <div ref={thumbRef} className={styles.overviewThumb} data-overview-thumb="" />
    </div>
  );
}

const NONE_FOLDED: ReadonlySet<string> = new Set();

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

export interface CombinedDiffHandle {
  /** Scrolls the view to the block of an item. */
  reveal(key: string): void;
  /** The text on the right of an item's diff: `null` when it has none, `undefined` while it isn't shown. */
  shownText(key: string): string | null | undefined;
}

// Memoized: selecting a file elsewhere (a file list beside the view) mustn't render every diff again.
const Block = memo(function Block({
  entry,
  diffKey,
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
  fitScroller,
  onBlockHandle,
  onChunksChange,
  onStepDifference,
  onStepFile,
  onBlockFocus,
  fileActions,
}: {
  entry: CombinedDiffItem;
  diffKey: string;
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
  fitScroller: RefObject<HTMLDivElement | null>;
  onBlockHandle: (key: string, handle: DiffBlockHandle | null) => void;
  onChunksChange: (
    key: string,
    diffKey: string,
    mode: "split" | "unified",
    chunks: readonly DiffBlockChunk[],
    ready: boolean,
    opaque?: boolean,
  ) => void;
  onStepDifference: (dir: 1 | -1) => void;
  onStepFile: (dir: 1 | -1) => void;
  onBlockFocus: (key: string) => void;
  fileActions?: (key: string) => ReactNode;
}) {
  const item = entry.data;
  // A block mounted collapsed creates its diff once expanded.
  const [loaded, setLoaded] = useState(!collapsed);
  if (!collapsed && !loaded) setLoaded(true);
  const request = useMemo(() => ({ ...item, mode }), [item, mode]);
  const input = useMemo(() => diffInput(request), [request]);
  const diff = useGitDiffEntries(request, entriesCache);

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
  const jumpPath = sideFile(item.right, item.path);
  const handleBlock = useCallback(
    (h: DiffBlockHandle | null) => onBlockHandle(entry.key, h),
    [onBlockHandle, entry.key],
  );
  const handleChunks = useCallback(
    (chunks: readonly DiffBlockChunk[], ready: boolean, opaque?: boolean) =>
      onChunksChange(entry.key, diffKey, mode, chunks, ready, opaque),
    [onChunksChange, entry.key, diffKey, mode],
  );
  const actions = fileActions?.(entry.key);
  return (
    <section
      className={styles.block}
      data-combined-block={item.path}
      data-collapsed={collapsed || undefined}
      aria-label={name}
    >
      <div className={clsx(styles.header, actions && styles.withActions)} data-combined-header="">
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
        {!diff.loading && !gitlink && !statusDir && jumpPath && (
          <IconButton
            icon="edit"
            title="Jump to Source"
            size="small"
            onClick={() => void editorService().openFile(jumpPath, { focus: true })}
          />
        )}
        <span className={styles.sep} aria-hidden="true" />
        <div className={styles.file} title={`${item.path}\n${tx(KIND_LABEL[kind])}`}>
          <ChangedFileIcon path={kind === "deleted" ? null : item.path} name={name} />
          <span className={styles.name} style={{ color: KIND_COLOR[kind] }}>
            {name}
          </span>
          {gitlink && <span className={styles.dir}>{tx("Submodule")}</span>}
          {dir && <span className={styles.dir}>{dir}</span>}
        </div>
        {actions && <div className={styles.fileActions}>{actions}</div>}
      </div>
      {/* Collapsing hides the diff instead of unmounting it, so expanding it doesn't load it again.
          A block scrolled away does unmount: its unsaved working-tree edits stay open in their
          document (saved first with autosave on). Unmounting saves staged edits to the index, so
          with autosave off a block holding some stays mounted (`rangeExtractor`). */}
      {loaded && (
        <div
          ref={bodyRef}
          className={styles.body}
          data-combined-body=""
          hidden={collapsed}
          style={hold ? { minHeight: hold } : undefined}
          onFocusCapture={() => onBlockFocus(entry.key)}
        >
          <ResolvedDiffEditor
            diff={diff}
            input={input}
            documentOwner={combinedDiffDocumentOwner(tabKey, input.key)}
            onClose={onClose}
            viewState={viewState}
            sidesCache={sidesCache}
            fitScroller={fitScroller}
            onBlockHandle={handleBlock}
            onChunksChange={handleChunks}
            onStepDifference={onStepDifference}
            onStepFile={onStepFile}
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
  // Publishes the active file, for the tree the diffs were opened from.
  const activeFile = useRef<string | null>(null);
  const onActiveFile = useCallback(
    (diff: string) => {
      activeFile.current = diff;
      setCombinedDiffFile(input.key, diff, activeFile);
    },
    [input.key],
  );
  useEffect(() => {
    if (activeFile.current) setCombinedDiffFile(input.key, activeFile.current, activeFile);
    return () => clearCombinedDiffFile(input.key, activeFile);
  }, [input.key]);
  // A partially staged file is listed twice (staged and unstaged), so blocks go by diff, not path.
  const entries = useMemo(() => data.items.map((item) => ({ key: diffInput(item).key, data: item })), [data.items]);
  // The diff opened (`revealKey`) picks the staged or the unstaged block of a partially staged file.
  const reveal =
    entries.find((e) => e.key === data.revealKey)?.key ??
    (data.reveal ? entries.find((e) => e.data.path === data.reveal)?.key : undefined);
  // Opening another file of this change (or the same one again) reuses the tab.
  const view = useRef<CombinedDiffHandle>(null);
  useEffect(() => {
    if (takeOpenedCombined(data) && reveal) view.current?.reveal(reveal);
  }, [data, reveal]);
  const extraToolbars = combinedDiffToolbars();
  return (
    <CombinedDiffView
      items={entries}
      tabKey={input.key}
      onActiveFile={onActiveFile}
      reveal={reveal}
      handle={view}
      onClose={close}
      onSeparateTabs={(at) => {
        // Back to one diff per file, at the active file.
        setAllInOneDiff(false);
        void openDiff(withChain(data.items, at)).then(close);
      }}
      toolbarEnd={
        extraToolbars.length ? (
          <>
            {extraToolbars.map(({ id, Toolbar }) => (
              <Toolbar key={id} items={data.items} />
            ))}
          </>
        ) : undefined
      }
    />
  );
}

/**
 * Every file of `items` in one scrolling view, with its toolbar. `tabKey` owns the working
 * documents its diffs edit; `onSeparateTabs` (given the active index) offers one tab per file.
 * A view with a list of its files (`files`, beside the diffs) shares the toolbar: its controls
 * go before (`toolbarStart`) and after (`toolbarEnd`) the diff's.
 */
export function CombinedDiffView({
  items: entries,
  tabKey,
  onActiveFile,
  reveal,
  handle,
  empty = NO_CHANGES,
  onClose,
  onSeparateTabs,
  toolbarStart,
  toolbarEnd,
  fileActions,
  folded = NONE_FOLDED,
  phoneActions,
  files,
}: {
  items: readonly CombinedDiffItem[];
  tabKey: string;
  /** Called with the key of the item opened, navigated to or focused, not of one scrolled to. Stable. */
  onActiveFile?: (key: string) => void;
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
  /** What stands at the end of an item's header. Stable while nothing in it changes: a new one renders every block. */
  fileActions?: (key: string) => ReactNode;
  /** Items the host folds: one that joins is collapsed, one that leaves is expanded. */
  folded?: ReadonlySet<string>;
  /** On a phone, merge review actions and viewer options into one overflow menu. */
  phoneActions?: MenuItem[];
  files?: { content: ReactNode; label: string; storageKey: string };
}) {
  const [actionsAnchor, setActionsAnchor] = useState<HTMLElement | null>(null);
  const items = useMemo(() => entries.map((e) => e.data), [entries]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(folded);
  const [lastFolded, setLastFolded] = useState(folded);
  if (folded !== lastFolded) {
    setLastFolded(folded);
    setCollapsed(
      new Set([
        ...[...collapsed].filter((key) => folded.has(key) || !lastFolded.has(key)),
        ...[...folded].filter((key) => !lastFolded.has(key)),
      ]),
    );
  }
  const [mode, setMode] = useState(() => loadDiffOptions().mode);
  const rootRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const scrollWrapRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const blocksRef = useRef<HTMLDivElement>(null);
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
  const blockHandles = useRef(new Map<string, DiffBlockHandle>());
  const chunksCache = useRef(new Map<string, readonly DiffBlockChunk[]>());
  const readyCache = useRef(new Set<string>());
  const opaqueCache = useRef(new Set<string>());
  const overviewRedrawRef = useRef<(() => void) | null>(null);
  const pendingJumpRef = useRef<PendingJump | null>(null);
  const activeKeyRef = useRef<string | null>(null);
  /** The block last jumped to, which keeps its place until the user scrolls, clicks or folds a file. */
  const anchorKeyRef = useRef<string | null>(null);
  const hasEnteredActiveRef = useRef(false);
  const userScrolledRef = useRef(false);
  const initialRevealDoneRef = useRef(false);
  const collapsedRef = useRef(collapsed);
  const keys = useMemo(() => entries.map((e) => e.key), [entries]);
  const keysRef = useRef(keys);
  useLayoutEffect(() => {
    collapsedRef.current = collapsed;
    keysRef.current = keys;
  });
  // Each diff's own key, hashing its texts: worked out once, not on every scroll frame.
  const diffKeys = useMemo(() => items.map((item) => diffInput(item).key), [items]);

  // Blocks that stay mounted when scrolled away: the one holding the keyboard focus, so typing still
  // reaches it, and with autosave off those with unsaved staged edits, which unmounting would save.
  const rangeExtractor = useCallback(
    (range: Range) => {
      const shown = new Set(defaultRangeExtractor(range));
      const active = document.activeElement;
      const slot = scrollRef.current?.contains(active) ? active?.closest<HTMLElement>("[data-index]") : null;
      if (slot) shown.add(Number(slot.dataset.index));
      if (useProject.getState().settings?.files?.autoSave === false)
        diffKeys.forEach((key, index) => {
          if (ownedStagedDocument(combinedDiffDocumentOwner(tabKey, key))?.dirty) shown.add(index);
        });
      return [...shown].sort((a, b) => a - b);
    },
    [diffKeys, tabKey],
  );
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => keys[index]!,
    estimateSize: () => ESTIMATE,
    overscan: 2,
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
  // skips that), or a reveal, Previous File and scrolling up land blocks early. After a jump it moves
  // with the blocks in view above its target too: loading, they would push the target out and unmount it.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    const top = instance.scrollOffset ?? 0;
    if (item.end <= top) return true;
    const inView = item.start < top + (instance.scrollRect?.height ?? 0);
    return inView && anchorKeyRef.current !== null && item.index < keysRef.current.indexOf(anchorKeyRef.current);
  };

  const activate = useCallback(
    (key: string) => {
      activeKeyRef.current = key;
      onActiveFile?.(key);
    },
    [onActiveFile],
  );

  /** Index of the block at the top of the view. */
  const current = useCallback(
    () => virtualizer.getVirtualItemForOffset(scrollRef.current?.scrollTop ?? 0)?.index ?? keysRef.current.length - 1,
    [virtualizer],
  );

  /** Index of the file last focused or navigated to; once the user scrolls away, of the one in view. */
  const activeIndex = useCallback(() => {
    const list = keysRef.current;
    if (!userScrolledRef.current) {
      const focused = list.findIndex((key) => blockHandles.current.get(key)?.hasFocus());
      if (focused >= 0) return focused;
      const active = activeKeyRef.current ? list.indexOf(activeKeyRef.current) : -1;
      if (active >= 0) return active;
    }
    return current();
  }, [current]);

  const stepFile = useCallback(
    (dir: 1 | -1) => {
      const list = keysRef.current;
      if (!list.length) return;
      const next = activeIndex() + dir;
      if (next < 0 || next >= list.length) return;
      pendingJumpRef.current = null;
      activate(list[next]!);
      hasEnteredActiveRef.current = false;
      userScrolledRef.current = false;
      // Release focus from the previous file's editor so `rangeExtractor` unpins it and F7 starts at `next`.
      scrollRef.current?.focus({ preventScroll: true });
      anchorKeyRef.current = list[next]!;
      virtualizer.scrollToIndex(next, { align: "start" });
    },
    [activate, activeIndex, virtualizer],
  );

  const jumpToBlock = useCallback(
    (
      key: string,
      target: "first" | "last" | number,
      opts?: { focus?: boolean; advanceOnEmpty?: 1 | -1; expand?: boolean },
    ) => {
      const list = keysRef.current;
      const at = list.indexOf(key);
      if (at < 0) return;
      const focus = !!opts?.focus;
      const expand = opts?.expand ?? true;
      anchorKeyRef.current = key;
      userScrolledRef.current = false;
      activate(key);

      if (expand && collapsedRef.current.has(key)) {
        pendingJumpRef.current = { key, target, focus, advanceOnEmpty: opts?.advanceOnEmpty };
        setCollapsed((c) => {
          if (!c.has(key)) return c;
          const s = new Set(c);
          s.delete(key);
          return s;
        });
        virtualizer.scrollToIndex(at, { align: "start" });
        return;
      }

      const h = blockHandles.current.get(key);
      if (h && h.isReady()) {
        pendingJumpRef.current = null;
        if (h.jumpToChunk(target, { focus })) {
          hasEnteredActiveRef.current = true;
          return;
        }
        if (opts?.advanceOnEmpty) {
          const nextIdx = at + opts.advanceOnEmpty;
          if (nextIdx >= 0 && nextIdx < list.length) {
            jumpToBlock(list[nextIdx]!, opts.advanceOnEmpty === 1 ? "first" : "last", {
              focus,
              advanceOnEmpty: opts.advanceOnEmpty,
              expand,
            });
            return;
          }
          // Reached the end while scanning past empty/non-text blocks: stop cleanly without scrolling back.
          return;
        }
        hasEnteredActiveRef.current = false;
        if (focus) scrollRef.current?.focus({ preventScroll: true });
        virtualizer.scrollToIndex(at, { align: "start" });
        return;
      }

      pendingJumpRef.current = { key, target, focus, advanceOnEmpty: opts?.advanceOnEmpty };
      virtualizer.scrollToIndex(at, { align: "start" });
    },
    [activate, virtualizer],
  );

  const flushPendingJump = useCallback(
    (key: string) => {
      const pending = pendingJumpRef.current;
      if (!pending || pending.key !== key || collapsedRef.current.has(key)) return;
      const h = blockHandles.current.get(key);
      if (!h || !h.isReady()) return;
      pendingJumpRef.current = null;
      activeKeyRef.current = key;
      userScrolledRef.current = false;
      if (h.jumpToChunk(pending.target, { focus: pending.focus })) {
        hasEnteredActiveRef.current = true;
        return;
      }
      if (pending.advanceOnEmpty) {
        const list = keysRef.current;
        const at = list.indexOf(key);
        const nextIdx = at + pending.advanceOnEmpty;
        if (nextIdx >= 0 && nextIdx < list.length) {
          jumpToBlock(list[nextIdx]!, pending.advanceOnEmpty === 1 ? "first" : "last", {
            focus: pending.focus,
            advanceOnEmpty: pending.advanceOnEmpty,
          });
          return;
        }
        return;
      }
      hasEnteredActiveRef.current = false;
      if (pending.focus) scrollRef.current?.focus({ preventScroll: true });
    },
    [jumpToBlock],
  );

  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (pending && !collapsed.has(pending.key)) flushPendingJump(pending.key);
  }, [collapsed, flushPendingJump]);

  const stepDifference = useCallback(
    (dir: 1 | -1) => {
      const list = keysRef.current;
      if (!list.length) return;
      let startIdx = -1;
      let fromViewport = false;

      // Only stay anchored to the previously focused/navigated block while the user has not
      // scrolled away with the wheel, scrollbar thumb, touch, or page keys.
      if (!userScrolledRef.current) {
        for (let i = 0; i < list.length; i++) {
          if (blockHandles.current.get(list[i]!)?.hasFocus()) {
            startIdx = i;
            break;
          }
        }
        if (startIdx < 0 && activeKeyRef.current) {
          const activeIdx = list.indexOf(activeKeyRef.current);
          if (activeIdx >= 0) {
            if (!hasEnteredActiveRef.current) {
              // Just stepped here with Next/Previous File or overview click on a non-text block.
              const activeKey = list[activeIdx]!;
              const activeHandle = blockHandles.current.get(activeKey);
              if (activeHandle?.isReady() && activeHandle.chunkCount() === 0) {
                const nextIdx = activeIdx + dir;
                if (nextIdx >= 0 && nextIdx < list.length) {
                  jumpToBlock(list[nextIdx]!, dir === 1 ? "first" : "last", { focus: true, advanceOnEmpty: dir });
                }
                return;
              }
              jumpToBlock(activeKey, dir === 1 ? "first" : "last", { focus: true, advanceOnEmpty: dir });
              return;
            }
            if (blockHandles.current.has(list[activeIdx]!)) startIdx = activeIdx;
          }
        }
      }
      if (startIdx < 0) {
        startIdx = Math.min(list.length - 1, Math.max(0, current()));
        fromViewport = true;
      }

      const startKey = list[startIdx]!;
      const startHandle = blockHandles.current.get(startKey);
      if (!collapsedRef.current.has(startKey) && startHandle?.isReady()) {
        if (startHandle.step(dir, { fromViewport })) {
          activate(startKey);
          hasEnteredActiveRef.current = true;
          userScrolledRef.current = false;
          pendingJumpRef.current = null;
          return;
        }
      } else if (collapsedRef.current.has(startKey) || !startHandle || !startHandle.isReady()) {
        jumpToBlock(startKey, dir === 1 ? "first" : "last", { focus: true, advanceOnEmpty: dir });
        return;
      }

      const nextIdx = startIdx + dir;
      if (nextIdx >= 0 && nextIdx < list.length) {
        jumpToBlock(list[nextIdx]!, dir === 1 ? "first" : "last", { focus: true, advanceOnEmpty: dir });
      }
    },
    [activate, current, jumpToBlock],
  );

  const revealBlock = useCallback(
    (key: string) => {
      jumpToBlock(key, "first", { focus: false });
    },
    [jumpToBlock],
  );
  useImperativeHandle(
    handle,
    () => ({
      reveal: revealBlock,
      shownText: (key) => (collapsedRef.current.has(key) ? undefined : blockHandles.current.get(key)?.text()),
    }),
    [revealBlock],
  );

  const onBlockHandle = useCallback((key: string, h: DiffBlockHandle | null) => {
    if (h) blockHandles.current.set(key, h);
    else blockHandles.current.delete(key);
  }, []);

  const onChunksChange = useCallback(
    (
      key: string,
      diffKey: string,
      layoutMode: "split" | "unified",
      chunks: readonly DiffBlockChunk[],
      ready: boolean,
      opaque = false,
    ) => {
      const cacheKey = `${layoutMode}\0${diffKey}`;
      const wasReady = readyCache.current.has(cacheKey);
      const wasOpaque = opaqueCache.current.has(cacheKey);
      const changed =
        !sameChunks(chunksCache.current.get(cacheKey), chunks) || (ready && !wasReady) || opaque !== wasOpaque;
      chunksCache.current.set(cacheKey, chunks);
      if (ready) readyCache.current.add(cacheKey);
      if (opaque) opaqueCache.current.add(cacheKey);
      else opaqueCache.current.delete(cacheKey);
      if (changed) overviewRedrawRef.current?.();
      if (ready && pendingJumpRef.current?.key === key) flushPendingJump(key);
    },
    [flushPendingJump],
  );

  /** The user turned to something else: a jump still waiting for its block must not take the view there. */
  const releaseJump = useCallback(() => {
    pendingJumpRef.current = null;
    anchorKeyRef.current = null;
  }, []);

  const onBlockFocus = useCallback(
    (key: string) => {
      if (anchorKeyRef.current !== key) releaseJump();
      activate(key);
      hasEnteredActiveRef.current = true;
      userScrolledRef.current = false;
    },
    [activate, releaseJump],
  );

  const onUserScroll = useCallback(() => {
    userScrolledRef.current = true;
    releaseJump();
  }, [releaseJump]);

  // Open at the first difference of the requested file (or the first file once async items arrive).
  useLayoutEffect(() => {
    if (initialRevealDoneRef.current || !entries.length) return;
    initialRevealDoneRef.current = true;
    const targetKey = reveal && keys.includes(reveal) ? reveal : entries[0]!.key;
    if (reveal && keys.includes(reveal)) {
      jumpToBlock(targetKey, "first", { focus: false });
    } else {
      pendingJumpRef.current = { key: targetKey, target: "first", focus: false };
      activate(targetKey);
      flushPendingJump(targetKey);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries.length]);
  // The virtualizer gives up a scroll when the browser moves the view meanwhile: it clamps the offset as
  // the first blocks turn out shorter than estimated. A target left unmounted would never load, so scroll
  // to it again until the jump is done or the user turns to something else.
  useLayoutEffect(() => {
    const key = pendingJumpRef.current?.key;
    if (key === undefined || key !== anchorKeyRef.current) return;
    const at = keys.indexOf(key);
    if (at >= 0 && !virtualizer.getVirtualItems().some(({ index }) => index === at))
      virtualizer.scrollToIndex(at, { align: "start" });
  });

  const noop = useCallback(() => false, []);
  const combinedNav = useRef<DiffNavigator>({
    next: () => stepDifference(1),
    prev: () => stepDifference(-1),
    jumpToSource: () => {},
    applyChange: noop,
    file: stepFile,
    showSettings: () => {},
    focusOpposite: noop,
    close: () => {
      if (!onClose) return false;
      onClose();
      return true;
    },
    swapSides: noop,
    showInExternalTool: noop,
  });
  useLayoutEffect(() => {
    Object.assign(combinedNav.current, {
      next: () => stepDifference(1),
      prev: () => stepDifference(-1),
      file: stepFile,
      close: () => {
        if (!onClose) return false;
        onClose();
        return true;
      },
    });
  }, [stepDifference, stepFile, onClose]);
  useEffect(
    () => () => {
      if (focusedDiffNavigator() === combinedNav.current) {
        setFocusedDiffNavigator(null);
        setContext("diffEditorFocus", false);
      }
    },
    [],
  );

  const setViewer = (next: "split" | "unified") => {
    setMode(next);
    saveDiffOptions({ ...loadDiffOptions(), mode: next });
  };
  const toggle = useCallback(
    (key: string) => {
      releaseJump();
      setCollapsed((c) => {
        const s = new Set(c);
        if (s.has(key)) s.delete(key);
        else s.add(key);
        return s;
      });
    },
    [releaseJump],
  );
  const allCollapsed = items.length > 0 && keys.every((key) => collapsed.has(key));

  const onDiffFocusCapture = useCallback(() => {
    setFocusedDiffNavigator(combinedNav.current);
    setContext("diffEditorFocus", true);
  }, []);
  const onDiffBlurCapture = useCallback((e: FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    if (next && (scrollWrapRef.current?.contains(next) || toolbarRef.current?.contains(next))) {
      return;
    }
    if (focusedDiffNavigator() === combinedNav.current) {
      setFocusedDiffNavigator(null);
      setContext("diffEditorFocus", false);
    }
  }, []);

  const scroller = (
    <div
      ref={scrollWrapRef}
      className={styles.scrollWrap}
      onFocusCapture={onDiffFocusCapture}
      onBlurCapture={onDiffBlurCapture}
    >
      <div
        ref={scrollRef}
        className={clsx(styles.scroll, !phoneActions && items.length > 0 && styles.withOverview)}
        tabIndex={-1}
        data-combined-scroll
        onWheel={onUserScroll}
        onTouchStart={onUserScroll}
        onPointerDown={releaseJump}
        onKeyDown={(e) => {
          if (
            e.key === "PageDown" ||
            e.key === "PageUp" ||
            e.key === "Home" ||
            e.key === "End" ||
            e.key === "ArrowDown" ||
            e.key === "ArrowUp" ||
            e.key === " "
          ) {
            // On a header button these keys scroll too, except the space that presses it; in a file they
            // move the caret.
            const onHeader = e.target instanceof Element && !!e.target.closest("[data-combined-header]");
            if (e.target === scrollRef.current || (onHeader && e.key !== " ")) onUserScroll();
          }
        }}
      >
        {items.length ? (
          <div ref={blocksRef} className={styles.blocks} style={{ height: virtualizer.getTotalSize() }}>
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
                  diffKey={diffKeys[index]!}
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
                  fitScroller={scrollRef}
                  onBlockHandle={onBlockHandle}
                  onChunksChange={onChunksChange}
                  onStepDifference={stepDifference}
                  onStepFile={stepFile}
                  onBlockFocus={onBlockFocus}
                  fileActions={fileActions}
                />
              </div>
            ))}
          </div>
        ) : (
          <div className={clsx(styles.placeholder, styles.empty)}>{empty}</div>
        )}
      </div>
      {!phoneActions && items.length > 0 && (
        <CombinedDiffOverview
          scrollRef={scrollRef}
          blocksRef={blocksRef}
          entries={entries}
          diffKeys={diffKeys}
          collapsed={collapsed}
          mode={mode}
          virtualizer={virtualizer}
          chunksCache={chunksCache}
          readyCache={readyCache}
          opaqueCache={opaqueCache}
          redrawRef={overviewRedrawRef}
          onJump={(key, chunkIndex) => jumpToBlock(key, chunkIndex ?? "first", { focus: true })}
          onUserScroll={onUserScroll}
        />
      )}
    </div>
  );

  return (
    <DiffFontZoomProvider surfaceKey={surfaceKey} ownedByParent>
      <div
        ref={rootRef}
        className={styles.root}
        onKeyDown={(e) => {
          if (!onClose || e.defaultPrevented || !plainEscape(e) || isPopupOpen()) return;
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }}
      >
        <div
          ref={toolbarRef}
          className={clsx(styles.toolbar, phoneActions && styles.phoneToolbar)}
          role="toolbar"
          aria-label={tx("Combined Changes Diff")}
          onFocusCapture={onDiffFocusCapture}
          onBlurCapture={onDiffBlurCapture}
        >
          {toolbarStart}
          {toolbarStart && !phoneActions && <span className={styles.sep} />}
          {phoneActions ? (
            items.length > 1 && (
              <>
                <IconButton icon="arrow-up" title="Previous File" size="small" onClick={() => stepFile(-1)} />
                <IconButton icon="arrow-down" title="Next File" size="small" onClick={() => stepFile(1)} />
              </>
            )
          ) : (
            <>
              <IconButton
                icon="arrow-up"
                title="Previous Difference"
                shortcut={shortcutLabel("diff.prevDifference")}
                size="small"
                disabled={items.length === 0}
                onClick={() => stepDifference(-1)}
              />
              <IconButton
                icon="arrow-down"
                title="Next Difference"
                shortcut={shortcutLabel("diff.nextDifference")}
                size="small"
                disabled={items.length === 0}
                onClick={() => stepDifference(1)}
              />
              <span className={styles.sep} />
              <IconButton
                icon="arrow-left"
                title="Previous File"
                shortcut={shortcutLabel("diff.prevFile")}
                size="small"
                disabled={items.length === 0}
                onClick={() => stepFile(-1)}
              />
              <IconButton
                icon="arrow-right"
                title="Next File"
                shortcut={shortcutLabel("diff.nextFile")}
                size="small"
                disabled={items.length === 0}
                onClick={() => stepFile(1)}
              />
            </>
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
                  onClick={() => onSeparateTabs(Math.max(0, activeIndex()))}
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
