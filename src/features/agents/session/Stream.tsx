import type { AgentEntry, AgentImage, AgentSearchHit, AgentTask, ConversationWidth } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { useFormFactor } from "@/platform/formFactor";
import { canRevealInFileManager, revealInFileManager, revealInFileManagerLabel } from "@/platform/fileManager";
import { formatMessage, tx, useTx } from "@/platform/i18n";
import {
  Button,
  copyMenuFor,
  EmptyState,
  Icon,
  IconButton,
  selectableText,
  showContextMenu,
  Spinner,
  tooltipAttrs,
  useSelectionBoundary,
  useSelectionVisibility,
} from "@/ui";
import { usePaneShown } from "@/workbench/contributions";
import clsx from "clsx";
import {
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useAgentSettings } from "@/platform/agentSettings";
import { clampSelectionToRow } from "./clampSelection";
import { ImageStrip } from "../ImageStrip";
import {
  entriesKey,
  isBusy,
  replyTimes,
  replyTurns,
  subagentWorking,
  turnNumbers,
  type ReplyTimes,
  type ReplyTurn,
  type SubagentEntry,
} from "../model";
import { isHiddenPermission } from "../permission";
import { selectionIn } from "../selection";
import styles from "../Session.module.css";
import { clearConversationJump } from "../historySearch";
import { useObservabilityUi } from "../observabilityModel";
import { agentIcon, loadEarlierEntries, useAgents } from "../store";
import { loadBoard, swarmBriefReply, useBoard, useSwarm } from "../swarm";
import { findRangeFilter, findWordRanges, formatClockTooltip, formatTimeDivider } from "../conversation";
import { usePaneHighlights } from "@/ui/paneHighlights";
import { computeTimeDividers, thoughtDurations, type TimeDivider } from "../timeline";
import {
  conversationRows,
  isProcessEntry,
  rowEntries,
  sameRow,
  streamedRow,
  type ConversationRow,
} from "./conversationRows";
import { firstEntry, firstTurn } from "../historyPage";
import { FindBar } from "./FindBar";
import { KeepFoldHeader, OpenFolds } from "./Folds";
import { Entry, UserMessage } from "./messages";
import { ProcessRun } from "./ProcessRows";
import { type QuestionAnswer } from "./QuestionForm";
import { samePropsExcept, useRowTask, type RowTask } from "./shared";
import { createStreamFollow } from "./streamFollow";
import { buildUserTurns, isVisibleUserMessage, PRELOAD_TURNS, TurnRail } from "./TurnRail";
import { EditCards } from "./toolEntries";
import { WorkingRow } from "./WorkingRow";

/**
 * Lets the rows of a long conversation skip rendering while off screen (`data-measured`, see
 * the CSS), so showing the tab again or restyling it costs what is on screen, not the whole
 * history. A row skips only once it was laid out: it keeps its real height, and scrolling up
 * doesn't jump (WebKit has no scroll anchoring). Rows near the view (`data-near`) always render.
 * A new width lays them out again once it settles; Find in Conversation (`enabled` false) needs
 * every row laid out.
 */
function unmarkRow(row: Element) {
  row.removeAttribute("data-measured");
  (row as HTMLElement).style.removeProperty("--row-height");
}

function unmarkMeasuredRows(el: HTMLElement) {
  for (const row of el.querySelectorAll(`:scope > .${styles.conversationRow}[data-measured]`)) {
    unmarkRow(row);
  }
}

/**
 * Records each unmarked row's laid-out height before enabling `content-visibility: auto`.
 * WebKit can skip recording a last-remembered size for off-screen rows (e.g. prepended batches)
 * and otherwise falls back to `120px`, shifting `scrollHeight` above the viewport.
 */
function markUnmeasuredRows(el: HTMLElement) {
  const rows = [...el.querySelectorAll<HTMLElement>(`:scope > .${styles.conversationRow}:not([data-measured])`)];
  if (!rows.length) return;
  const heights = rows.map((row) => Math.round(row.getBoundingClientRect().height));
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const height = heights[i]!;
    if (height > 0) row.style.setProperty("--row-height", `${height}px`);
    row.setAttribute("data-measured", "");
  }
}

/**
 * Effective inline width that conversation rows lay out to. In capped mode (Normal or Wide),
 * resizing a wide pane only shifts horizontal margins while every row stays at the same capped
 * width; comparing the row width avoids unmarking and synchronously re-laying out the whole
 * history on every resize settle.
 */
function effectiveRowWidth(el: HTMLElement): number {
  const row =
    el.querySelector<HTMLElement>(`:scope > .${styles.conversationRow}[data-near]`) ??
    el.querySelector<HTMLElement>(`:scope > .${styles.conversationRow}`);
  const rowWidth = row ? Math.round(row.getBoundingClientRect().width) : 0;
  return rowWidth > 0 ? rowWidth : el.clientWidth;
}

function useOffscreenRows(
  ref: RefObject<HTMLElement | null>,
  visible: boolean,
  enabled: boolean,
  conversationWidth: ConversationWidth,
  fontZoom: number,
  onRemeasure?: () => void,
) {
  // The row layout width, column mode and font zoom the marked rows were laid out at.
  const measured = useRef<{ width: number; conversationWidth: ConversationWidth; fontZoom: number } | null>(null);
  const onRemeasureRef = useRef(onRemeasure);
  useLayoutEffect(() => {
    onRemeasureRef.current = onRemeasure;
  });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!enabled) {
      measured.current = null;
      unmarkMeasuredRows(el);
      return;
    }
    if (!visible) return;
    const width = effectiveRowWidth(el);
    if (
      measured.current?.width === width &&
      measured.current.conversationWidth === conversationWidth &&
      measured.current.fontZoom === fontZoom
    )
      return;
    measured.current = { width, conversationWidth, fontZoom };
    unmarkMeasuredRows(el);
  }, [ref, visible, enabled, conversationWidth, fontZoom]);
  const visibleRef = useRef(visible);
  useLayoutEffect(() => {
    visibleRef.current = visible;
  }, [visible]);
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    let frame = 0;
    let timer: number | undefined;
    const mark = () => {
      if (!visibleRef.current) return;
      cancelAnimationFrame(frame);
      // The next frame lays the new rows out (and remembers their size); mark them after it.
      frame = requestAnimationFrame(() => {
        if (!visibleRef.current) return;
        frame = requestAnimationFrame(() => {
          if (!visibleRef.current) return;
          markUnmeasuredRows(el);
        });
      });
    };
    const remeasure = () => {
      if (!visibleRef.current || el.ownerDocument.visibilityState === "hidden") return false;
      const width = effectiveRowWidth(el);
      if (
        measured.current?.width === width &&
        measured.current.conversationWidth === conversationWidth &&
        measured.current.fontZoom === fontZoom
      )
        return false;
      measured.current = { width, conversationWidth, fontZoom };
      unmarkMeasuredRows(el);
      return true;
    };
    // Rows within a viewport of the view always render. WebKit on macOS can keep a row that
    // scrolled into view skipped after the offset moved without a user scroll (following the end
    // as a reply streams, the composer shrinking after a send): it paints blank, or keeps its
    // remembered height while the reply grows, so the end of the reply can't be scrolled to.
    const near =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(
            (records) => {
              if (!visibleRef.current) return;
              for (const { target, isIntersecting } of records) {
                if (isIntersecting) {
                  if (!target.hasAttribute("data-near")) target.setAttribute("data-near", "");
                } else if (target.hasAttribute("data-near")) {
                  target.removeAttribute("data-near");
                }
              }
            },
            { root: el, rootMargin: "100% 0px" },
          );
    const watched = new Set<Element>();
    const watch = () => {
      if (!near) return;
      for (const row of watched) {
        if (row.parentNode === el) continue;
        near.unobserve(row);
        watched.delete(row);
      }
      for (let i = 0; i < el.children.length; i++) {
        const row = el.children[i]!;
        if (!row.classList.contains(styles.conversationRow!) || watched.has(row)) continue;
        watched.add(row);
        near.observe(row);
      }
    };
    remeasure();
    watch();
    mark();
    const rows = new MutationObserver(() => {
      watch();
      mark();
    });
    rows.observe(el, { childList: true });
    // Earlier rows load in front of the first one shown, which then loses its author header while
    // it may be off-screen: lay it out again, or it keeps the height it had with the header.
    const authors = new MutationObserver((records) => {
      for (const { target } of records) if (target.parentNode === el) unmarkRow(target as Element);
      mark();
    });
    authors.observe(el, { subtree: true, attributes: true, attributeFilter: ["data-author"] });
    const resize = new ResizeObserver(() => {
      if (!visibleRef.current || el.ownerDocument.visibilityState === "hidden") return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (remeasure()) onRemeasureRef.current?.();
        mark();
      }, 200);
    });
    resize.observe(el);
    const doc = el.ownerDocument;
    const onVisibilityChange = () => {
      if (doc.visibilityState !== "visible" || !visibleRef.current) return;
      if (remeasure()) onRemeasureRef.current?.();
      mark();
    };
    doc.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      rows.disconnect();
      near?.disconnect();
      for (const row of watched) row.removeAttribute("data-near");
      authors.disconnect();
      resize.disconnect();
    };
  }, [ref, enabled, conversationWidth, fontZoom]);
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled || !visible) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        markUnmeasuredRows(el);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [ref, enabled, visible]);
  // Keep independent of `visible`: when a kept-alive tab hides, `data-selection` must stay until
  // the selection leaves and WebKit clears off-screen rows' highlights before skipping again.
  useSelectionVisibility(ref, enabled, `.${styles.conversationRow}`);
}

/**
 * Scrolls the conversation to `top`, first marking the rows a viewport around it `data-near`
 * (as `useOffscreenRows` would after the move). WebKit doesn't repaint a row that skipped
 * rendering when it turns visible after the offset jumped there: the view stays blank until the
 * next change to the conversation (sending from far up, then waiting for the reply).
 */
function scrollStreamTo(el: HTMLElement, top: number) {
  revealRowsAt(el, top);
  el.scrollTop = top;
}

export function revealRowsAt(el: HTMLElement, top: number) {
  const view = el.clientHeight;
  const target = Math.max(0, Math.min(top, el.scrollHeight - view));
  if (Math.abs(target - el.scrollTop) <= view) return;
  const origin = el.getBoundingClientRect().top - el.scrollTop;
  const rows = el.querySelectorAll(`:scope > .${styles.conversationRow}`);
  const toMark: Element[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const box = row.getBoundingClientRect();
    if (box.top - origin > target + 2 * view) continue;
    if (box.bottom - origin < target - view) break;
    if (!row.hasAttribute("data-near")) toMark.push(row);
  }
  for (const row of toMark) row.setAttribute("data-near", "");
}

/** The first row the view shows and its box in the view; the rows are laid out in order. */
function firstShownRow(el: HTMLElement): { row: Element; top: number; height: number } | null {
  const rows = el.querySelectorAll(`:scope > .${styles.conversationRow}`);
  if (!rows.length) return null;
  const view = el.getBoundingClientRect().top;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.getBoundingClientRect().bottom > view) hi = mid;
    else lo = mid + 1;
  }
  const row = rows[lo]!;
  const box = row.getBoundingClientRect();
  if (box.bottom <= view) return null;
  return { row, top: box.top - view, height: box.height };
}

/** Images remain visible beside the work's folded summary, without duplicating them when it opens. */
function toolImages(row: ConversationRow): AgentImage[] {
  return rowEntries(row).flatMap((entry) => (entry.type === "tool" ? (entry.images ?? []) : []));
}

interface StreamProps {
  task: AgentTask;
  entries: AgentEntry[] | null;
  /** Bumped when streamed text grew `entries` in place: read it again. */
  revision: number;
  loadError?: string | null;
  /** The card of the subagent whose conversation this is; `null`: the task's own. */
  subagent: SubagentEntry | null;
  rootCardIndex?: number;
  onOpenSubagent: (id: string) => void;
  traceEntry?: number;
  searchJump?: { entryIndex: number; query: string; seq: number } | null;
  initialFindQuery?: string;
  subagentTitles?: ReadonlyMap<string, string>;
  onJumpSearchHit?: (hit: AgentSearchHit, query: string) => void;
  finding: boolean;
  /** Bumped by Find in Conversation: focus the find field again. */
  findFocus: number;
  /** Bumped by Go to Turn…: open and focus the conversation turn outline. */
  turnsRequest?: number;
  fontZoom: number;
  onCloseFind: () => void;
  /** Answers in flight, kept across entry reloads so a refresh doesn't lose what was typed. */
  drafts: RefObject<Map<string, QuestionAnswer[]>>;
}

/** Entries rendered at a time when a conversation opens at its end. */
const ENTRY_BATCH = 40;
const PHONE_INITIAL_ENTRIES = 12;
/**
 * Ceiling on background history preloading while following the end. Larger multi-thousand-entry
 * conversations stop once this tail budget is mounted (provided the viewport is already filled)
 * and load earlier batches on demand when scrolling up, jumping via the turn rail, or searching.
 */
const BACKGROUND_LOAD_MAX_ENTRIES = 600;
const BACKGROUND_LOAD_MAX_ROWS = 240;
/** How long a conversation stays behind other tabs before it drops the entries painted above its tail. */
const HIDDEN_TRIM_MS = 30_000;

function scrollsY(el: Element): boolean {
  if (el.scrollHeight - el.clientHeight <= 1) return false;
  const overflow = getComputedStyle(el).overflowY;
  return overflow === "auto" || overflow === "scroll";
}

/** The innermost container under `target` that scrolls vertically: a tool output, a run of calls, or `root`. */
function scrollOwner(target: EventTarget | null, root: HTMLElement): HTMLElement {
  for (let el = target instanceof Element ? target : null; el && el !== root; el = el.parentElement) {
    if (el instanceof HTMLElement && scrollsY(el)) return el;
  }
  return root;
}

/** Whether a container inside `root` under `target` can still scroll up. */
function scrollsUpInside(target: EventTarget | null, root: HTMLElement): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== root; el = el.parentElement) {
    if (el.scrollTop > 0 && scrollsY(el)) return true;
  }
  return false;
}

/** A wheel gesture's events arrive closer together than this; a pause starts a new one. */
const WHEEL_GESTURE_MS = 150;

/** Keeps a double- or triple-click selection within the message it was made in. */
function clampMultiClick(target: EventTarget) {
  if (!(target instanceof Element)) return;
  // A reply shares its row with the timestamp, actions and optional Swarm button.
  const boundary = target.closest(`.${styles.agentCard}, .${styles.conversationRow}`);
  if (boundary) clampSelectionToRow(document.getSelection(), boundary);
}

/** Interactive controls inside a row handle clicks of their own, not a scrollbar or selection drag. */
function isInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest("button, input, textarea, select, label, summary, a, [role='button'], [contenteditable]") !== null
  );
}

const isProcessOrHidden = (entry: AgentEntry) => isProcessEntry(entry) || isHiddenPermission(entry);

/** Tail slice painted when a scrolled-up stream unmounted, keyed by the store's `scrollPositions` map. */
const savedWindow = new WeakMap<object, Map<string, { from: number; tail: number }>>();

/** First entry index painted for a `shown` tail cap, keeping a leading process run intact. */
function historyStart(entries: readonly AgentEntry[], shown: number): number {
  let start = Math.max(0, entries.length - shown);
  // Keep a process run intact so prepending never replaces the anchored row.
  while (start > 0 && isProcessOrHidden(entries[start]!) && isProcessOrHidden(entries[start - 1]!)) start--;
  return start;
}

/**
 * Next `shown` cap after one batch. Keeping a process run intact can already paint more than
 * `shown` entries, so step past what is actually painted (`entries.length - start`) rather than
 * `shown`; otherwise a process run longer than `ENTRY_BATCH` leaves `start` unchanged and stalls.
 */
function nextShownBatch(entries: readonly AgentEntry[] | null, shown: number): number {
  if (!entries) return shown + ENTRY_BATCH;
  const painted = Math.max(shown, entries.length - historyStart(entries, shown));
  return painted < ENTRY_BATCH ? ENTRY_BATCH : painted + ENTRY_BATCH;
}

export function Stream({
  loadError,
  task,
  entries,
  revision,
  subagent,
  rootCardIndex,
  onOpenSubagent,
  traceEntry,
  searchJump,
  initialFindQuery,
  subagentTitles,
  onJumpSearchHit,
  finding: findOpen,
  findFocus,
  turnsRequest,
  fontZoom,
  onCloseFind,
  drafts,
}: StreamProps) {
  const ref = useRef<HTMLDivElement>(null);
  // Hidden behind another tab, it has no layout to scroll; shown again, it follows the end again.
  const visible = usePaneShown();
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const initialBatch = phone ? PHONE_INITIAL_ENTRIES : ENTRY_BATCH;
  const finding = findOpen && visible;
  useSelectionBoundary(ref);
  const [openFolds] = useState(() => new Map<string, boolean>());
  const key = entriesKey(task.id, subagent?.id ?? null);
  const offset = firstEntry(entries);
  const child = subagent?.id ?? null;
  const positions = useAgents.getState().scrollPositions;
  const [follow] = useState(() => createStreamFollow(key, positions, entries === null));
  const restored = useRef(false);
  const pending = useAgents((s) => (subagent ? undefined : s.pendingPrompts.get(task.id)));
  const previousPending = useRef(pending);
  useEffect(() => {
    if (finding && offset) void loadEarlierEntries(task.id, child, 0);
  }, [finding, offset, task.id, child]);
  const previousLength = useRef(offset + (entries?.length ?? 0));
  /** Scrolled away from the end: offer one click back to the latest message. */
  const [away, setAway] = useState(false);
  const awayRef = useRef(false);
  const setAwayIfChanged = useCallback((next: boolean) => {
    if (awayRef.current === next) return;
    awayRef.current = next;
    setAway(next);
  }, []);
  const [activeTurnRow, setActiveTurnRow] = useState<number | null>(null);
  // Opened at the end, the last entries come first and the earlier ones follow in batches:
  // reopening a long conversation paints at once. A kept offset restores only the tail slice
  // that was painted before unmount (bounded by the background cap when no slice was recorded),
  // avoiding a full-history mount and keeping `scrollTop` relative to the same starting row.
  const [shown, setShown] = useState(() => {
    if (positions.get(key)?.stick !== false) return initialBatch;
    const saved = savedWindow.get(positions)?.get(key);
    if (!saved) return BACKGROUND_LOAD_MAX_ENTRIES;
    return entries ? Math.max(initialBatch, offset + entries.length - saved.from) : saved.tail;
  });
  const start = finding || !entries ? 0 : historyStart(entries, shown);
  const latest = useRef({ entries, start, visible, finding });
  const paintedRowCount = useRef(0);
  const preloadStart = useRef(0);
  useLayoutEffect(() => {
    latest.current = { entries, start, visible, finding };
    if (finding || !visible) follow.resetInput();
  });
  const canAutoLoadMore = useCallback(() => {
    const el = ref.current;
    const { entries: list, start: currentStart } = latest.current;
    if (!list || currentStart <= 0) return false;
    if (el && el.clientHeight > 0 && el.scrollHeight > 0 && el.scrollHeight <= el.clientHeight) return true;
    // Paint the latest replies first on a phone, then fill one batch. Older rows wait for scroll, jump or find.
    if (phone) return list.length - currentStart < ENTRY_BATCH;
    return (
      currentStart > preloadStart.current &&
      list.length - currentStart < BACKGROUND_LOAD_MAX_ENTRIES &&
      paintedRowCount.current < BACKGROUND_LOAD_MAX_ROWS
    );
  }, [phone]);
  const dragging = useRef(false);
  /** True only when the pointer went down on the scroll container itself (e.g. its scrollbar), not message text. */
  const scrollbarDragging = useRef(false);
  const touchY = useRef<number | null>(null);
  const stopFollowing = useCallback(
    (target: EventTarget | null, rootOnly = false) => {
      const el = ref.current;
      if (!el || el.scrollHeight <= el.clientHeight || (!rootOnly && scrollsUpInside(target, el))) return;
      follow.release(el.scrollTop);
    },
    [follow],
  );
  const pinEnd = useCallback(
    (el: HTMLElement) => {
      scrollStreamTo(el, el.scrollHeight);
      follow.save(el.scrollTop, true);
    },
    [follow],
  );
  /**
   * Blank space after the conversation that keeps the reader's place: the header of a section
   * folded near the end, or the row at the top of the view when the content below it gets
   * shorter. It is only ever what the view shows below the content: scrolling up or new rows
   * take it back without moving anything.
   */
  const slack = useRef(0);
  // The paddings are fixed by the design tokens; reading them through getComputedStyle on
  // every scroll event forced style recalc, so remember them for this stream element.
  const paddingBottom = useRef<number | null>(null);
  const paddingTop = useRef<number | null>(null);
  const updateJumpVisibility = useCallback(
    (el: HTMLElement) => {
      // An upward gesture releases following before anything moves. Only offer a jump
      // when there is actual content below the viewport, excluding the fold spacer.
      const next =
        !follow.position.stick &&
        el.scrollHeight - el.clientHeight - el.scrollTop >
          (paddingBottom.current ?? (paddingBottom.current = parseFloat(getComputedStyle(el).paddingBottom) || 0)) +
            slack.current +
            1;
      setAwayIfChanged(next);
    },
    [follow, setAwayIfChanged],
  );
  // Earlier entries are prepended above the view: remember where the first painted row is
  // so the content stays put and the scrollbar doesn't jump under the pointer.
  const anchor = useRef<{ el: Element; top: number; start: number } | null>(null);
  const loadEarlier = useCallback(() => {
    const el = ref.current;
    const { start: currentStart, visible: isVisible } = latest.current;
    if (!isVisible || !el || dragging.current || anchor.current || latest.current.finding) return;
    const list = latest.current.entries;
    if (!list) return;
    if (currentStart === 0) {
      // Keep the painted suffix fixed until the new page arrives. Reveal it with the same
      // anchored batches as local history, never prefetch across the network at the bottom.
      if (!firstEntry(list) || (el.scrollHeight > el.clientHeight && el.scrollTop >= 120)) return;
      setShown(list.length);
      void loadEarlierEntries(task.id, child);
      return;
    }
    const first = el.firstElementChild;
    if (first)
      anchor.current = { el: first, top: first.getBoundingClientRect().top, start: firstEntry(list) + currentStart };
    startTransition(() => setShown((n) => nextShownBatch(latest.current.entries, n)));
  }, [child, task.id]);
  const loadTimer = useRef<number | null>(null);
  /** Load the next batch once the user stops scrolling near the top. */
  const loadWhenStill = useCallback(() => {
    if (loadTimer.current !== null) window.clearTimeout(loadTimer.current);
    loadTimer.current = window.setTimeout(() => {
      loadTimer.current = null;
      loadEarlier();
    }, 120);
  }, [loadEarlier]);
  useEffect(() => {
    const down = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node) || isInteractiveTarget(event.target)) return;
      dragging.current = true;
      scrollbarDragging.current = event.target === ref.current;
      if (loadTimer.current !== null) {
        window.clearTimeout(loadTimer.current);
        loadTimer.current = null;
      }
    };
    const up = () => {
      if (!dragging.current) return;
      dragging.current = false;
      scrollbarDragging.current = false;
      if (
        ref.current &&
        ((follow.position.stick && canAutoLoadMore()) ||
          ref.current.scrollHeight <= ref.current.clientHeight ||
          ref.current.scrollTop < 120)
      )
        loadWhenStill();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("blur", up);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("blur", up);
      if (loadTimer.current !== null) {
        window.clearTimeout(loadTimer.current);
        loadTimer.current = null;
      }
    };
  }, [canAutoLoadMore, loadWhenStill, follow]);
  useEffect(() => {
    // Following the end, paint earlier batches in the background up to the tail budget (or
    // until folded rows fill the viewport). A user who scrolled away gets earlier entries only
    // after stopping near the top (`loadWhenStill`), or when folded rows do not yet fill the
    // viewport, so the scrollbar is not resized mid-drag. A hidden tab paints nothing more.
    if (!visible || finding || dragging.current) return;
    if (start === 0) {
      const el = ref.current;
      if (
        offset &&
        el &&
        el.clientHeight > 0 &&
        (el.scrollHeight <= el.clientHeight || (!follow.position.stick && el.scrollTop < 120))
      )
        loadWhenStill();
      return;
    }
    if (follow.position.stick) {
      if (canAutoLoadMore()) loadEarlier();
    } else if (ref.current && (ref.current.scrollHeight <= ref.current.clientHeight || ref.current.scrollTop < 120)) {
      loadWhenStill();
    }
  }, [canAutoLoadMore, loadEarlier, loadWhenStill, start, visible, offset, finding, follow]);
  useEffect(() => {
    // A conversation read to its end gives back the history painted above its recent entries
    // once it stays behind other tabs: a few kept-alive tabs would otherwise hold every turn
    // as DOM. One scrolled away keeps its reading window, trimming only unviewed history
    // expanded far above the viewport (e.g. after jumping earlier and scrolling back down).
    if (visible) return;
    const timer = window.setTimeout(() => {
      const stream = ref.current;
      if (!stream) return;
      // A row can still hold an unsent edit or a selection after scrolling to the end.
      if (
        stream.querySelector(`.${styles.editCard}`) ||
        stream.contains(stream.ownerDocument.activeElement) ||
        selectionIn(stream)
      )
        return;
      if (follow.position.stick) {
        setShown(ENTRY_BATCH);
        return;
      }
      const list = latest.current.entries;
      if (!list) return;
      const painted = list.length - latest.current.start;
      if (painted <= BACKGROUND_LOAD_MAX_ENTRIES) return;
      const entryAttr = shownRow.current?.row.getAttribute("data-entry-index");
      if (!entryAttr) return;
      const visibleLocal = Number(entryAttr) - firstEntry(list);
      if (!Number.isFinite(visibleLocal) || visibleLocal < 0) return;
      const needed = Math.max(BACKGROUND_LOAD_MAX_ENTRIES, list.length - visibleLocal + ENTRY_BATCH);
      if (needed < painted) setShown(needed);
    }, HIDDEN_TRIM_MS);
    return () => window.clearTimeout(timer);
  }, [visible, follow]);
  const { toolCalls, conversationWidth } = useAgentSettings();
  const setSlack = useCallback((px: number) => {
    slack.current = px;
    if (px) ref.current?.style.setProperty("--stream-slack", `${px}px`);
    else ref.current?.style.removeProperty("--stream-slack");
  }, []);
  const trimSlack = useCallback(() => {
    const el = ref.current;
    if (!el || slack.current === 0) return;
    const content = el.scrollHeight - slack.current;
    const next = Math.max(0, Math.min(slack.current, Math.ceil(el.scrollTop + el.clientHeight - content)));
    if (next !== slack.current) setSlack(next);
  }, [setSlack]);
  /**
   * Away from the end, the row at the top of the view stays where it is when rows change height
   * (WebKit has no scroll anchoring): a reasoning that folds once the next call arrives, a lone
   * call joining a run. Content that gets shorter below leaves blank room rather than pulling
   * the view down. A scroll by anything else since the row was taken just takes the row again.
   */
  const shownRow = useRef<{
    row: Element;
    top: number;
    height: number;
    scrollTop: number;
  } | null>(null);
  const holdShownRow = useCallback(
    (force = false) => {
      const el = ref.current;
      if (!el) return;
      if (follow.position.stick) {
        shownRow.current = null;
        return;
      }
      // Keep the anchor across hidden tabs and occluded native window tabs so any height change
      // while hidden (e.g. a resize or folded row) restores the same visible row on return.
      if (!latest.current.visible || el.ownerDocument.visibilityState === "hidden") return;
      const held = shownRow.current;
      shownRow.current = null;
      if (held?.row.isConnected && !dragging.current) {
        // Content that got shorter below clamps the offset to the new end; check before `trimSlack`
        // shrinks `scrollHeight` on an upward user scroll.
        const preTrimMaxScroll = el.scrollHeight - el.clientHeight;
        const clamped =
          preTrimMaxScroll < held.scrollTop - 0.5 &&
          el.scrollTop < held.scrollTop &&
          el.scrollTop >= preTrimMaxScroll - 1;
        if (force || el.scrollTop === held.scrollTop || clamped) {
          const box = held.row.getBoundingClientRect();
          const padTop = paddingTop.current ?? (paddingTop.current = parseFloat(getComputedStyle(el).paddingTop) || 0);
          const collapsedPastTop = held.top < 0 && box.height < held.height - 0.5 && held.top + box.height <= padTop;
          const desiredTop = collapsedPastTop ? padTop : held.top;
          const moved = box.top - el.getBoundingClientRect().top - desiredTop;
          if (Math.abs(moved) >= 1) {
            const maxContentScroll = Math.max(0, el.scrollHeight - slack.current - el.clientHeight);
            const rawTarget = Math.max(0, el.scrollTop + moved);
            const target = collapsedPastTop ? Math.min(rawTarget, maxContentScroll) : rawTarget;
            const short = Math.ceil(target + el.clientHeight - el.scrollHeight);
            if (short > 0) setSlack(slack.current + short);
            el.scrollTop = target;
            follow.save(el.scrollTop, false);
          }
        }
      }
      // Rows that grew back below, or an upward scroll, take the room left for them.
      trimSlack();
      updateJumpVisibility(el);
      const shown = firstShownRow(el);
      shownRow.current = shown && { ...shown, scrollTop: el.scrollTop };
    },
    [follow, setSlack, trimSlack, updateJumpVisibility],
  );
  /** Re-anchor or follow the end after returning from a hidden tab, occluded window tab, or debounced remeasure. */
  const restoreOnReveal = useCallback(
    (resetSeenHeight = false) => {
      const el = ref.current;
      if (!el || !latest.current.visible || el.ownerDocument.visibilityState === "hidden") return;
      if (resetSeenHeight) follow.resetLayout();
      if (follow.position.stick) {
        if (!dragging.current && slack.current === 0) {
          pinEnd(el);
        }
        updateJumpVisibility(el);
      } else {
        if (!shownRow.current?.row.isConnected && Math.abs(el.scrollTop - follow.position.top) >= 1) {
          scrollStreamTo(el, follow.position.top);
        }
        holdShownRow(true);
      }
    },
    [follow, holdShownRow, pinEnd, updateJumpVisibility],
  );
  useOffscreenRows(ref, visible, !finding, conversationWidth, fontZoom, restoreOnReveal);
  /** Take the row at the top of the view again, after a scroll that is meant. */
  const takeShownRow = useCallback(() => {
    shownRow.current = null;
    holdShownRow();
  }, [holdShownRow]);
  const scrollTowardEnd = useCallback(
    (target: EventTarget | null, pixels = 0) => {
      const el = ref.current;
      if (!el || scrollOwner(target, el) !== el) return;
      // A spacer can hold the reader at the scroll limit without a native scroll event.
      if (slack.current) {
        shownRow.current = null;
        setSlack(0);
      }
      follow.towardEnd(el, pixels);
      if (follow.position.stick) {
        shownRow.current = null;
        if (!dragging.current && el.scrollHeight - el.clientHeight - el.scrollTop > 1) pinEnd(el);
      }
      updateJumpVisibility(el);
    },
    [follow, pinEnd, setSlack, updateJumpVisibility],
  );
  /** A diagram that drew after the last streamed chunk grows the conversation: keep following. */
  const onDiagramDrawn = useCallback(() => {
    const el = ref.current;
    if (!el || !latest.current.visible || el.ownerDocument.visibilityState === "hidden") return;
    if (follow.position.stick && !dragging.current && slack.current === 0) {
      pinEnd(el);
    }
    updateJumpVisibility(el);
  }, [follow, pinEnd, updateJumpVisibility]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || entries === null || !visible) return;
    const end = offset + entries.length;
    const truncated = end < previousLength.current;
    const appended = end - previousLength.current;
    // A message the user just sent: back to the end, where it shows, wherever they had scrolled.
    const sent =
      (pending && pending !== previousPending.current) ||
      (previousLength.current > 0 &&
        appended > 0 &&
        entries
          .slice(Math.max(0, previousLength.current - offset))
          .some((e) => e.type === "user" && e.text !== previousPending.current?.text));
    previousPending.current = pending;
    previousLength.current = end;
    if (sent) {
      if (slack.current !== 0) setSlack(0);
      follow.resume(el, latest.current.finding ? null : "send");
      setAwayIfChanged(false);
      setActiveTurnRow(null);
      return;
    }
    if (appended > 0 && !follow.position.stick && latest.current.start > 0) {
      setShown((n) => (Number.isFinite(n) ? n + appended : n));
    }
    if ((truncated || entries.length === 0) && el.scrollHeight - el.scrollTop - el.clientHeight < 40) {
      if (slack.current !== 0) setSlack(0);
      follow.resume(el);
      setAwayIfChanged(false);
    }
  }, [follow, entries, revision, pending, visible, setSlack, offset, setAwayIfChanged]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || entries === null || !visible) return;
    if (follow.position.stick) {
      if (!dragging.current) {
        const content = el.scrollHeight - slack.current;
        if (slack.current === 0 || content - el.clientHeight > el.scrollTop) {
          if (slack.current !== 0) setSlack(0);
          // Already at the end: skip the write, which costs a layout on every streamed chunk.
          if (Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) > 1) pinEnd(el);
          else follow.save(el.scrollTop, true);
        } else {
          trimSlack();
        }
      }
    } else {
      trimSlack();
      if (!restored.current) scrollStreamTo(el, follow.position.top);
    }
    restored.current = true;
    updateJumpVisibility(el);
  });
  useLayoutEffect(() => {
    // Prepending earlier entries moved the first painted row down: follow it, so the same
    // text stays on screen. Rows appended below leave it in place and shift nothing.
    const scroller = ref.current;
    const from = anchor.current;
    if (!scroller || !from) return;
    if (!from.el.isConnected || offset + start > from.start) {
      anchor.current = null;
      return;
    }
    // Keep the anchor alive across urgent renders that commit before the `startTransition` prepend.
    if (offset + start === from.start) {
      from.top = from.el.getBoundingClientRect().top;
      return;
    }
    anchor.current = null;
    if (follow.position.stick && !dragging.current) return;
    const delta = from.el.getBoundingClientRect().top - from.top;
    if (Math.abs(delta) >= 0.5) {
      scroller.scrollTop += delta;
      follow.save(scroller.scrollTop);
    }
    updateJumpVisibility(scroller);
  });
  const wasVisible = useRef(visible);
  useLayoutEffect(() => {
    const revealed = !wasVisible.current && visible;
    wasVisible.current = visible;
    if (revealed) restoreOnReveal(true);
  }, [visible, restoreOnReveal]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const doc = el.ownerDocument;
    const onVisibilityChange = () => {
      if (doc.visibilityState === "visible") restoreOnReveal(true);
    };
    doc.addEventListener("visibilitychange", onVisibilityChange);
    return () => doc.removeEventListener("visibilitychange", onVisibilityChange);
  }, [restoreOnReveal]);
  useLayoutEffect(() => {
    holdShownRow();
  });
  /**
   * A row that grew after its render (a code block highlighted, a diagram or image laid out)
   * while the view follows the end: back to the end. Only when nothing moved the offset since it
   * was last at the end, or a send still owns the position through a layout clamp.
   */
  const followGrowth = useCallback(() => {
    const el = ref.current;
    const { visible: isVisible, finding: isFinding } = latest.current;
    if (!el || !isVisible || el.ownerDocument.visibilityState === "hidden" || isFinding) return;
    if (dragging.current || slack.current !== 0) return;
    if (!follow.canFollowGrowth(el)) return;
    if (el.scrollHeight - el.clientHeight - el.scrollTop < 1) return;
    pinEnd(el);
    updateJumpVisibility(el);
  }, [follow, pinEnd, updateJumpVisibility]);
  useEffect(() => {
    // A row also changes height on its own (a reasoning folding when its turn moves on, text
    // revealed at a pace, an image loading): before it paints.
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(() => {
      if (!latest.current.visible || el.ownerDocument.visibilityState === "hidden") return;
      holdShownRow();
      followGrowth();
    });
    const observed = new WeakSet<Element>();
    const watch = () => {
      for (let i = 0; i < el.children.length; i++) {
        const row = el.children[i]!;
        if (row.classList.contains(styles.conversationRow!) && !observed.has(row)) {
          observed.add(row);
          resize.observe(row);
        }
      }
    };
    watch();
    const rows = new MutationObserver(watch);
    rows.observe(el, { childList: true });
    return () => {
      rows.disconnect();
      resize.disconnect();
    };
  }, [followGrowth, holdShownRow]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (!latest.current.visible || el.ownerDocument.visibilityState === "hidden") return;
      trimSlack();
      if (follow.position.stick && !dragging.current && slack.current === 0) {
        pinEnd(el);
      } else if (!follow.position.stick && el.scrollHeight <= el.clientHeight && !dragging.current) loadWhenStill();
      updateJumpVisibility(el);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (restored.current) {
        const top =
          latest.current.visible && el.ownerDocument.visibilityState !== "hidden" ? el.scrollTop : follow.position.top;
        // Read back the same suffix if the conversation is loaded again, not this offset in a newer tail.
        follow.save(top, follow.position.stick, firstEntry(latest.current.entries) + latest.current.start);
        if (follow.position.stick) {
          savedWindow.get(positions)?.delete(key);
        } else if (latest.current.entries) {
          let byKey = savedWindow.get(positions);
          if (!byKey) {
            byKey = new Map();
            savedWindow.set(positions, byKey);
          }
          byKey.set(key, {
            from: firstEntry(latest.current.entries) + latest.current.start,
            tail: Math.max(initialBatch, latest.current.entries.length - latest.current.start),
          });
        }
      }
    };
  }, [follow, initialBatch, key, loadWhenStill, pinEnd, positions, trimSlack, updateJumpVisibility]);
  /**
   * The wheel scrolls the innermost container under the pointer, and only that one: a run of
   * calls from its headers, a tool output from its text, the conversation elsewhere. A container
   * at its edge doesn't hand the rest to the conversation; a gesture stays with the container
   * it started in.
   */
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let gesture: { owner: HTMLElement; at: number } | null = null;
    const onWheel = (e: WheelEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey) return;
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const now = performance.now();
      const latched = gesture && now - gesture.at < WHEEL_GESTURE_MS && gesture.owner.isConnected;
      const owner = latched ? gesture!.owner : scrollOwner(e.target, el);
      gesture = { owner, at: now };
      if (owner !== el) {
        const room = e.deltaY < 0 ? owner.scrollTop : owner.scrollHeight - owner.clientHeight - owner.scrollTop;
        if (room <= 1) e.preventDefault();
        else if (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL && Math.abs(e.deltaY) > room) {
          // A single trackpad delta can cross the edge before the next wheel event.
          e.preventDefault();
          owner.scrollTop += Math.sign(e.deltaY) * room;
        }
        return;
      }
      wheelScrolling.current = true;
      if (wheelIdleTimer.current !== null) window.clearTimeout(wheelIdleTimer.current);
      wheelIdleTimer.current = window.setTimeout(() => {
        wheelIdleTimer.current = null;
        wheelScrolling.current = false;
      }, 150);
      if (e.deltaY < 0) stopFollowing(owner, owner === el);
      else if (e.deltaY > 0) scrollTowardEnd(owner, e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? e.deltaY : 0);
      else follow.resetInput(true);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [follow, scrollTowardEnd, stopFollowing]);
  /**
   * The reader opened or closed a section: put its header back where it was, in the run or
   * output that scrolls it and then in the conversation. Following stops when that leaves any
   * of the end out of view, so the next chunk doesn't pull the header away.
   */
  const keepFoldHeader = useCallback(
    (header: HTMLElement, top: number) => {
      const el = ref.current;
      if (!el?.contains(header)) return;
      // Opened, the section fills the room left by an earlier fold first.
      trimSlack();
      for (let s = header.parentElement; s; s = s.parentElement) {
        const moved = header.getBoundingClientRect().top - top;
        if (Math.abs(moved) < 1) break;
        if (s === el) {
          const short = Math.ceil(el.scrollTop + moved + el.clientHeight - el.scrollHeight);
          if (short > 0) setSlack(slack.current + short);
          el.scrollTop += moved;
          break;
        }
        if (scrollsY(s)) s.scrollTop += moved;
      }
      if (follow.position.stick && el.scrollHeight - el.scrollTop - el.clientHeight >= 1) {
        follow.release(el.scrollTop);
      }
      follow.measure(el, slack.current);
      updateJumpVisibility(el);
      takeShownRow();
    },
    [follow, setSlack, takeShownRow, trimSlack, updateJumpVisibility],
  );
  /** Back to the end of the stream; following resumes from there. */
  const jumpToLatest = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (slack.current !== 0) setSlack(0);
    shownRow.current = null;
    follow.resume(el);
    const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
    if (gap > el.clientHeight) {
      pinEnd(el);
      // Zoomed WebKit can leave the composited viewport blank after jumping over
      // skipped rows. Invalidate the scroll layer once they have been laid out.
      requestAnimationFrame(() => {
        if (ref.current !== el || !follow.position.stick || el.scrollTop !== follow.position.top) return;
        const top = el.scrollTop;
        el.scrollTop = top - 1;
        el.scrollTop = top;
      });
    } else if (typeof el.scrollTo === "function") el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    else pinEnd(el);
    setAwayIfChanged(false);
    setActiveTurnRow(null);
    el.focus({ preventScroll: true });
  }, [follow, pinEnd, setSlack, setAwayIfChanged]);
  // Forks and undo apply to the task's own turns, not a subagent's conversation.
  // Streaming appends only change agent text, thoughts and tool output.
  const turns = useMemo(() => (entries && !subagent ? turnNumbers(entries) : null), [entries, subagent]);
  const turnCount = turns ? firstTurn(entries) + turns.size : 0;
  const replies = useMemo(() => (entries && !subagent ? replyTurns(entries) : null), [entries, subagent]);
  const swarm = useSwarm(!subagent && task.swarm?.member === "coordinator" ? task.swarm.swarmId : null);
  const board = useBoard(swarm?.id);
  const swarmId = swarm?.id;
  const teamFormed = !!swarm && swarm.members.length > 1;
  useEffect(() => {
    if (visible && swarmId && teamFormed && !board) void loadBoard(swarmId).catch(() => {});
  }, [visible, swarmId, teamFormed, board]);
  const briefReply = useMemo(
    () => (swarm && board && replies ? swarmBriefReply(swarm, board, replies) : undefined),
    [swarm, board, replies],
  );
  const members = swarm?.members.filter((member) => member.name !== "coordinator" && !member.removed).length ?? 0;
  const times = useMemo(() => (entries && !subagent ? replyTimes(entries) : null), [entries, subagent]);
  const thinking = useMemo(() => (entries ? thoughtDurations(entries) : null), [entries]);
  const busy = subagent ? subagentWorking(subagent.status) : isBusy(task.status);
  const rowTask = useRowTask(task);
  const lastIndex = entries ? entries.length - 1 : -1;
  // Keep the row stable when earlier history is prepended; its author can move with the work.
  const rows = useMemo(() => {
    if (!entries) return [];
    return conversationRows(entries, start, toolCalls === "grouped");
  }, [entries, start, toolCalls]);
  const timeDividers = useMemo(() => {
    if (!entries) return null;
    return computeTimeDividers(entries, rows, toolCalls === "grouped", subagent?.startedMs ?? null);
  }, [entries, rows, toolCalls, subagent?.startedMs]);
  paintedRowCount.current = rows.length;
  const authorHeaders = useMemo(() => {
    const headers = new Set<number>();
    const byAgent = (row: ConversationRow) =>
      row.kind !== "entry" ||
      (row.entry.type !== "user" &&
        row.entry.type !== "subagent" &&
        !(row.entry.type === "message" && row.entry.incoming));
    rows.forEach((row, i) => {
      const previous = rows[i - 1];
      if (byAgent(row) && (!previous || !byAgent(previous))) headers.add(row.index);
    });
    return headers;
  }, [rows]);
  const providers = useAgents((s) => s.providers);
  // Latest plan progress and 1-based turn index for each process row.
  const { runPlans, runTurns } = useMemo(() => {
    const plans = new Map<number, { done: number; total: number }>();
    const turnMap = new Map<number, number>();
    if (!entries?.length) return { runPlans: plans, runTurns: turnMap };
    let latestPlan: { done: number; total: number } | null = null;
    const pendingRuns: number[] = [];
    // Seed currentTurn from the latest non-steered prompt before the rendered slice so a
    // ProcessRun whose prompt is scrolled out of the initial window still maps to its real turn.
    let currentTurn = firstTurn(entries);
    const firstRowIndex = rows[0]?.index ?? 0;
    for (let i = firstRowIndex - 1; i >= 0; i--) {
      const e = entries[i];
      if (e?.type === "user" && !e.steered) {
        const zeroBasedTurn = turns?.get(i);
        currentTurn = zeroBasedTurn !== undefined ? zeroBasedTurn + 1 : 1;
        break;
      }
    }
    const flushTurn = () => {
      if (latestPlan) {
        for (const idx of pendingRuns) plans.set(idx, latestPlan);
      }
      latestPlan = null;
      pendingRuns.length = 0;
    };
    for (const row of rows) {
      if (row.kind === "entry" && row.entry.type === "user" && !row.entry.steered) {
        flushTurn();
        const zeroBasedTurn = turns?.get(row.index);
        currentTurn = zeroBasedTurn !== undefined ? zeroBasedTurn + 1 : currentTurn + 1;
      } else if (row.kind === "entry" && row.entry.type === "plan" && row.entry.items.length > 0) {
        const done = row.entry.items.filter((i) => i.status === "completed").length;
        latestPlan = { done, total: row.entry.items.length };
      } else if (row.kind === "process") {
        for (const { entry } of row.entries) {
          if (entry.type === "plan" && entry.items.length > 0) {
            const done = entry.items.filter((i) => i.status === "completed").length;
            latestPlan = { done, total: entry.items.length };
          }
        }
        pendingRuns.push(row.index);
        turnMap.set(row.index, Math.max(1, currentTurn));
      }
    }
    flushTurn();
    return { runPlans: plans, runTurns: turnMap };
  }, [entries, rows, turns]);
  // Build markers from all entries so the turn rail still represents the whole conversation
  // when background preloading stops before entry 0.
  const userTurns = useMemo(() => buildUserTurns(entries, offset), [entries, offset]);
  // When even the prompts and answers exceed the row budget, preload one window of
  // navigation targets. Older turns still load on scroll, jump or find.
  useLayoutEffect(() => {
    preloadStart.current =
      userTurns.length * 2 > BACKGROUND_LOAD_MAX_ROWS ? (userTurns.at(-PRELOAD_TURNS)?.rowIndex ?? 0) - offset : 0;
  }, [userTurns, offset]);
  const pendingTurnJump = useRef<number | null>(null);
  const wheelScrolling = useRef(false);
  const wheelIdleTimer = useRef<number | null>(null);
  const turnSyncTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (wheelIdleTimer.current !== null) window.clearTimeout(wheelIdleTimer.current);
      if (turnSyncTimer.current !== null) window.clearTimeout(turnSyncTimer.current);
    },
    [],
  );
  const effectiveActiveTurn =
    activeTurnRow !== null && userTurns.some((t) => t.rowIndex === activeTurnRow)
      ? activeTurnRow
      : (userTurns[userTurns.length - 1]?.rowIndex ?? null);
  const syncActiveTurn = useCallback(
    (el: HTMLElement) => {
      if (!userTurns.length) return;
      if (el.scrollHeight > el.clientHeight && el.scrollTop + el.clientHeight >= el.scrollHeight - 4) {
        setActiveTurnRow((prev) => (prev === null ? prev : null));
        return;
      }
      const threshold = el.scrollTop + 64;
      const nodes = el.querySelectorAll<HTMLElement>(":scope > [data-turn-row]");
      if (!nodes.length) {
        const paintedFrom = offset + latest.current.start;
        let fallback = userTurns[0]!.rowIndex;
        for (let i = userTurns.length - 1; i >= 0; i--) {
          if (userTurns[i]!.rowIndex < paintedFrom) {
            fallback = userTurns[i]!.rowIndex;
            break;
          }
        }
        setActiveTurnRow((prev) => (prev === fallback ? prev : fallback));
        return;
      }
      // Find the last turn above the reading line without measuring every previous turn.
      let lo = 0;
      let hi = nodes.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const node = nodes[mid]!;
        const top = node.offsetParent === el ? node.offsetTop : node.offsetTop - el.offsetTop;
        if (top <= threshold) lo = mid + 1;
        else hi = mid;
      }
      let current: number;
      if (lo > 0) {
        current = Number(nodes[lo - 1]!.dataset.turnRow);
      } else {
        const firstPainted = Number(nodes[0]!.dataset.turnRow);
        const firstIndex = userTurns.findIndex((t) => t.rowIndex === firstPainted);
        current = firstIndex > 0 ? userTurns[firstIndex - 1]!.rowIndex : firstPainted;
      }
      setActiveTurnRow((prev) => (prev === current ? prev : current));
    },
    [userTurns, offset],
  );
  const jumpToTurn = useCallback(
    (rowIndex: number) => {
      const el = ref.current;
      if (!el) return;
      const node = el.querySelector<HTMLElement>(`:scope > [data-turn-row="${rowIndex}"]`);
      if (!node) {
        const total = offset + (latest.current.entries?.length ?? 0);
        if (rowIndex < 0 || rowIndex >= total) return;
        pendingTurnJump.current = rowIndex;
        follow.release(el.scrollTop);
        shownRow.current = null;
        if (rowIndex < offset) void loadEarlierEntries(task.id, child, rowIndex);
        setShown((n) => Math.max(n, total - rowIndex + ENTRY_BATCH));
        return;
      }
      pendingTurnJump.current = null;
      const top = node.offsetParent === el ? node.offsetTop : node.offsetTop - el.offsetTop;
      const targetTop = Math.max(0, top - 16);
      follow.release(targetTop);
      shownRow.current = null;
      scrollStreamTo(el, targetTop);
      setActiveTurnRow(rowIndex);
      updateJumpVisibility(el);
    },
    [follow, updateJumpVisibility, offset, task.id, child],
  );
  useLayoutEffect(() => {
    const target = pendingTurnJump.current;
    if (target === null) return;
    if (ref.current?.querySelector(`:scope > [data-turn-row="${target}"]`)) {
      jumpToTurn(target);
    }
  }, [jumpToTurn, start, offset]);
  // A trace or history-search hit can target a folded entry in a page that hasn't been mounted yet.
  const jumpEntry = searchJump ? searchJump.entryIndex : traceEntry;
  const jumpQuery = searchJump?.query ?? "";
  const jumpSeq = searchJump?.seq;
  const [hitHighlight, setHitHighlight] = useState<{ entryIndex: number; query: string } | null>(null);
  const setSearchHitHighlights = usePaneHighlights(visible && hitHighlight !== null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !entries || jumpEntry == null) return;
    if (jumpEntry < offset) {
      void loadEarlierEntries(task.id, child, jumpEntry);
      return;
    }
    const index = jumpEntry - offset;
    if (index < start) {
      setShown((n) => Math.max(n, entries.length - index + ENTRY_BATCH));
      return;
    }
    let clearHitTimer: ReturnType<typeof setTimeout> | null = null;
    const frame = requestAnimationFrame(() => {
      if (jumpSeq !== undefined) clearConversationJump(jumpSeq);
      else useObservabilityUi.setState({ jump: undefined });
      const group = [...el.querySelectorAll<HTMLElement>(":scope > [data-entry-index]")].find(
        (row) =>
          Number(row.dataset.entryIndex) <= jumpEntry &&
          Number(row.dataset.entryEnd ?? row.dataset.entryIndex) >= jumpEntry,
      );
      if (!group) return;
      follow.release(el.scrollTop);
      shownRow.current = null;
      const fold = group.querySelector<HTMLDetailsElement>("details");
      if (fold && !fold.open) fold.querySelector<HTMLElement>(":scope > summary")?.click();
      const target = group.querySelector<HTMLElement>(`[data-entry-index="${index}"]`) ?? group;
      for (let node = target.parentElement; node && node !== el; node = node.parentElement) {
        if (node instanceof HTMLDetailsElement && !node.open) node.open = true;
      }
      if (target instanceof HTMLDetailsElement && !target.open) target.open = true;
      target.scrollIntoView({ block: "center" });
      if (jumpSeq !== undefined) {
        target.removeAttribute("data-search-hit");
        void target.offsetWidth;
        target.setAttribute("data-search-hit", "");
        clearHitTimer = setTimeout(() => target.removeAttribute("data-search-hit"), 1800);
        setHitHighlight(jumpQuery ? { entryIndex: jumpEntry, query: jumpQuery } : null);
      }
      follow.release(el.scrollTop);
      updateJumpVisibility(el);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (clearHitTimer !== null) clearTimeout(clearHitTimer);
    };
  }, [jumpEntry, jumpQuery, jumpSeq, task.id, child, entries, offset, start, follow, updateJumpVisibility]);

  useEffect(() => {
    const el = ref.current;
    if (!el || !visible || !hitHighlight) return;
    const group = [...el.querySelectorAll<HTMLElement>(":scope > [data-entry-index]")].find(
      (row) =>
        Number(row.dataset.entryIndex) <= hitHighlight.entryIndex &&
        Number(row.dataset.entryEnd ?? row.dataset.entryIndex) >= hitHighlight.entryIndex,
    );
    if (!group) {
      setSearchHitHighlights("agent-search-hit", el, []);
      return;
    }
    const localIndex = hitHighlight.entryIndex - offset;
    const target = group.querySelector<HTMLElement>(`[data-entry-index="${localIndex}"]`) ?? group;
    const shownRange = findRangeFilter(el);
    setSearchHitHighlights("agent-search-hit", el, findWordRanges(target, hitHighlight.query).filter(shownRange));
  }, [hitHighlight, visible, entries, revision, offset, setSearchHitHighlights]);

  const handleCloseFind = useCallback(() => {
    setHitHighlight(null);
    onCloseFind();
  }, [onCloseFind]);
  const handleFindQueryChange = useCallback((trimmedQuery: string) => {
    setHitHighlight((prev) => (prev && prev.query !== trimmedQuery ? null : prev));
  }, []);
  const searchRefreshKey = `${entries?.length ?? 0}:${revision}:${task.updatedMs ?? 0}:${task.status}:${task.subagents?.length ?? 0}`;
  const paintRow = useCallback(
    (row: ConversationRow) => {
      const index = subagent ? (rootCardIndex ?? -1) : offset + row.index;
      const author =
        (index >= 0 && task.previousAgents?.find((segment) => index < segment.endEntry)?.provider) || task.provider;
      const provider = providers.find((p) => p.id === author);
      const rowWorking =
        busy &&
        (row.kind === "process" ? row.entries.some((item) => item.index === lastIndex) : row.index === lastIndex);
      return (
        <StreamRow
          key={offset + row.index}
          row={row}
          offset={offset}
          task={rowTask}
          sessionKey={key}
          authorName={provider?.name ?? author}
          authorIcon={agentIcon(author, providers)}
          authorBase={row.kind === "entry" && row.entry.type === "error" ? (provider?.base ?? author) : undefined}
          showAuthor={authorHeaders.has(row.index)}
          timeDivider={timeDividers?.get(row.index) ?? null}
          turn={row.kind === "entry" ? (turns?.get(row.index) ?? null) : null}
          turnCount={turnCount}
          reply={row.kind === "entry" ? replies?.get(row.index) : undefined}
          time={row.kind === "entry" ? (times?.get(row.index) ?? null) : null}
          thoughtMs={row.kind === "entry" ? (thinking?.get(row.index) ?? null) : null}
          thinking={row.kind === "process" ? thinking : null}
          planSteps={row.kind === "process" ? (runPlans.get(row.index) ?? null) : null}
          turnIndex={row.kind === "process" && !subagent ? runTurns.get(row.index) : undefined}
          lastIndex={lastIndex}
          busy={busy}
          working={rowWorking}
          editCardIndex={index}
          swarmId={swarmId}
          showSwarmLink={!!swarmId && row.index === briefReply}
          members={members}
          drafts={drafts}
          onOpenSubagent={onOpenSubagent}
          onDiagramDrawn={onDiagramDrawn}
        />
      );
    },
    [
      authorHeaders,
      timeDividers,
      rowTask,
      key,
      subagent,
      rootCardIndex,
      offset,
      task.previousAgents,
      task.provider,
      providers,
      turns,
      turnCount,
      replies,
      times,
      thinking,
      runPlans,
      runTurns,
      lastIndex,
      busy,
      swarmId,
      briefReply,
      members,
      drafts,
      onOpenSubagent,
      onDiagramDrawn,
    ],
  );
  // Keep the JSX for unchanged history. Multiple entries may have streamed since the
  // last paint (including earlier calls in a run), especially while this tab was hidden.
  const history = useMemo(() => rows.map(paintRow), [rows, paintRow]);
  const renderedRows = useMemo(() => {
    if (!entries) return history;
    return rows.map((row, i) => {
      const current = streamedRow(row, entries);
      return current === row ? history[i] : paintRow(current);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `revision` marks in-place streamed appends
  }, [entries, revision, rows, history, paintRow]);
  return (
    <OpenFolds.Provider value={openFolds}>
      <KeepFoldHeader.Provider value={keepFoldHeader}>
        <div className={styles.streamArea}>
          {findOpen && (
            <FindBar
              streamRef={ref}
              focus={findFocus}
              initialQuery={initialFindQuery}
              taskId={task.id}
              refreshKey={searchRefreshKey}
              subagentTitles={subagentTitles}
              onJumpHit={onJumpSearchHit}
              onQueryChange={handleFindQueryChange}
              onClose={handleCloseFind}
            />
          )}
          <div
            ref={ref}
            // The conversation is read and copied like a document; focusable so ⌘F reaches it.
            className={clsx(styles.stream, selectableText)}
            data-native-selection=""
            tabIndex={-1}
            onFocusCapture={() => {
              follow.resetInput();
            }}
            onTouchStart={(e) => {
              touchY.current = e.touches.length === 1 ? e.touches[0]!.clientY : null;
            }}
            onTouchMove={(e) => {
              const y = e.touches.length === 1 ? e.touches[0]!.clientY : null;
              if (y !== null && touchY.current !== null && y > touchY.current) stopFollowing(e.target);
              else if (y !== null && touchY.current !== null && y < touchY.current) scrollTowardEnd(e.target);
              touchY.current = y;
            }}
            onKeyDown={(e) => {
              if (
                e.defaultPrevented ||
                e.metaKey ||
                e.ctrlKey ||
                e.altKey ||
                (e.target as Element).closest("input, textarea, [contenteditable]")
              )
                return;
              if (e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home" || (e.key === " " && e.shiftKey)) {
                stopFollowing(e.target);
              } else if (
                e.key === "ArrowDown" ||
                e.key === "PageDown" ||
                e.key === "End" ||
                (e.key === " " && !e.shiftKey && !isInteractiveTarget(e.target))
              ) {
                scrollTowardEnd(e.target);
              }
            }}
            onPointerDown={(e) => {
              if (isInteractiveTarget(e.target)) return;
              follow.resetInput(e.target === e.currentTarget);
            }}
            onMouseDown={(e) => {
              // WebKit makes a double- or triple-click selection after this handler.
              if (e.detail >= 2) setTimeout(() => clampMultiClick(e.target));
            }}
            onMouseUp={(e) => {
              if (e.detail >= 2) clampMultiClick(e.target);
            }}
            onScroll={(e) => {
              const el = e.currentTarget;
              if (!latest.current.visible || el.ownerDocument.visibilityState === "hidden") return;
              if (anchor.current && anchor.current.el.isConnected) {
                anchor.current.top = anchor.current.el.getBoundingClientRect().top;
              }
              const wasStick = follow.position.stick;
              const stick = follow.onScroll(el, slack.current, scrollbarDragging.current);
              if (!wasStick && !stick) holdShownRow();
              trimSlack();
              if (stick) shownRow.current = null;
              if (stick && !dragging.current && !slack.current && el.scrollHeight - el.clientHeight - el.scrollTop > 1)
                pinEnd(el);
              else follow.save(el.scrollTop, stick);
              updateJumpVisibility(el);
              if (wheelScrolling.current) {
                if (turnSyncTimer.current !== null) window.clearTimeout(turnSyncTimer.current);
                turnSyncTimer.current = window.setTimeout(() => {
                  turnSyncTimer.current = null;
                  if (ref.current) syncActiveTurn(ref.current);
                }, 100);
              } else {
                if (turnSyncTimer.current !== null) {
                  window.clearTimeout(turnSyncTimer.current);
                  turnSyncTimer.current = null;
                }
                syncActiveTurn(el);
              }
              // Reached the top of what is painted: fetch the earlier entries, but only
              // once the drag has settled.
              if (loadTimer.current !== null) window.clearTimeout(loadTimer.current);
              if (!follow.position.stick && el.scrollTop < 120 && !dragging.current) loadWhenStill();
              else if (follow.position.stick && !wasStick && start > 0 && !dragging.current && canAutoLoadMore())
                loadWhenStill();
              if (!follow.position.stick && shownRow.current === null) takeShownRow();
            }}
            // Copy, Reveal in File Manager for a file path, plus Quote for a selection.
            onContextMenu={(e) => {
              const text = selectionIn(e.currentTarget);
              const items = copyMenuFor(e.target) ?? [];
              const pathEl =
                e.target instanceof Element ? e.target.closest<HTMLElement>("code[data-path], [data-ref-path]") : null;
              const filePath = pathEl?.dataset.path ?? pathEl?.dataset.refPath;
              if (filePath && canRevealInFileManager()) {
                if (items.length) items.push({ kind: "separator" });
                items.push({
                  label: revealInFileManagerLabel(),
                  icon: "folder-open",
                  run: () => void revealInFileManager(filePath),
                });
              }
              if (text.trim() && task.status !== "archived") {
                items.push({
                  kind: "action",
                  action: "agents.quoteReply",
                  label: "Quote",
                  arg: { task: task.id, text },
                });
              }
              if (!items.length) return;
              e.preventDefault();
              showContextMenu(e, items);
            }}
          >
            {loadError && (
              <div role="alert">
                <EmptyState
                  title={tx`Couldn't load the conversation: ${loadError}`}
                  actions={
                    <Button
                      onClick={() =>
                        void executeAction("agents.retryConversation", {
                          task: task.id,
                          subagent: subagent?.id ?? null,
                        })
                      }
                    >
                      Retry
                    </Button>
                  }
                />
              </div>
            )}
            {entries === null ? (
              !loadError && <Spinner />
            ) : entries.length === 0 && !busy && !loadError && !pending ? (
              <EmptyState title="No conversation history" />
            ) : (
              renderedRows
            )}
            {pending && (
              <div className={styles.conversationRow} data-message>
                <UserMessage task={rowTask} entry={pending} turn={null} turnCount={0} pending />
              </div>
            )}
            <WorkingRow task={task} entries={entries} subagent={subagent} revision={revision} />
          </div>
          {userTurns.length > 0 && (
            <TurnRail
              turns={userTurns}
              activeRow={effectiveActiveTurn}
              onJump={jumpToTurn}
              openRequest={turnsRequest}
              onReturnFocus={() => ref.current?.focus({ preventScroll: true })}
            />
          )}
          {away && !!entries?.length && <JumpToLatest onJump={jumpToLatest} />}
        </div>
      </KeepFoldHeader.Provider>
    </OpenFolds.Provider>
  );
}

/** One click back to the stream's end. */
function JumpToLatest({ onJump }: { onJump: () => void }) {
  return (
    <IconButton
      className={styles.jumpToLatest}
      title="Jump to Latest"
      icon="scroll-to-end"
      action="agents.jumpToLatest"
      actionArg={{ onJump }}
    />
  );
}

function SwarmReplyLink({ swarmId, members }: { swarmId: string; members: number }) {
  const tx = useTx();
  return (
    <Button
      className={styles.swarmReplyLink}
      size="small"
      icon="swarm"
      onClick={() => void executeAction("agents.openSwarm", swarmId)}
    >
      {members === 1
        ? tx("View Swarm · 1 member")
        : formatMessage(tx("View Swarm · {count} members"), { count: members })}
    </Button>
  );
}

interface StreamRowProps {
  row: ConversationRow;
  offset: number;
  task: RowTask;
  sessionKey: string;
  authorName: string;
  authorIcon: string;
  authorBase?: string;
  showAuthor: boolean;
  timeDivider: TimeDivider | null;
  turn: number | null;
  turnCount: number;
  reply?: ReplyTurn;
  time: ReplyTimes | null;
  thoughtMs: number | null;
  thinking: ReadonlyMap<number, number> | null;
  planSteps: { done: number; total: number } | null;
  turnIndex?: number;
  lastIndex: number;
  busy: boolean;
  working: boolean;
  editCardIndex: number;
  swarmId?: string;
  showSwarmLink: boolean;
  members: number;
  drafts: RefObject<Map<string, QuestionAnswer[]>>;
  onOpenSubagent: (id: string) => void;
  onDiagramDrawn: () => void;
}

const sameStreamRow = samePropsExcept<StreamRowProps>({
  row: (a, b) => sameRow(a.row, b.row),
  busy: (a, b) => a.working === b.working && (!a.working || a.busy === b.busy),
  lastIndex: (a, b) => a.working === b.working && (!a.working || a.lastIndex === b.lastIndex),
  reply: (a, b) =>
    a.reply === b.reply ||
    (!!a.reply &&
      !!b.reply &&
      a.reply.turn === b.reply.turn &&
      a.reply.steered === b.reply.steered &&
      a.reply.prompt === b.reply.prompt),
  time: (a, b) =>
    a.time === b.time || (!!a.time && !!b.time && a.time.sentMs === b.time.sentMs && a.time.doneMs === b.time.doneMs),
  timeDivider: (a, b) =>
    a.timeDivider === b.timeDivider ||
    (!!a.timeDivider &&
      !!b.timeDivider &&
      a.timeDivider.atMs === b.timeDivider.atMs &&
      a.timeDivider.prevMs === b.timeDivider.prevMs),
  planSteps: (a, b) => a.planSteps?.done === b.planSteps?.done && a.planSteps?.total === b.planSteps?.total,
  thinking: (a, b) =>
    a.row.kind !== "process" ||
    a.row.entries.every(
      ({ index, entry }) => entry.type !== "thought" || a.thinking?.get(index) === b.thinking?.get(index),
    ),
});

/**
 * One row of the conversation, memoized so appending a new tool call or thought does not
 * rebuild or reconcile earlier rows.
 */
const StreamRow = memo(function StreamRow({
  row,
  offset,
  task,
  sessionKey,
  authorName,
  authorIcon,
  authorBase,
  showAuthor,
  timeDivider,
  turn,
  turnCount,
  reply,
  time,
  thoughtMs,
  thinking,
  planSteps,
  turnIndex,
  lastIndex,
  busy,
  working,
  editCardIndex,
  swarmId,
  showSwarmLink,
  members,
  drafts,
  onOpenSubagent,
  onDiagramDrawn,
}: StreamRowProps) {
  const images = toolImages(row);
  const isUserTurn = row.kind === "entry" && isVisibleUserMessage(row.entry);
  const entryEnd =
    row.kind === "process" ? offset + (row.entries[row.entries.length - 1]?.index ?? row.index) : undefined;
  return (
    <div
      className={styles.conversationRow}
      data-entry-index={offset + row.index}
      data-entry-end={entryEnd}
      data-turn-row={isUserTurn ? offset + row.index : undefined}
      data-message={(row.kind === "entry" && (row.entry.type === "user" || row.entry.type === "agent")) || undefined}
      data-process={row.kind !== "entry" || row.entry.type !== "user" || undefined}
      data-author={showAuthor || undefined}
    >
      {timeDivider && (
        <div
          className={styles.timeDivider}
          role="separator"
          aria-label={formatTimeDivider(timeDivider.atMs, timeDivider.prevMs)}
        >
          <span className={styles.timeDividerRule} aria-hidden="true" />
          <time
            className={styles.timeDividerLabel}
            dateTime={new Date(timeDivider.atMs).toISOString()}
            {...tooltipAttrs(formatClockTooltip(timeDivider.atMs), undefined, true)}
          >
            {formatTimeDivider(timeDivider.atMs, timeDivider.prevMs)}
          </time>
          <span className={styles.timeDividerRule} aria-hidden="true" />
        </div>
      )}
      {showAuthor && (
        <div className={styles.agentAuthor}>
          <div className={styles.role}>
            <Icon name={authorIcon} size={13} />
            <span>{authorName}</span>
          </div>
        </div>
      )}
      {row.kind === "process" ? (
        <ProcessRun
          row={row}
          task={task}
          sessionKey={sessionKey}
          lastIndex={lastIndex}
          busy={busy}
          thinking={thinking}
          planSteps={planSteps}
          turnIndex={turnIndex}
          offset={offset}
          onDiagramDrawn={onDiagramDrawn}
        />
      ) : (
        <Entry
          index={row.index}
          authorBase={authorBase}
          task={task}
          sessionKey={sessionKey}
          entry={row.entry}
          turn={turn}
          turnCount={turnCount}
          reply={reply}
          time={time}
          thoughtMs={thoughtMs}
          working={working}
          drafts={drafts}
          onOpenSubagent={onOpenSubagent}
          onDiagramDrawn={onDiagramDrawn}
        />
      )}
      {row.previews && <EditCards task={task} diffs={row.previews} entryIndex={entryEnd ?? editCardIndex} />}
      {showSwarmLink && swarmId && <SwarmReplyLink swarmId={swarmId} members={members} />}
      {images.length > 0 && (
        <div className={styles.toolImages}>
          <ImageStrip images={images} />
        </div>
      )}
    </div>
  );
}, sameStreamRow);
