import type { AgentEntry, AgentImage, AgentTask } from "@/bindings";
import { executeAction } from "@/platform/actions";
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
  useSelectionBoundary,
  useSelectionVisibility,
} from "@/ui";
import { usePaneShown } from "@/workbench/contributions";
import clsx from "clsx";
import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { useAgentSettings } from "@/platform/agentSettings";
import { clampSelectionToRow } from "./clampSelection";
import { ImageStrip } from "../ImageStrip";
import { entriesKey, isBusy, replyTimes, replyTurns, subagentWorking, turnNumbers, type SubagentEntry } from "../model";
import { selectionIn } from "../selection";
import styles from "../Session.module.css";
import { agentIcon, loadEarlierEntries, useAgents } from "../store";
import { loadBoard, swarmBriefReply, useBoard, useSwarm } from "../swarm";
import { thoughtDurations } from "../timeline";
import {
  conversationRows,
  isProcessEntry,
  rowEntries,
  streamedRow,
  type ConversationRow,
  type EntryRow,
} from "./conversationRows";
import { firstEntry, firstTurn, historyPage } from "../historyPage";
import { FindBar } from "./FindBar";
import { KeepFoldHeader, OpenFolds } from "./Folds";
import { Entry, UserMessage } from "./messages";
import { ProcessRun } from "./ProcessRows";
import { type QuestionAnswer } from "./QuestionForm";
import { useRowTask } from "./shared";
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

function useOffscreenRows(
  ref: RefObject<HTMLElement | null>,
  visible: boolean,
  enabled: boolean,
  fitWindowWidth: boolean,
  fontZoom: number,
  onRemeasure?: () => void,
) {
  // The container width, column mode and font zoom the marked rows were laid out at.
  const measured = useRef<{ width: number; fitWindowWidth: boolean; fontZoom: number } | null>(null);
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
    if (
      measured.current?.width === el.clientWidth &&
      measured.current.fitWindowWidth === fitWindowWidth &&
      measured.current.fontZoom === fontZoom
    )
      return;
    measured.current = { width: el.clientWidth, fitWindowWidth, fontZoom };
    unmarkMeasuredRows(el);
  }, [ref, visible, enabled, fitWindowWidth, fontZoom]);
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
      if (
        measured.current?.width === el.clientWidth &&
        measured.current.fitWindowWidth === fitWindowWidth &&
        measured.current.fontZoom === fontZoom
      )
        return false;
      measured.current = { width: el.clientWidth, fitWindowWidth, fontZoom };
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
  }, [ref, enabled, fitWindowWidth, fontZoom]);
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
  onInspectTurn?: (turn: number) => void;
  finding: boolean;
  /** Bumped by Find in Conversation: focus the find field again. */
  findFocus: number;
  fontZoom: number;
  onCloseFind: () => void;
  /** Answers in flight, kept across entry reloads so a refresh doesn't lose what was typed. */
  drafts: RefObject<Map<string, QuestionAnswer[]>>;
}

/** Entries rendered at a time when a conversation opens at its end. */
const ENTRY_BATCH = 40;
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

/** First entry index painted for a `shown` tail cap, keeping a leading process run intact. */
function historyStart(entries: readonly AgentEntry[], shown: number): number {
  let start = Math.max(0, entries.length - shown);
  // Keep a process run intact so prepending never replaces the anchored row.
  while (start > 0 && isProcessEntry(entries[start]!) && isProcessEntry(entries[start - 1]!)) start--;
  return start;
}

/**
 * Next `shown` cap after one batch. Keeping a process run intact can already paint more than
 * `shown` entries, so step past what is actually painted (`entries.length - start`) rather than
 * `shown`; otherwise a process run longer than `ENTRY_BATCH` leaves `start` unchanged and stalls.
 */
function nextShownBatch(entries: readonly AgentEntry[] | null, shown: number): number {
  if (!entries) return shown + ENTRY_BATCH;
  return Math.max(shown, entries.length - historyStart(entries, shown)) + ENTRY_BATCH;
}

export function Stream({
  loadError,
  task,
  entries,
  revision,
  subagent,
  rootCardIndex,
  onOpenSubagent,
  onInspectTurn,
  finding: findOpen,
  findFocus,
  fontZoom,
  onCloseFind,
  drafts,
}: StreamProps) {
  const ref = useRef<HTMLDivElement>(null);
  // Hidden behind another tab, it has no layout to scroll; shown again, it follows the end again.
  const visible = usePaneShown();
  const finding = findOpen && visible;
  useSelectionBoundary(ref);
  const [openFolds] = useState(() => new Map<string, boolean>());
  const key = entriesKey(task.id, subagent?.id ?? null);
  const offset = firstEntry(entries);
  const child = subagent?.id ?? null;
  const positions = useAgents.getState().scrollPositions;
  const position = useRef(positions.get(key) ?? { top: 0, stick: true });
  const restored = useRef(false);
  const pending = useAgents((s) => (subagent ? undefined : s.pendingPrompts.get(task.id)));
  const previousPending = useRef(pending);
  useEffect(() => {
    if (finding && offset) void loadEarlierEntries(task.id, child, 0);
  }, [finding, offset, task.id, child]);
  const previousLength = useRef(offset + (entries?.length ?? 0));
  /** Scrolled away from the end: offer one click back to the latest message. */
  const [away, setAway] = useState(false);
  // Opened at the end, the last entries come first and the earlier ones follow in batches:
  // reopening a long conversation paints at once. A kept offset needs them all.
  const [shown, setShown] = useState(() => (positions.get(key)?.stick === false ? Infinity : ENTRY_BATCH));
  const start = finding || !entries ? 0 : historyStart(entries, shown);
  // A cold open or send requests the latest reply until the reader navigates the conversation.
  // WebKit can clamp the offset and restore the content height before delivering a scroll event.
  const followRequest = useRef<"open" | "send" | null>(entries === null && position.current.stick ? "open" : null);
  const latest = useRef({ entries, start, visible, finding });
  const paintedRowCount = useRef(0);
  const preloadStart = useRef(0);
  useLayoutEffect(() => {
    latest.current = { entries, start, visible, finding };
    if (finding || !visible) followRequest.current = null;
  });
  const canAutoLoadMore = useCallback(() => {
    const el = ref.current;
    const { entries: list, start: currentStart } = latest.current;
    if (!list || currentStart <= 0) return false;
    if (el && el.clientHeight > 0 && el.scrollHeight > 0 && el.scrollHeight <= el.clientHeight) return true;
    return (
      currentStart > preloadStart.current &&
      list.length - currentStart < BACKGROUND_LOAD_MAX_ENTRIES &&
      paintedRowCount.current < BACKGROUND_LOAD_MAX_ROWS
    );
  }, []);
  const dragging = useRef(false);
  /** True only when the pointer went down on the scroll container itself (e.g. its scrollbar), not message text. */
  const scrollbarDragging = useRef(false);
  // Outside an explicit follow request, an offset change at the same height can come from
  // the native scrollbar. Recent input also counts when the content is resizing.
  const userScrolled = useRef(-Infinity);
  const seenHeight = useRef({ content: 0, view: 0 });
  const markUserScroll = useCallback(() => {
    followRequest.current = null;
    userScrolled.current = performance.now();
  }, []);
  const touchY = useRef<number | null>(null);
  const scrollingUp = useRef(false);
  // Release before the browser scrolls: a streamed chunk can arrive before its scroll event.
  const stopFollowing = useCallback(
    (target: EventTarget | null) => {
      const el = ref.current;
      if (!el || el.scrollHeight <= el.clientHeight || scrollsUpInside(target, el)) return;
      scrollingUp.current = true;
      if (!position.current.stick) return;
      position.current = { top: el.scrollTop, stick: false };
      positions.set(key, position.current);
    },
    [key, positions],
  );
  /**
   * Blank space after the conversation that keeps the reader's place: the header of a section
   * folded near the end, or the row at the top of the view when the content below it gets
   * shorter. It is only ever what the view shows below the content: scrolling up or new rows
   * take it back without moving anything.
   */
  const slack = useRef(0);
  const updateJumpVisibility = useCallback((el: HTMLElement) => {
    // An upward gesture releases following before anything moves. Only offer a jump
    // when there is actual content below the viewport, excluding the fold spacer.
    setAway(
      !position.current.stick &&
        el.scrollHeight - el.clientHeight - el.scrollTop >
          (parseFloat(getComputedStyle(el).paddingBottom) || 0) + slack.current + 1,
    );
  }, []);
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
        ((position.current.stick && canAutoLoadMore()) ||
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
  }, [canAutoLoadMore, loadWhenStill]);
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
        (el.scrollHeight <= el.clientHeight || (!position.current.stick && el.scrollTop < 120))
      )
        loadWhenStill();
      return;
    }
    if (position.current.stick) {
      if (canAutoLoadMore()) loadEarlier();
    } else if (ref.current && (ref.current.scrollHeight <= ref.current.clientHeight || ref.current.scrollTop < 120)) {
      loadWhenStill();
    }
  }, [canAutoLoadMore, loadEarlier, loadWhenStill, start, visible, offset, finding]);
  useEffect(() => {
    // A conversation read to its end gives back the history painted above its recent entries
    // once it stays behind other tabs: a few kept-alive tabs would otherwise hold every turn
    // as DOM. One scrolled away keeps them, its offset needs the rows above.
    if (visible) return;
    const timer = window.setTimeout(() => {
      const stream = ref.current;
      if (!stream || !position.current.stick) return;
      // A row can still hold an unsent edit or a selection after scrolling to the end.
      if (
        stream.querySelector(`.${styles.editCard}`) ||
        stream.contains(stream.ownerDocument.activeElement) ||
        selectionIn(stream)
      )
        return;
      setShown(ENTRY_BATCH);
    }, HIDDEN_TRIM_MS);
    return () => window.clearTimeout(timer);
  }, [visible]);
  const { toolCalls, fitWindowWidth } = useAgentSettings();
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
      if (position.current.stick) {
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
          const padTop = parseFloat(getComputedStyle(el).paddingTop) || 0;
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
            position.current = { top: el.scrollTop, stick: false };
            positions.set(key, position.current);
          }
        }
      }
      // Rows that grew back below, or an upward scroll, take the room left for them.
      trimSlack();
      updateJumpVisibility(el);
      const shown = firstShownRow(el);
      shownRow.current = shown && { ...shown, scrollTop: el.scrollTop };
    },
    [key, positions, setSlack, trimSlack, updateJumpVisibility],
  );
  /** Re-anchor or follow the end after returning from a hidden tab, occluded window tab, or debounced remeasure. */
  const restoreOnReveal = useCallback(
    (resetSeenHeight = false) => {
      const el = ref.current;
      if (!el || !latest.current.visible || el.ownerDocument.visibilityState === "hidden") return;
      if (resetSeenHeight) seenHeight.current = { content: 0, view: 0 };
      if (position.current.stick) {
        if (!dragging.current && slack.current === 0) {
          scrollStreamTo(el, el.scrollHeight);
          position.current = { top: el.scrollTop, stick: true };
          positions.set(key, position.current);
        }
        updateJumpVisibility(el);
      } else {
        if (!shownRow.current?.row.isConnected && Math.abs(el.scrollTop - position.current.top) >= 1) {
          scrollStreamTo(el, position.current.top);
        }
        holdShownRow(true);
      }
    },
    [holdShownRow, key, positions, updateJumpVisibility],
  );
  useOffscreenRows(ref, visible, !finding, fitWindowWidth, fontZoom, restoreOnReveal);
  /** Take the row at the top of the view again, after a scroll that is meant. */
  const takeShownRow = useCallback(() => {
    shownRow.current = null;
    holdShownRow();
  }, [holdShownRow]);
  const scrollTowardEnd = useCallback(
    (target: EventTarget | null) => {
      scrollingUp.current = false;
      const el = ref.current;
      if (!el || !slack.current || scrollOwner(target, el) !== el) return;
      // The spacer holds the reader at the scroll limit after a fold or resize. A downward
      // gesture there may never fire a scroll event, so release it on input.
      shownRow.current = null;
      setSlack(0);
      if (el.scrollHeight - el.clientHeight - el.scrollTop < 1) {
        position.current = { top: el.scrollTop, stick: true };
        positions.set(key, position.current);
      }
      updateJumpVisibility(el);
    },
    [key, positions, setSlack, updateJumpVisibility],
  );
  /** A diagram that drew after the last streamed chunk grows the conversation: keep following. */
  const onDiagramDrawn = useCallback(() => {
    const el = ref.current;
    if (!el || !latest.current.visible || el.ownerDocument.visibilityState === "hidden") return;
    if (position.current.stick && !dragging.current && slack.current === 0) {
      scrollStreamTo(el, el.scrollHeight);
      position.current = { top: el.scrollTop, stick: true };
    }
    updateJumpVisibility(el);
  }, [updateJumpVisibility]);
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
      followRequest.current = latest.current.finding ? null : "send";
      scrollingUp.current = false;
      if (slack.current !== 0) setSlack(0);
      if (!position.current.stick) {
        position.current = { top: el.scrollTop, stick: true };
        positions.set(key, position.current);
        setAway(false);
      }
      return;
    }
    if (appended > 0 && !position.current.stick && latest.current.start > 0) {
      setShown((n) => (Number.isFinite(n) ? n + appended : n));
    }
    if ((truncated || entries.length === 0) && el.scrollHeight - el.scrollTop - el.clientHeight < 40) {
      scrollingUp.current = false;
      if (slack.current !== 0) setSlack(0);
      position.current = { top: el.scrollTop, stick: true };
      positions.set(key, position.current);
      setAway(false);
    }
  }, [entries, revision, pending, visible, key, positions, setSlack, offset]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || entries === null || !visible) return;
    if (position.current.stick) {
      if (!dragging.current) {
        const content = el.scrollHeight - slack.current;
        if (slack.current === 0 || content - el.clientHeight > el.scrollTop) {
          if (slack.current !== 0) setSlack(0);
          scrollStreamTo(el, el.scrollHeight);
          position.current = { top: el.scrollTop, stick: true };
          positions.set(key, position.current);
        } else {
          trimSlack();
        }
      }
    } else {
      trimSlack();
      if (!restored.current) scrollStreamTo(el, position.current.top);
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
    if (position.current.stick && !dragging.current) return;
    const delta = from.el.getBoundingClientRect().top - from.top;
    if (Math.abs(delta) >= 0.5) {
      scroller.scrollTop += delta;
      position.current = { ...position.current, top: scroller.scrollTop };
      positions.set(key, position.current);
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
    if (!el || !isVisible || el.ownerDocument.visibilityState === "hidden" || isFinding || !position.current.stick)
      return;
    if (dragging.current || scrollingUp.current || slack.current !== 0) return;
    if (followRequest.current !== "send" && el.scrollTop !== position.current.top) return;
    if (el.scrollHeight - el.clientHeight - el.scrollTop < 1) return;
    scrollStreamTo(el, el.scrollHeight);
    position.current = { top: el.scrollTop, stick: true };
    positions.set(key, position.current);
    updateJumpVisibility(el);
  }, [key, positions, updateJumpVisibility]);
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
      if (position.current.stick && !dragging.current && slack.current === 0) {
        scrollStreamTo(el, el.scrollHeight);
        position.current = { top: el.scrollTop, stick: true };
      } else if (!position.current.stick && el.scrollHeight <= el.clientHeight && !dragging.current) loadWhenStill();
      updateJumpVisibility(el);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (restored.current) {
        const top =
          latest.current.visible && el.ownerDocument.visibilityState !== "hidden" ? el.scrollTop : position.current.top;
        positions.set(key, { ...position.current, top });
      }
    };
  }, [key, loadWhenStill, positions, trimSlack, updateJumpVisibility]);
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
      markUserScroll();
      if (e.deltaY < 0) stopFollowing(e.target);
      else if (e.deltaY > 0) scrollTowardEnd(owner);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [markUserScroll, scrollTowardEnd, stopFollowing]);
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
      if (position.current.stick && el.scrollHeight - el.scrollTop - el.clientHeight >= 1) {
        position.current = { top: el.scrollTop, stick: false };
        positions.set(key, position.current);
      }
      seenHeight.current = { content: el.scrollHeight - slack.current, view: el.clientHeight };
      updateJumpVisibility(el);
      takeShownRow();
    },
    [key, positions, setSlack, takeShownRow, trimSlack, updateJumpVisibility],
  );
  /** Back to the end of the stream; following resumes from there. */
  const jumpToLatest = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    scrollingUp.current = false;
    if (slack.current !== 0) setSlack(0);
    shownRow.current = null;
    position.current = { top: el.scrollTop, stick: true };
    revealRowsAt(el, el.scrollHeight);
    if (typeof el.scrollTo === "function") el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    else el.scrollTop = el.scrollHeight;
    setAway(false);
    el.focus({ preventScroll: true });
  }, [setSlack]);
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
  const renderRow = useCallback(
    (row: EntryRow) => (
      <Entry
        key={offset + row.index}
        index={row.index}
        task={rowTask}
        sessionKey={key}
        entry={row.entry}
        turn={turns?.get(row.index) ?? null}
        turnCount={turnCount}
        reply={replies?.get(row.index)}
        time={times?.get(row.index) ?? null}
        thoughtMs={thinking?.get(row.index) ?? null}
        working={row.index === lastIndex && busy}
        drafts={drafts}
        onOpenSubagent={onOpenSubagent}
        onDiagramDrawn={onDiagramDrawn}
      />
    ),
    [
      rowTask,
      key,
      turns,
      replies,
      times,
      thinking,
      lastIndex,
      busy,
      drafts,
      onOpenSubagent,
      onDiagramDrawn,
      turnCount,
      offset,
    ],
  );
  // Latest plan progress and 1-based turn index for each process row.
  const { runPlans, runTurns } = useMemo(() => {
    const plans = new Map<number, { done: number; total: number }>();
    const turnMap = new Map<number, number>();
    if (!entries?.length) return { runPlans: plans, runTurns: turnMap };
    let latestPlan: { done: number; total: number } | null = null;
    const pendingRuns: number[] = [];
    // Seed currentTurn from the latest non-steered prompt before the rendered slice so a
    // ProcessRun whose prompt is scrolled out of the initial window still maps to its real turn.
    let currentTurn = 0;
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
  const renderConversationRow = useCallback(
    (row: ConversationRow): ReactNode =>
      row.kind === "process" ? (
        <ProcessRun
          row={row}
          task={rowTask}
          sessionKey={key}
          lastIndex={lastIndex}
          busy={busy}
          thinking={thinking}
          planSteps={runPlans.get(row.index) ?? null}
          turnIndex={runTurns.get(row.index) ?? 1}
          onInspectTurn={onInspectTurn}
          onDiagramDrawn={onDiagramDrawn}
        />
      ) : (
        renderRow(row)
      ),
    [rowTask, key, lastIndex, busy, thinking, runPlans, runTurns, onInspectTurn, onDiagramDrawn, renderRow],
  );
  const providers = useAgents((s) => s.providers);
  // Build markers from all entries so the turn rail still represents the whole conversation
  // when background preloading stops before entry 0.
  const userTurns = useMemo<TurnMarker[]>(() => {
    if (!entries) return [];
    const list: TurnMarker[] = (historyPage(entries)?.earlier ?? []).map(([rowIndex, preview], index) => ({
      rowIndex,
      preview,
      turnNumber: index + 1,
    }));
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.type === "user" && !entry.steered) {
        const clean = entry.text.trim().replace(/\s+/g, " ");
        list.push({
          rowIndex: offset + i,
          turnNumber: list.length + 1,
          preview: clean.length > 80 ? `${clean.slice(0, 79)}…` : clean,
        });
      }
    }
    return list;
  }, [entries, offset]);
  // When even the prompts and answers exceed the row budget, preload one window of
  // navigation targets. Older turns still load on scroll, jump or find.
  useLayoutEffect(() => {
    preloadStart.current =
      userTurns.length * 2 > BACKGROUND_LOAD_MAX_ROWS ? (userTurns.at(-RAIL_WINDOW)?.rowIndex ?? 0) - offset : 0;
  }, [userTurns, offset]);
  const [activeTurnRow, setActiveTurnRow] = useState<number | null>(null);
  const pendingTurnJump = useRef<number | null>(null);
  const effectiveActiveTurn =
    activeTurnRow !== null && userTurns.some((t) => t.rowIndex === activeTurnRow)
      ? activeTurnRow
      : (userTurns[userTurns.length - 1]?.rowIndex ?? null);
  const syncActiveTurn = useCallback(
    (el: HTMLElement) => {
      if (userTurns.length < 3) return;
      if (el.scrollHeight > el.clientHeight && el.scrollTop + el.clientHeight >= el.scrollHeight - 4) {
        const last = userTurns[userTurns.length - 1]!.rowIndex;
        setActiveTurnRow((prev) => (prev === last ? prev : last));
        return;
      }
      const threshold = el.scrollTop + 64;
      const nodes = el.querySelectorAll<HTMLElement>(":scope > [data-turn-row]");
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
      const current = Number(nodes[Math.max(0, lo - 1)]?.dataset.turnRow ?? userTurns[0]!.rowIndex);
      setActiveTurnRow((prev) => (prev === current ? prev : current));
    },
    [userTurns],
  );
  const jumpToTurn = useCallback(
    (rowIndex: number) => {
      const el = ref.current;
      if (!el) return;
      const node = el.querySelector<HTMLElement>(`:scope > [data-turn-row="${rowIndex}"]`);
      if (!node) {
        const total = offset + (latest.current.entries?.length ?? 0);
        if (rowIndex < 0 || rowIndex >= total) return;
        markUserScroll();
        scrollingUp.current = false;
        pendingTurnJump.current = rowIndex;
        position.current = { top: el.scrollTop, stick: false };
        positions.set(key, position.current);
        shownRow.current = null;
        if (rowIndex < offset) void loadEarlierEntries(task.id, child, rowIndex);
        setShown((n) => Math.max(n, total - rowIndex + ENTRY_BATCH));
        return;
      }
      pendingTurnJump.current = null;
      markUserScroll();
      scrollingUp.current = false;
      const top = node.offsetParent === el ? node.offsetTop : node.offsetTop - el.offsetTop;
      const targetTop = Math.max(0, top - 16);
      position.current = { top: targetTop, stick: false };
      positions.set(key, position.current);
      shownRow.current = null;
      scrollStreamTo(el, targetTop);
      setActiveTurnRow(rowIndex);
      updateJumpVisibility(el);
    },
    [key, markUserScroll, positions, updateJumpVisibility, offset, task.id, child],
  );
  useLayoutEffect(() => {
    const target = pendingTurnJump.current;
    if (target === null) return;
    if (ref.current?.querySelector(`:scope > [data-turn-row="${target}"]`)) {
      jumpToTurn(target);
    }
  }, [jumpToTurn, start, offset]);
  const paintRow = useCallback(
    (row: ConversationRow) => {
      const index = subagent ? (rootCardIndex ?? -1) : offset + row.index;
      const author =
        (index >= 0 && task.previousAgents?.find((segment) => index < segment.endEntry)?.provider) || task.provider;
      const images = toolImages(row);
      const isUserTurn = row.kind === "entry" && row.entry.type === "user" && !row.entry.steered;
      const entryEnd =
        row.kind === "process" ? offset + (row.entries[row.entries.length - 1]?.index ?? row.index) : undefined;
      return (
        <div
          key={offset + row.index}
          className={styles.conversationRow}
          data-entry-index={offset + row.index}
          data-entry-end={entryEnd}
          data-turn-row={isUserTurn ? offset + row.index : undefined}
          data-message={
            (row.kind === "entry" && (row.entry.type === "user" || row.entry.type === "agent")) || undefined
          }
          data-process={row.kind !== "entry" || row.entry.type !== "user" || undefined}
          data-author={authorHeaders.has(row.index) || undefined}
        >
          {authorHeaders.has(row.index) && (
            <div className={styles.agentAuthor}>
              <div className={styles.role}>
                <Icon name={agentIcon(author, providers)} size={13} />
                <span>{providers.find((p) => p.id === author)?.name ?? author}</span>
              </div>
            </div>
          )}
          {renderConversationRow(row)}
          {swarmId && row.index === briefReply && <SwarmReplyLink swarmId={swarmId} members={members} />}
          {images.length > 0 && (
            <div className={styles.toolImages}>
              <ImageStrip images={images} />
            </div>
          )}
        </div>
      );
    },
    [
      authorHeaders,
      subagent,
      rootCardIndex,
      offset,
      task.previousAgents,
      task.provider,
      providers,
      renderConversationRow,
      swarmId,
      briefReply,
      members,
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
          {findOpen && <FindBar streamRef={ref} focus={findFocus} onClose={onCloseFind} />}
          <div
            ref={ref}
            // The conversation is read and copied like a document; focusable so ⌘F reaches it.
            className={clsx(styles.stream, selectableText)}
            tabIndex={-1}
            onFocusCapture={() => {
              followRequest.current = null;
            }}
            onTouchStart={(e) => {
              touchY.current = e.touches.length === 1 ? e.touches[0]!.clientY : null;
            }}
            onTouchMove={(e) => {
              markUserScroll();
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
                markUserScroll();
                stopFollowing(e.target);
              } else if (
                e.key === "ArrowDown" ||
                e.key === "PageDown" ||
                e.key === "End" ||
                (e.key === " " && !e.shiftKey && !isInteractiveTarget(e.target))
              ) {
                markUserScroll();
                scrollTowardEnd(e.target);
              }
            }}
            onPointerDown={(e) => {
              if (isInteractiveTarget(e.target)) return;
              if (e.target === e.currentTarget) markUserScroll();
              scrollingUp.current = false;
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
              const contentHeight = el.scrollHeight - slack.current;
              const laidOut =
                contentHeight !== seenHeight.current.content || el.clientHeight !== seenHeight.current.view;
              seenHeight.current = {
                content: contentHeight,
                view: el.clientHeight,
              };
              const byUser =
                scrollbarDragging.current ||
                (!followRequest.current && (performance.now() - userScrolled.current < 500 || !laidOut));
              const wasStick = position.current.stick;
              const movedDown = el.scrollTop > position.current.top;
              const stayedAtEnd =
                wasStick &&
                (el.scrollTop === position.current.top ||
                  (!scrollbarDragging.current &&
                    performance.now() - userScrolled.current >= 500 &&
                    Math.abs(el.scrollTop - position.current.top) <= 1));
              if (!wasStick) holdShownRow();
              trimSlack();
              // A small downward adjustment near the end still belongs to the reader.
              // Allow for rounding only when deciding whether to resume following.
              const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
              const stick = (atEnd && !scrollingUp.current && (movedDown || stayedAtEnd)) || (wasStick && !byUser);
              // Still following: back to the end the offset was moved away from.
              if (stick && !atEnd && !dragging.current && slack.current === 0) scrollStreamTo(el, el.scrollHeight);
              if (stick) shownRow.current = null;
              position.current = { top: el.scrollTop, stick };
              positions.set(key, position.current);
              updateJumpVisibility(el);
              syncActiveTurn(el);
              // Reached the top of what is painted: fetch the earlier entries, but only
              // once the drag has settled.
              if (loadTimer.current !== null) window.clearTimeout(loadTimer.current);
              if (!position.current.stick && el.scrollTop < 120 && !dragging.current) loadWhenStill();
              else if (position.current.stick && !wasStick && start > 0 && !dragging.current && canAutoLoadMore())
                loadWhenStill();
              if (!position.current.stick && shownRow.current === null) takeShownRow();
            }}
            // Copy, plus Quote for a selection: replies to it in the composer.
            onContextMenu={(e) => {
              const text = selectionIn(e.currentTarget);
              const items = copyMenuFor(e.target) ?? [];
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
            <WorkingRow task={task} entries={entries} subagent={subagent} />
          </div>
          {userTurns.length >= 3 && <TurnRail turns={userTurns} activeRow={effectiveActiveTurn} onJump={jumpToTurn} />}
          {away && !!entries?.length && <JumpToLatest onJump={jumpToLatest} />}
        </div>
      </KeepFoldHeader.Provider>
    </OpenFolds.Provider>
  );
}

interface TurnMarker {
  rowIndex: number;
  turnNumber: number;
  preview: string;
}

/** Most ticks the turn rail shows at once; longer conversations scroll a window over them. */
const RAIL_WINDOW = 24;
/** Ticks kept between the active turn and a window edge while the window follows it. */
const RAIL_MARGIN = 2;
/** Wheel distance that moves the rail window by one tick. */
const RAIL_WHEEL_STEP = 24;

function clampRailStart(start: number, count: number) {
  return Math.max(0, Math.min(start, count - RAIL_WINDOW));
}

/** The window start that keeps `active` at least {@link RAIL_MARGIN} ticks inside it. */
function railStartShowing(start: number, active: number, count: number) {
  if (active < 0) return clampRailStart(start, count);
  if (active < start + RAIL_MARGIN) return clampRailStart(active - RAIL_MARGIN, count);
  if (active > start + RAIL_WINDOW - 1 - RAIL_MARGIN)
    return clampRailStart(active - RAIL_WINDOW + 1 + RAIL_MARGIN, count);
  return clampRailStart(start, count);
}

/**
 * Minimal right-edge turn navigation ticks for long multi-turn conversations. Past
 * {@link RAIL_WINDOW} turns it shows a window that follows the active turn, scrolls
 * with the wheel, and counts the turns hidden above and below.
 */
function TurnRail({
  turns,
  activeRow,
  onJump,
}: {
  turns: readonly TurnMarker[];
  activeRow: number | null;
  onJump: (rowIndex: number) => void;
}) {
  const tx = useTx();
  const [previewRow, setPreviewRow] = useState<number | null>(null);
  const count = turns.length;
  const activeIndex = turns.findIndex((t) => t.rowIndex === activeRow);
  const [start, setStart] = useState(() => railStartShowing(count, activeIndex, count));
  const [followed, setFollowed] = useState({ activeIndex, count });
  const wheel = useRef(0);
  // The window follows the conversation: scrolling the stream to another turn, or a new
  // turn arriving, brings the active tick back into view after the rail was scrolled away.
  if (followed.activeIndex !== activeIndex || followed.count !== count) {
    setFollowed({ activeIndex, count });
    setStart(railStartShowing(start, activeIndex, count));
  }
  const first = clampRailStart(start, count);
  const visible = turns.slice(first, first + RAIL_WINDOW);
  const above = first;
  const below = count - first - visible.length;
  const shift = (by: number) => setStart((s) => clampRailStart(clampRailStart(s, count) + by, count));
  const onWheel = (event: ReactWheelEvent) => {
    if (count <= RAIL_WINDOW) return;
    wheel.current += event.deltaY;
    const steps = Math.trunc(wheel.current / RAIL_WHEEL_STEP);
    if (!steps) return;
    wheel.current -= steps * RAIL_WHEEL_STEP;
    shift(steps);
  };
  const page = RAIL_WINDOW - RAIL_MARGIN;
  return (
    <nav className={styles.turnRail} aria-label={tx("Conversation turns")} onWheel={onWheel}>
      {above > 0 && (
        <button
          type="button"
          className={styles.turnRailMore}
          aria-label={tx`${above} more above`}
          title={tx`${above} more above`}
          onClick={() => shift(-page)}
        >
          +{above}
        </button>
      )}
      {visible.map((turn, i) => {
        const active = turn.rowIndex === activeRow;
        const showingPreview = turn.rowIndex === previewRow;
        const label = turn.preview ? `#${turn.turnNumber} ${turn.preview}` : tx`Turn ${turn.turnNumber}`;
        // The ticks next to a hidden stretch fade out so the window reads as continuing.
        const edge =
          (above > 0 && i < RAIL_MARGIN) || (below > 0 && i >= visible.length - RAIL_MARGIN)
            ? Math.min(i, visible.length - 1 - i) + 1
            : undefined;
        return (
          <button
            key={turn.rowIndex}
            type="button"
            className={clsx(styles.turnRailTick, active && styles.turnRailTickActive)}
            data-edge={edge}
            aria-label={label}
            aria-current={active ? "location" : undefined}
            onClick={() => onJump(turn.rowIndex)}
            onMouseEnter={() => setPreviewRow(turn.rowIndex)}
            onMouseLeave={() => setPreviewRow((prev) => (prev === turn.rowIndex ? null : prev))}
            onFocus={() => setPreviewRow(turn.rowIndex)}
            onBlur={() => setPreviewRow((prev) => (prev === turn.rowIndex ? null : prev))}
          >
            <span className={styles.turnRailBar} aria-hidden="true" />
            {showingPreview && (
              <span className={styles.turnRailLabel} aria-hidden="true">
                <span className={styles.turnRailNum}>#{turn.turnNumber}</span>
                {turn.preview && <span className={styles.turnRailPreview}>{turn.preview}</span>}
              </span>
            )}
          </button>
        );
      })}
      {below > 0 && (
        <button
          type="button"
          className={styles.turnRailMore}
          aria-label={tx`${below} more below`}
          title={tx`${below} more below`}
          onClick={() => shift(page)}
        >
          +{below}
        </button>
      )}
    </nav>
  );
}

/** One click back to the stream's end. */
function JumpToLatest({ onJump }: { onJump: () => void }) {
  return (
    <IconButton
      className={styles.jumpToLatest}
      title="Jump to Latest"
      icon="arrow-down"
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
