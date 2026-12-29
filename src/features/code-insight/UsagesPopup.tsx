/**
 * ⌥⌘F7 Show Usages: popup list at the caret with speed search (typing
 * filters), an optional code preview and "Open in Find Tool Window", which moves
 * the found usages to the Find Usages tool window.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { create } from "zustand";
import type { PanelImperativeHandle } from "react-resizable-panels";
import clsx from "clsx";
import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { codePreviewExtensions } from "@/editor/api";
import { disambiguateTitles } from "@/editor/core/model/tabTitles";
import { basename } from "@/platform/project";
import { shortcutLabel } from "@/platform/keymap";
import { useEffectiveRoots } from "@/platform/projectRoots";
import {
  Icon,
  IconButton,
  List,
  Popup,
  Spinner,
  SplitGroup,
  SplitPanel,
  SplitHandle,
  fileIconName,
  listNavigate,
} from "@/ui";
import { useRowHeight } from "@/ui/density";
import { openLocation, readFileLines } from "./ipc";
import {
  dismissUsagesPopup,
  setUsagesPopupScope,
  showUsageResults,
  usageCount,
  useUsagesPopup,
  type Usage,
  type UsageGroup,
} from "./usages";
import { UsagePreview } from "./UsagesView";
import { openFindUsagesSettings } from "./FindUsagesDialog";
import {
  MAX_COLUMN_WIDTH,
  SCREEN_PADDING,
  STREAMING_MAX_FILE_WIDTH_RATIO,
  STREAMING_MIN_LINE_WIDTH,
  calcColumnWidths,
  calcStreamingFileColumnWidth,
  calcStreamingWidth,
  fitWidth,
  getPreferredBounds,
  visibleRowCount,
} from "./usagesPopupSize";
import styles from "./UsagesPopup.module.css";
import { tx } from "@/platform/i18n";

import {
  UsageAccessFilter,
  UsageScopeSelect,
  filterUsageAccess,
  useUsageAccessOptions,
  useUsageFileSet,
} from "./UsageAccessFilter";

const close = dismissUsagesPopup;

const PREVIEW_KEY = "openidea.usages.popupPreview.v1";

function loadPreviewOption(): boolean {
  try {
    return localStorage.getItem(PREVIEW_KEY) === "true";
  } catch {
    return false;
  }
}

/** The preview pane toggle (remembered). */
export const useUsagesPopupPreview = create<{ preview: boolean }>(() => ({ preview: loadPreviewOption() }));

export function setUsagesPopupPreview(preview: boolean) {
  useUsagesPopupPreview.setState({ preview });
  try {
    localStorage.setItem(PREVIEW_KEY, String(preview));
  } catch {
    // storage unavailable: the toggle lasts for the session
  }
}

const SIZE_KEY = "openidea.usages.popupSize.v1";
const MIN_WIDTH = 360;
const MIN_HEIGHT = 160;

/** The size the popup was last resized to, if any (IDEA remembers Show Usages' size). */
function loadUsagesPopupSize(): { w: number; h: number } | null {
  try {
    const saved = JSON.parse(localStorage.getItem(SIZE_KEY) ?? "null") as { w?: unknown; h?: unknown } | null;
    return typeof saved?.w === "number" &&
      typeof saved.h === "number" &&
      Number.isFinite(saved.w + saved.h) &&
      saved.w > 0 &&
      saved.h > 0
      ? { w: Math.max(MIN_WIDTH, saved.w), h: Math.max(MIN_HEIGHT, saved.h) }
      : null;
  } catch {
    return null;
  }
}

function saveUsagesPopupSize(size: { w: number; h: number }) {
  try {
    localStorage.setItem(SIZE_KEY, JSON.stringify(size));
  } catch {
    // storage unavailable: the size lasts while the popup is open
  }
}

/** Usages whose file name or line text contains the typed text (case-insensitive). */
export function filterUsages(items: readonly Usage[], filter: string): Usage[] {
  const q = filter.trim().toLowerCase();
  if (!q) return items as Usage[];
  return items.filter((u) => u.text.toLowerCase().includes(q) || basename(u.path).toLowerCase().includes(q));
}

/** The popup's groups as locations for the Find Usages tool window. */
export function usageLocations(groups: readonly UsageGroup[]) {
  return groups.flatMap((g) =>
    g.usages.map(
      (u) =>
        u.sourceLocation ?? {
          path: u.path,
          range: { start: { line: u.line, col: u.col }, end: { line: u.line, col: u.endCol } },
        },
    ),
  );
}

export function UsagesPopup() {
  const open = useUsagesPopup((s) => s.open);
  return open ? <UsagesPopupInner /> : null;
}

const ROW = 24;

function UsagesPopupInner() {
  const { anchor, symbol, groups, note, loading, scope } = useUsagesPopup();
  const preview = useUsagesPopupPreview((s) => s.preview);
  const rowHeight = useRowHeight(ROW);
  const all = useMemo<Usage[]>(() => groups.flatMap((g) => g.usages), [groups]);
  const directories = useMemo(
    () =>
      disambiguateTitles(
        groups.map((g) => g.path),
        basename,
      ),
    [groups],
  );
  const content = useRef<HTMLDivElement>(null);
  const fileSizer = useRef<HTMLDivElement>(null);
  const codeSizer = useRef<HTMLSpanElement>(null);
  const lineSizer = useRef<HTMLSpanElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const previewPanel = useRef<PanelImperativeHandle | null>(null);
  const [previewLineHeight, setPreviewLineHeight] = useState(0);
  const resizingPreviewHeight = useRef<number | null>(null);
  const previewResizeFrame = useRef(0);
  const previewResizeEndFrame = useRef(0);
  useEffect(
    () => () => {
      cancelAnimationFrame(previewResizeFrame.current);
      cancelAnimationFrame(previewResizeEndFrame.current);
    },
    [],
  );
  const [previousFocus] = useState(() => document.activeElement as HTMLElement | null);
  const [savedSize, setSavedSize] = useState(loadUsagesPopupSize);
  const prevLoading = useRef(loading);
  const reopenedGroups = useRef<readonly UsageGroup[] | null>(null);
  const streamingLock = useRef<{
    w: number;
    h: number;
    fileWidth: number;
    lineWidth: number;
    preview: boolean;
  } | null>(null);
  const smartSizing = useRef(!loading || all.length > 0);
  const popupElement = useRef<HTMLElement | null>(null);
  const lastSize = useRef<{ w: number; h: number } | null>(null);
  const manuallyResized = useRef(false);
  const preferredWidth = useRef(0);
  const columnWidths = useRef([0, 0, 0]);
  const [size, setSize] = useState<{ w: number; h: number; preview: number } | null>(null);
  const [filter, setFilter] = useState("");
  const accessOptions = useUsageAccessOptions();
  const fileSet = useUsageFileSet(scope);
  const roots = useEffectiveRoots();
  const accessible = useMemo(
    () => filterUsageAccess(all, accessOptions, fileSet, roots),
    [all, accessOptions, fileSet, roots],
  );
  // Precompute the lowercase search keys once per access-filtered list so typing only scans them.
  const searchable = useMemo(
    () =>
      accessible.map((usage) => ({
        usage,
        text: usage.text.toLowerCase(),
        file: basename(usage.path).toLowerCase(),
      })),
    [accessible],
  );
  const items = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return accessible;
    return searchable.filter((entry) => entry.text.includes(q) || entry.file.includes(q)).map((entry) => entry.usage);
  }, [accessible, searchable, filter]);
  const filePaths = useMemo(() => [...new Set(items.map((usage) => usage.path))], [items]);
  const rowCount = Math.max(1, visibleRowCount(items.length, preview));
  useEffect(
    () => () => {
      const active = document.activeElement;
      if (
        previousFocus?.isConnected &&
        (!active || active === document.body || !active.isConnected || popupElement.current?.contains(active))
      ) {
        previousFocus.focus({ preventScroll: true });
      }
    },
    [previousFocus],
  );
  useLayoutEffect(
    () => () => {
      if (!manuallyResized.current) return;
      const bounds = popupElement.current?.getBoundingClientRect();
      const finalSize = bounds?.width && bounds.height ? { w: bounds.width, h: bounds.height } : lastSize.current;
      if (finalSize) saveUsagesPopupSize({ w: finalSize.w, h: finalSize.h });
    },
    [],
  );
  // Measure all filenames: virtualized rows and speed search must keep the columns aligned.
  useLayoutEffect(() => {
    const host = content.current;
    const sizer = fileSizer.current;
    if (!host || !sizer) return;
    if (loading && !prevLoading.current && !streamingLock.current && all.length > 0) {
      // Scope switch on an already-open non-streaming popup keeps previous groups until new results arrive;
      // wait for a new partial batch before treating the search as streaming.
      reopenedGroups.current = groups;
    } else if (!loading || (reopenedGroups.current !== null && groups !== reopenedGroups.current)) {
      reopenedGroups.current = null;
    }
    prevLoading.current = loading;
    let context: CanvasRenderingContext2D | null = null;
    const measureHeaderWidth = (border: number) => {
      const caption = header.current?.firstElementChild;
      const headerStyle = header.current && getComputedStyle(header.current);
      const actionsStyle = actions.current && getComputedStyle(actions.current);
      const titleWidth = Array.from(caption?.children ?? []).reduce((sum, el) => sum + el.scrollWidth, 4);
      const controls = Array.from(actions.current?.children ?? []);
      const toolbarWidth =
        controls.reduce((sum, el) => sum + Math.max(el.scrollWidth, el.getBoundingClientRect().width), 0) +
        Math.max(0, controls.length - 1) * (parseFloat(actionsStyle?.columnGap ?? "0") || 0);
      return (
        titleWidth +
        toolbarWidth +
        border +
        (parseFloat(headerStyle?.paddingLeft ?? "0") || 0) +
        (parseFloat(headerStyle?.paddingRight ?? "0") || 0) +
        (parseFloat(headerStyle?.columnGap ?? "0") || 0)
      );
    };
    const measureChrome = (popupStyle: CSSStyleDeclaration, previewElement: HTMLElement | null) => {
      const bodyStyle = body.current && getComputedStyle(body.current);
      const padding =
        (parseFloat(bodyStyle?.paddingTop ?? "0") || 0) + (parseFloat(bodyStyle?.paddingBottom ?? "0") || 0);
      const chrome =
        host.getBoundingClientRect().height -
        (body.current?.getBoundingClientRect().height ?? 0) -
        (previewElement?.getBoundingClientRect().height ?? 0) +
        padding +
        (parseFloat(popupStyle.borderTopWidth) || 0) +
        (parseFloat(popupStyle.borderBottomWidth) || 0);
      return { padding, fixedHeight: chrome - padding };
    };
    const measure = () => {
      const popup = host.parentElement!;
      popupElement.current = popup;
      const previewElement = host.querySelector<HTMLElement>("[data-usages-preview]");
      const previewHeight = preview ? 5 * (previewLineHeight || rowHeight) : 0;
      if (manuallyResized.current) {
        setSize((previous) =>
          previous && previous.preview !== previewHeight ? { ...previous, preview: previewHeight } : previous,
        );
        return;
      }
      const popupStyle = getComputedStyle(popup);
      const border = parseFloat(popupStyle.borderLeftWidth) + parseFloat(popupStyle.borderRightWidth) || 0;
      const available = Math.max(1, window.innerHeight - 2 * SCREEN_PADDING);
      if (reopenedGroups.current !== null && groups === reopenedGroups.current) {
        setSize((previous) =>
          previous && previous.preview !== previewHeight ? { ...previous, preview: previewHeight } : previous,
        );
        return;
      }
      const isStreamingSession = streamingLock.current !== null || (loading && all.length > 0);
      if (isStreamingSession) {
        const previewChanged = streamingLock.current !== null && streamingLock.current.preview !== preview;
        if (!streamingLock.current || previewChanged) {
          const measuredFileWidth = Math.min(MAX_COLUMN_WIDTH, Math.ceil(sizer.getBoundingClientRect().width));
          const measuredLineWidth = Math.min(
            MAX_COLUMN_WIDTH,
            Math.ceil(lineSizer.current?.getBoundingClientRect().width ?? 0),
          );
          const headerWidth = measureHeaderWidth(border);
          let lockedW: number;
          let floorH = MIN_HEIGHT;
          if (savedSize) {
            lockedW = calcStreamingWidth({
              viewportWidth: window.innerWidth,
              minWidth: MIN_WIDTH,
              headerWidth: 0,
              naturalWidth: 0,
              savedWidth: savedSize.w,
            });
            floorH = Math.max(MIN_HEIGHT, Math.ceil(savedSize.h));
          } else if (!previewChanged && lastSize.current && smartSizing.current) {
            lockedW = Math.max(MIN_WIDTH, Math.ceil(lastSize.current.w), Math.ceil(headerWidth));
            floorH = Math.max(MIN_HEIGHT, Math.ceil(lastSize.current.h));
          } else {
            let codeWidth = 0;
            if (codeSizer.current) {
              context ??= document.createElement("canvas").getContext("2d");
              if (context) {
                const font = getComputedStyle(codeSizer.current);
                context.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
                for (const usage of items) {
                  codeWidth = Math.max(codeWidth, context.measureText(usage.text.trim()).width);
                }
              }
            }
            const row = host.querySelector<HTMLElement>('[data-testid="usage-row"]');
            const option = row?.parentElement;
            const rowStyle = row && getComputedStyle(row);
            const optionStyle = option && getComputedStyle(option);
            const inset = option ? option.parentElement!.clientWidth - option.getBoundingClientRect().width : 0;
            const codeMinWidth = 8 * (parseFloat(rowStyle?.fontSize ?? "0") || 0);
            const columnsWidth =
              measuredFileWidth +
              measuredLineWidth +
              Math.max(codeWidth, codeMinWidth) +
              2 * (parseFloat(rowStyle?.columnGap ?? "0") || 0) +
              (parseFloat(optionStyle?.paddingLeft ?? "0") || 0) +
              (parseFloat(optionStyle?.paddingRight ?? "0") || 0) +
              inset +
              border;
            lockedW = calcStreamingWidth({
              viewportWidth: window.innerWidth,
              minWidth: MIN_WIDTH,
              headerWidth,
              naturalWidth: columnsWidth,
              savedWidth: null,
            });
          }
          const preservedFileWidth = !previewChanged && smartSizing.current ? columnWidths.current[0]! : 0;
          const preservedLineWidth = !previewChanged && smartSizing.current ? columnWidths.current[1]! : 0;
          streamingLock.current = {
            w: lockedW,
            h: floorH,
            fileWidth: Math.min(
              MAX_COLUMN_WIDTH,
              Math.max(preservedFileWidth, calcStreamingFileColumnWidth(lockedW, measuredFileWidth)),
            ),
            lineWidth: Math.max(preservedLineWidth, measuredLineWidth, STREAMING_MIN_LINE_WIDTH),
            preview,
          };
          smartSizing.current = true;
        }
        const locked = streamingLock.current;
        const clampedW = fitWidth(locked.w, window.innerWidth);
        // Reflow the existing header before measuring wrapped chrome height.
        popup.style.setProperty("--usages-width", `${Math.max(1, Math.ceil(clampedW))}px`);
        const effectiveFileWidth = Math.min(
          locked.fileWidth,
          Math.max(1, Math.round(clampedW * STREAMING_MAX_FILE_WIDTH_RATIO)),
        );
        host.style.setProperty("--usages-file-width", `${effectiveFileWidth}px`);
        host.style.setProperty("--usages-line-width", `${locked.lineWidth}px`);
        host.style.removeProperty("--usages-code-width");
        const { padding, fixedHeight } = measureChrome(popupStyle, previewElement);
        const bounds = getPreferredBounds({
          visibleRows: rowCount,
          modelRows: items.length,
          rowHeight,
          minHeight: fixedHeight + previewHeight,
          rowPadding: padding,
          availableHeight: available,
        });
        const grownH = Math.max(MIN_HEIGHT, bounds.height);
        if (grownH > locked.h) locked.h = grownH;
        const clampedH = Math.min(available, locked.h);
        const next = { w: Math.max(1, Math.ceil(clampedW)), h: clampedH, preview: previewHeight };
        lastSize.current = next;
        setSize((previous) =>
          previous?.w === next.w && previous.h === next.h && previous.preview === next.preview ? previous : next,
        );
        return;
      }
      const fileWidth = Math.max(
        columnWidths.current[0]!,
        Math.min(MAX_COLUMN_WIDTH, Math.ceil(sizer.getBoundingClientRect().width)),
      );
      columnWidths.current[0] = fileWidth;
      const lineWidth = Math.max(
        columnWidths.current[1]!,
        Math.min(MAX_COLUMN_WIDTH, Math.ceil(lineSizer.current?.getBoundingClientRect().width ?? 0)),
      );
      columnWidths.current[1] = lineWidth;
      host.style.setProperty("--usages-file-width", `${fileWidth}px`);
      host.style.setProperty("--usages-line-width", `${lineWidth}px`);
      if (!codeSizer.current) return;
      context ??= document.createElement("canvas").getContext("2d");
      if (!context) return;
      const font = getComputedStyle(codeSizer.current);
      context.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
      let codeWidth = 0;
      // USAGE_TEXT_COL is the last column: setMaxWidth(Integer.MAX_VALUE) lets
      // it grow past calcMaxWidth's cap, so measure the whole line.
      for (const usage of items) {
        codeWidth = Math.max(codeWidth, context.measureText(usage.text.trim()).width);
      }
      const headerWidth = measureHeaderWidth(border);
      const row = host.querySelector<HTMLElement>('[data-testid="usage-row"]');
      const option = row?.parentElement;
      const rowStyle = row && getComputedStyle(row);
      const optionStyle = option && getComputedStyle(option);
      const inset = option ? option.parentElement!.clientWidth - option.getBoundingClientRect().width : 0;
      const codeMinWidth = 8 * (parseFloat(rowStyle?.fontSize ?? "0") || 0);
      const measured = [fileWidth, lineWidth, Math.max(codeWidth, codeMinWidth)];
      columnWidths.current = calcColumnWidths(columnWidths.current, measured);
      // calcMaxWidth's width for the last column; it grows with the popup, but a
      // crop should take it from the filename column first (min width 200).
      host.style.setProperty("--usages-code-width", `${columnWidths.current[2]!}px`);
      const remainingColumnsWidth =
        columnWidths.current[1]! + columnWidths.current[2]! + 2 * (parseFloat(rowStyle?.columnGap ?? "0") || 0);
      const columnsWidth =
        fileWidth +
        remainingColumnsWidth +
        (parseFloat(optionStyle?.paddingLeft ?? "0") || 0) +
        (parseFloat(optionStyle?.paddingRight ?? "0") || 0) +
        inset +
        border;
      preferredWidth.current = Math.max(MIN_WIDTH, preferredWidth.current, headerWidth, columnsWidth);
      if (!loading || all.length > 0) smartSizing.current = true;
      // AbstractPopup restores both dimensions first; ShowUsagesAction sizes subsequent results.
      const restoreInitial = !smartSizing.current && savedSize !== null;
      const w =
        restoreInitial && savedSize
          ? fitWidth(savedSize.w, window.innerWidth)
          : fitWidth(preferredWidth.current, window.innerWidth);
      // Reflow the existing header before calculating the height of its wrapped controls.
      popup.style.setProperty("--usages-width", `${Math.max(1, Math.ceil(w))}px`);
      const { padding, fixedHeight } = measureChrome(popupStyle, previewElement);
      const bounds = getPreferredBounds({
        visibleRows: rowCount,
        modelRows: items.length,
        rowHeight,
        minHeight: fixedHeight + previewHeight,
        rowPadding: padding,
        availableHeight: available,
      });
      let h = Math.max(MIN_HEIGHT, bounds.height);
      if (preview && savedSize) h = Math.max(h, savedSize.h);
      if (restoreInitial) h = savedSize.h;
      const next = { w: Math.max(1, Math.ceil(w)), h: Math.min(available, h), preview: previewHeight };
      lastSize.current = next;
      setSize((previous) =>
        previous?.w === next.w && previous.h === next.h && previous.preview === next.preview ? previous : next,
      );
    };
    measure();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(sizer);
    if (codeSizer.current) observer.observe(codeSizer.current);
    if (lineSizer.current) observer.observe(lineSizer.current);
    if (header.current) observer.observe(header.current);
    window.addEventListener("resize", measure);
    document.fonts?.addEventListener("loadingdone", measure);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", measure);
      document.fonts?.removeEventListener("loadingdone", measure);
    };
  }, [
    groups,
    all,
    filePaths,
    directories,
    symbol,
    scope,
    preview,
    previewLineHeight,
    rowCount,
    items.length,
    items,
    rowHeight,
    savedSize,
    loading,
    filter,
    note,
  ]);
  const [active, setActive] = useState(0);
  const current = Math.min(active, items.length - 1);
  const total = usageCount(groups);
  const pick = (u: Usage | undefined) => {
    if (!u) return;
    close();
    void openLocation(u.path, u.line, u.col);
  };
  const openInFindWindow = () => {
    close();
    const handed =
      fileSet === "all"
        ? groups
        : groups
            .map((g) => ({
              ...g,
              usages: filterUsageAccess(g.usages, { read: true, write: true, imports: true }, fileSet, roots),
            }))
            .filter((g) => g.usages.length > 0);
    void showUsageResults({
      symbol,
      note,
      locations: usageLocations(handed),
      classified: handed.flatMap((g) =>
        g.usages.map((u) => ({
          location: usageLocations([{ path: g.path, usages: [u] }])[0]!,
          kind: u.kind ?? "unknown",
          access: u.access,
        })),
      ),
    });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" && e.target instanceof Element && e.target.closest('button, [role="separator"]')) return;
    const next = listNavigate(e.key, { items, active: current, wrap: true, pageSize: 10 });
    if (next !== null) {
      e.preventDefault();
      setActive(next);
      return;
    }
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
    if (e.key === "Enter") {
      e.preventDefault();
      pick(items[current]);
    } else if (e.key === "Escape" && filter) {
      // The first Esc clears the speed search, the next one closes.
      e.preventDefault();
      e.stopPropagation();
      setFilter("");
      setActive(0);
    } else if (e.key === "Backspace" && filter) {
      e.preventDefault();
      setFilter((f) => f.slice(0, -1));
      setActive(0);
    } else if (plain && e.key.length === 1 && (filter || e.key !== " ")) {
      e.preventDefault();
      setFilter((f) => f + e.key);
      setActive(0);
    }
  };

  const keys = shortcutLabel("find.usages");
  return (
    <Popup
      key={String(preview)}
      open
      anchor={anchor}
      offset={0}
      fitToScreen
      restoreFocus={false}
      onClose={close}
      aria-label="Usages"
      className={styles.popup}
      style={
        size
          ? ({
              "--usages-width": `${size.w}px`,
              "--usages-popup-height": `${size.h}px`,
            } as CSSProperties)
          : undefined
      }
      draggable
      resizable="both"
      minWidth={MIN_WIDTH}
      minHeight={MIN_HEIGHT}
      onResizeStart={() => {
        cancelAnimationFrame(previewResizeEndFrame.current);
        resizingPreviewHeight.current =
          content.current?.querySelector("[data-usages-preview]")?.getBoundingClientRect().height ?? null;
        manuallyResized.current = true;
      }}
      onResized={(next) => {
        cancelAnimationFrame(previewResizeFrame.current);
        const previewHeight = resizingPreviewHeight.current;
        if (previewHeight !== null) {
          // Let the splitter measure the final group size before restoring pixel height.
          previewResizeEndFrame.current = requestAnimationFrame(() => {
            previewResizeEndFrame.current = requestAnimationFrame(() => {
              cancelAnimationFrame(previewResizeFrame.current);
              previewPanel.current?.resize(previewHeight);
              resizingPreviewHeight.current = null;
            });
          });
        }
        lastSize.current = next;
        manuallyResized.current = true;
        saveUsagesPopupSize(next);
      }}
    >
      <div
        ref={content}
        className={styles.focus}
        tabIndex={0}
        data-autofocus
        data-testid="usages-popup"
        data-loading={loading}
        data-total={total}
        data-scope={scope ?? undefined}
        onKeyDown={onKeyDown}
      >
        <div ref={header} className={styles.header} data-popup-drag>
          <span className={styles.title}>
            <span className={styles.titleLabel}>{symbol ? tx`Usages of ${symbol}` : tx("Usages")}</span>{" "}
            {(total > 0 || !loading) && (
              <span className={styles.count}>
                {filter || items.length !== total ? tx`${items.length} of ${total} found` : tx`${total} found`}
              </span>
            )}
          </span>
          <div ref={actions} className={styles.actions}>
            <UsageAccessFilter items={all} />
            <UsageScopeSelect scope={scope} onScope={setUsagesPopupScope} className={styles.scope} />
            {loading && (
              <span className={styles.searching} role="status" aria-label={tx("Searching for more usages")}>
                <Spinner size={16} variant="spokes" />
              </span>
            )}
            {filter && (
              <span className={clsx(styles.filter, !items.length && styles.noMatch)} role="status">
                {filter}
              </span>
            )}
            <IconButton
              icon="preview-details"
              size="small"
              title="Show Preview"
              pressed={preview}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                cancelAnimationFrame(previewResizeFrame.current);
                cancelAnimationFrame(previewResizeEndFrame.current);
                resizingPreviewHeight.current = null;
                try {
                  localStorage.removeItem(SIZE_KEY);
                } catch {
                  // Clearing the in-memory size still resets this popup.
                }
                setSavedSize(null);
                setSize(null);
                lastSize.current = null;
                manuallyResized.current = false;
                reopenedGroups.current = null;
                streamingLock.current = null;
                preferredWidth.current = 0;
                columnWidths.current = [0, 0, 0];
                smartSizing.current = true;
                setUsagesPopupPreview(!preview);
              }}
            />
            <IconButton
              icon="open-in-tool-window"
              size="small"
              title="Open in Find Tool Window"
              shortcut={keys}
              onClick={openInFindWindow}
            />
            <IconButton
              icon="settings"
              size="small"
              title="Find Usages Settings…"
              onClick={() => openFindUsagesSettings()}
            />
          </div>
        </div>
        {note && (
          <div className={styles.note} data-testid="usages-note">
            {note}
          </div>
        )}
        <div ref={fileSizer} className={styles.fileSizer} aria-hidden="true">
          {filePaths.map((path) => (
            <span key={path} className={clsx(styles.file, styles.fileMeasure)}>
              <span className={styles.fileName}>{basename(path)}</span>
              {directories.has(path) && <span className={styles.directory}>{directories.get(path)}</span>}
            </span>
          ))}
        </div>
        <span ref={codeSizer} className={clsx(styles.fileSizer, styles.codeMeasure)} aria-hidden="true">
          M
        </span>
        <span ref={lineSizer} className={clsx(styles.fileSizer, styles.line)} aria-hidden="true">
          {items.reduce((maximum, usage) => Math.max(maximum, usage.line + 1), 1)}
        </span>
        <SplitGroup
          orientation="vertical"
          className={styles.split}
          storageKey={preview ? "openidea.usages.popupSplit.v1" : undefined}
          defaultLayout={preview ? { usages: 60, preview: 40 } : { usages: 100 }}
          onLayoutChange={() => {
            if (resizingPreviewHeight.current === null) return;
            cancelAnimationFrame(previewResizeFrame.current);
            previewResizeFrame.current = requestAnimationFrame(() => {
              if (resizingPreviewHeight.current !== null) previewPanel.current?.resize(resizingPreviewHeight.current);
            });
          }}
        >
          <SplitPanel id="usages" minSize={Math.min(rowHeight, 24)}>
            <div
              ref={body}
              className={styles.body}
              style={
                {
                  "--usages-height": `${rowCount * rowHeight}px`,
                } as CSSProperties
              }
            >
              <List
                items={items}
                getKey={(u) =>
                  `${u.path}:${u.line}:${u.col}:${u.sourceLocation?.range.end.line ?? u.line}:${u.sourceLocation?.range.end.col ?? u.endCol}`
                }
                activeIndex={current}
                onActiveChange={setActive}
                focusable={false}
                // With the preview shown the pointer can cross other rows on its way to the
                // preview: a click selects (the preview follows) and a double click opens.
                hoverSelects={!preview}
                rowHeight={rowHeight}
                aria-label="Usages"
                onActivate={(u, _, e) => {
                  if (preview && e.type === "click" && e.detail < 2) return;
                  pick(u);
                }}
                empty={
                  <div className={styles.empty}>
                    {filter
                      ? tx`Nothing matches '${filter}'`
                      : total
                        ? tx("No usages match the filters")
                        : loading
                          ? tx("Searching for usages…")
                          : tx("No usages found")}
                  </div>
                }
                renderItem={(u) => (
                  <div className={styles.row} data-testid="usage-row" data-path={u.path} data-line={u.line}>
                    <span className={styles.file} title={u.path}>
                      <Icon name={fileIconName(basename(u.path), u.path)} size={16} className={styles.icon} />
                      <span className={styles.fileName}>{basename(u.path)}</span>
                      {directories.has(u.path) && <span className={styles.directory}>{directories.get(u.path)}</span>}
                    </span>
                    <span className={styles.line}>{u.line + 1}</span>
                    <UsagePreview usage={u} />
                  </div>
                )}
              />
            </div>
          </SplitPanel>
          {preview && (
            <>
              <SplitHandle className={styles.previewDivider} aria-label={tx("Resize usages preview")} />
              <SplitPanel
                id="preview"
                panelRef={previewPanel}
                minSize={size?.preview ?? 5 * rowHeight}
                groupResizeBehavior="preserve-pixel-size"
              >
                <UsageCodePreview usage={items[current] ?? null} onLineHeight={setPreviewLineHeight} />
              </SplitPanel>
            </>
          )}
        </SplitGroup>
      </div>
    </Popup>
  );
}

const setMark = StateEffect.define<{ from: number; to: number } | null>();
const usageMark = Decoration.mark({ class: styles.previewMatch });
const usageLine = Decoration.line({ class: styles.previewLine });
const marks = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) {
      if (!e.is(setMark)) continue;
      if (!e.value) return Decoration.none;
      const line = tr.state.doc.lineAt(e.value.from);
      const ranges = [usageLine.range(line.from)];
      if (e.value.to > e.value.from) ranges.push(usageMark.range(e.value.from, e.value.to));
      return Decoration.set(ranges);
    }
    return value.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Read-only view of the usage's file around its line, the usage marked. */
function UsageCodePreview({ usage, onLineHeight }: { usage: Usage | null; onLineHeight: (height: number) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const [loaded, setLoaded] = useState<string | null>(null);
  const lineHeightReporter = useMemo(
    () =>
      EditorView.updateListener.of((update) => {
        if (update.geometryChanged) onLineHeight(update.view.defaultLineHeight);
      }),
    [onLineHeight],
  );

  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({ extensions: [marks, lineHeightReporter] }),
    });
    view.current = v;
    v.requestMeasure({ read: (editor) => editor.defaultLineHeight, write: (height) => onLineHeight(height) });
    return () => {
      v.destroy();
      view.current = null;
    };
  }, [lineHeightReporter, onLineHeight]);

  const path = usage?.path ?? null;
  useEffect(() => {
    if (!path) return;
    let alive = true;
    // Debounced so arrowing through the list doesn't load every file.
    const t = setTimeout(() => {
      void Promise.all([readFileLines(path), codePreviewExtensions(path)]).then(([lines, extensions]) => {
        if (!alive || !view.current) return;
        view.current.setState(
          EditorState.create({ doc: (lines ?? []).join("\n"), extensions: [extensions, marks, lineHeightReporter] }),
        );
        setLoaded(path);
      });
    }, 60);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [path, lineHeightReporter]);

  useEffect(() => {
    const v = view.current;
    if (!v || !usage || loaded !== usage.path) return;
    const doc = v.state.doc;
    if (usage.line >= doc.lines) return;
    const line = doc.line(usage.line + 1);
    const from = line.from + Math.min(usage.col, line.length);
    const to = line.from + Math.min(usage.endCol, line.length);
    v.dispatch({ effects: [setMark.of({ from, to }), EditorView.scrollIntoView(from, { y: "center" })] });
  }, [usage, loaded]);

  return (
    <div className={styles.preview} data-usages-preview role="region" aria-label={tx("Preview")}>
      <div ref={host} className={clsx(styles.previewEditor, loaded !== path && styles.previewHidden)} />
    </div>
  );
}
