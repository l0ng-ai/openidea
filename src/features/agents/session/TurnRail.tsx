import type { AgentEntry } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { pointerRests, SearchField } from "@/ui";
import clsx from "clsx";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { formatSentAt, userMessageText } from "../conversation";
import { historyPage } from "../historyPage";
import styles from "../Session.module.css";
import { swarmNotice } from "../swarm";

export interface TurnMarker {
  rowIndex: number;
  turnNumber: number;
  preview: string;
  steered?: boolean;
  subIndex?: number;
  sentMs?: number | null;
}

export interface RailTick {
  turn: TurnMarker;
  active: boolean;
  steered: boolean;
}

/** Recent turns preloaded when opening a very long conversation at its end. */
export const PRELOAD_TURNS = 24;
/** Most resting ticks shown along the right edge; longer chats sample proportionally. */
const MAX_RAIL_TICKS = 28;
/** Minimum total turns before the resting right-edge rail appears. */
const MIN_RAIL_TURNS = 3;
/** Show the inline filter field on hover once a conversation reaches this many turns. */
const FILTER_THRESHOLD = 10;
/** Row height (px) inside the scrollable outline list; matches `.turnOutlineItem`. */
const OUTLINE_ROW_HEIGHT = 28;
/** Render all rows directly up to this count; virtualize larger outlines. */
const VIRTUALIZE_THRESHOLD = 60;
const VIRTUAL_OVERSCAN = 8;
const DEFAULT_VIEWPORT_HEIGHT = 360;
const HOVER_OPEN_DELAY_MS = 100;
const HOVER_CLOSE_DELAY_MS = 200;
const PREVIEW_MAX_CHARS = 240;

/** Whether an entry renders as a user-authored prompt in the conversation stream. */
export function isVisibleUserMessage(entry: AgentEntry): entry is Extract<AgentEntry, { type: "user" }> {
  return entry.type === "user" && !entry.recovery && swarmNotice(entry.text) === null;
}

function formatTurnPreview(text: string): string {
  const clean = userMessageText(text).trim().replace(/\s+/g, " ");
  return clean.length > PREVIEW_MAX_CHARS ? `${clean.slice(0, PREVIEW_MAX_CHARS - 1)}…` : clean;
}

export function formatTurnTag(turn: Pick<TurnMarker, "turnNumber" | "steered" | "subIndex">): string {
  return turn.steered && turn.subIndex ? `#${turn.turnNumber}.${turn.subIndex}` : `#${turn.turnNumber}`;
}

/** Builds navigable turn markers across both unloaded earlier pages and loaded entries. */
export function buildUserTurns(entries: AgentEntry[] | null, offset: number): TurnMarker[] {
  if (!entries) return [];
  const list: TurnMarker[] = [];
  let turnNumber = 0;
  let subIndex = 0;
  for (const [rowIndex, preview] of historyPage(entries)?.earlier ?? []) {
    if (swarmNotice(preview) !== null) continue;
    turnNumber += 1;
    list.push({
      rowIndex,
      turnNumber,
      preview: formatTurnPreview(preview),
    });
  }
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!isVisibleUserMessage(entry)) continue;
    if (!entry.steered) {
      turnNumber += 1;
      subIndex = 0;
    } else {
      subIndex += 1;
    }
    list.push({
      rowIndex: offset + i,
      turnNumber: Math.max(1, turnNumber),
      preview: formatTurnPreview(entry.text),
      sentMs: entry.sentMs ?? null,
      ...(entry.steered ? { steered: true, subIndex } : {}),
    });
  }
  return list;
}

/**
 * Maps the conversation's turns onto at most `maxTicks` proportional resting ticks so the
 * active bar always reflects the real vertical position across the whole history.
 */
export function sampleRailTicks(
  turns: readonly TurnMarker[],
  activeIndex: number,
  maxTicks = MAX_RAIL_TICKS,
): RailTick[] {
  const count = turns.length;
  if (count <= maxTicks) {
    return turns.map((turn, i) => ({
      turn,
      active: i === activeIndex,
      steered: !!turn.steered,
    }));
  }
  const ticks: RailTick[] = [];
  for (let b = 0; b < maxTicks; b++) {
    const start = Math.floor((b * count) / maxTicks);
    const end = Math.floor(((b + 1) * count) / maxTicks);
    const active = activeIndex >= start && activeIndex < end;
    const repIndex = active
      ? activeIndex
      : b === 0
        ? 0
        : b === maxTicks - 1
          ? count - 1
          : Math.floor((start + end - 1) / 2);
    const slice = turns.slice(start, end);
    ticks.push({
      turn: turns[repIndex]!,
      active,
      steered: slice.every((t) => !!t.steered),
    });
  }
  return ticks;
}

/** Case-insensitive multi-term match against both the `#N` tag and prompt preview text. */
export function matchesTurnQuery(turn: TurnMarker, query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return true;
  const tag = formatTurnTag(turn).toLowerCase();
  const bareTag = tag.slice(1);
  const haystack = turn.preview.toLowerCase();
  const terms = trimmed.split(/\s+/);
  return terms.every((term) => {
    const clean = term.startsWith("#") ? term.slice(1) : term;
    return tag.includes(term) || (clean.length > 0 && bareTag.startsWith(clean)) || haystack.includes(term);
  });
}

type OpenMode = "closed" | "hover" | "pinned";

interface TurnRailProps {
  turns: readonly TurnMarker[];
  activeRow: number | null;
  onJump: (rowIndex: number) => void;
  /** Bumped by `agents.jumpToTurn` to open and focus the scrollable outline popover. */
  openRequest?: number;
  /** Restores focus to the stream when dismissing or selecting from the keyboard. */
  onReturnFocus?: () => void;
}

function centeredScrollTop(count: number, activeIndex: number, height: number): number {
  const targetIndex = activeIndex >= 0 ? activeIndex : Math.max(0, count - 1);
  const maxScroll = Math.max(0, count * OUTLINE_ROW_HEIGHT - height);
  return Math.max(
    0,
    Math.min(maxScroll, Math.round(targetIndex * OUTLINE_ROW_HEIGHT - (height - OUTLINE_ROW_HEIGHT) / 2)),
  );
}

/**
 * Quiet right-edge position rail that expands on hover (or via `Go to Turn…`) into a
 * scrollable, filterable conversation outline covering every user turn and steered follow-up.
 */
export function TurnRail({ turns, activeRow, onJump, openRequest = 0, onReturnFocus }: TurnRailProps) {
  const tx = useTx();
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const previousMode = useRef<OpenMode>("closed");

  const [openMode, setOpenMode] = useState<OpenMode>("closed");
  const [seenRequest, setSeenRequest] = useState(openRequest);
  const [query, setQuery] = useState("");
  const [highlightRow, setHighlightRow] = useState<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT);

  const activeIndex = useMemo(() => turns.findIndex((t) => t.rowIndex === activeRow), [turns, activeRow]);

  // Open pinned outline synchronously when invoked via `Go to Turn…`.
  if (openRequest !== seenRequest) {
    setSeenRequest(openRequest);
    if (turns.length) {
      setQuery("");
      setHighlightRow(activeRow);
      setScrollTop(centeredScrollTop(turns.length, activeIndex, viewportHeight));
      setOpenMode("pinned");
    }
  }

  const open = openMode !== "closed";
  const pinned = openMode === "pinned";
  const showRail = turns.length >= MIN_RAIL_TURNS;
  const showFilter = pinned || turns.length >= FILTER_THRESHOLD;

  const railTicks = useMemo(
    () => (showRail ? sampleRailTicks(turns, activeIndex, MAX_RAIL_TICKS) : []),
    [showRail, turns, activeIndex],
  );
  const filtered = useMemo(
    () => (query.trim() ? turns.filter((turn) => matchesTurnQuery(turn, query)) : turns),
    [turns, query],
  );

  const effectiveHighlightIndex = useMemo(() => {
    if (!filtered.length) return -1;
    if (highlightRow !== null) {
      const idx = filtered.findIndex((t) => t.rowIndex === highlightRow);
      if (idx >= 0) return idx;
    }
    if (!query.trim() && activeRow !== null) {
      const idx = filtered.findIndex((t) => t.rowIndex === activeRow);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [filtered, highlightRow, query, activeRow]);

  const clearTimers = useCallback(() => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current);
      openTimer.current = null;
    }
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const close = useCallback(
    (restoreFocus = false) => {
      clearTimers();
      setOpenMode("closed");
      setQuery("");
      setHighlightRow(null);
      if (restoreFocus) {
        const target = previousFocus.current;
        previousFocus.current = null;
        if (target?.isConnected && !rootRef.current?.contains(target)) target.focus({ preventScroll: true });
        else onReturnFocus?.();
      } else {
        previousFocus.current = null;
      }
    },
    [clearTimers, onReturnFocus],
  );

  useEffect(() => clearTimers, [clearTimers]);

  // Center the active turn in the DOM list on open, and focus the filter in pinned mode.
  useLayoutEffect(() => {
    const justOpened = open && previousMode.current === "closed";
    const justPinned = pinned && previousMode.current !== "pinned";
    previousMode.current = openMode;
    if (!justOpened && !justPinned) return;
    clearTimers();
    const list = listRef.current;
    if (justOpened && list) {
      const measured = list.clientHeight > 0 ? list.clientHeight : viewportHeight;
      list.scrollTop = centeredScrollTop(turns.length, activeIndex, measured);
    }
    if (justPinned) {
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && !rootRef.current?.contains(activeEl)) {
        previousFocus.current = activeEl;
      }
      if (filterRef.current) filterRef.current.focus({ preventScroll: true });
      else listRef.current?.focus({ preventScroll: true });
    }
  }, [openMode, open, pinned, activeIndex, turns.length, viewportHeight, clearTimers]);

  // Dismiss on outside pointer press, Escape, or window blur while open.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    const onBlur = () => close(false);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open, close]);

  const openOnHover = useCallback(() => {
    setScrollTop(centeredScrollTop(turns.length, activeIndex, viewportHeight));
    setOpenMode((prev) => (prev === "closed" ? "hover" : prev));
  }, [turns.length, activeIndex, viewportHeight]);

  const handlePointerEnter = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    if (openMode !== "closed" || openTimer.current !== null) return;
    openTimer.current = window.setTimeout(() => {
      openTimer.current = null;
      openOnHover();
    }, HOVER_OPEN_DELAY_MS);
  };

  const handlePointerLeave = () => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current);
      openTimer.current = null;
    }
    if (openMode !== "hover") return;
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setOpenMode((prev) => (prev === "hover" ? "closed" : prev));
      setQuery("");
      setHighlightRow(null);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const scrollIndexIntoView = useCallback(
    (index: number) => {
      const list = listRef.current;
      if (!list || index < 0) return;
      const vh = list.clientHeight > 0 ? list.clientHeight : viewportHeight;
      const rowTop = index * OUTLINE_ROW_HEIGHT;
      const rowBottom = rowTop + OUTLINE_ROW_HEIGHT;
      if (rowTop < list.scrollTop) {
        list.scrollTop = rowTop;
        setScrollTop(rowTop);
      } else if (rowBottom > list.scrollTop + vh) {
        const nextTop = rowBottom - vh;
        list.scrollTop = nextTop;
        setScrollTop(nextTop);
      }
    },
    [viewportHeight],
  );

  const selectTurn = useCallback(
    (rowIndex: number, restoreFocus = false) => {
      onJump(rowIndex);
      close(restoreFocus);
    },
    [onJump, close],
  );

  const handleOutlineKeyDown = (event: ReactKeyboardEvent) => {
    const inInput = event.target instanceof HTMLInputElement;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!filtered.length) return;
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = Math.max(0, Math.min(filtered.length - 1, effectiveHighlightIndex + delta));
      setHighlightRow(filtered[next]!.rowIndex);
      scrollIndexIntoView(next);
      return;
    }
    if (event.key === "PageDown" || event.key === "PageUp") {
      if (!filtered.length) return;
      event.preventDefault();
      const step = Math.max(1, Math.floor(viewportHeight / OUTLINE_ROW_HEIGHT) - 1);
      const delta = event.key === "PageDown" ? step : -step;
      const next = Math.max(0, Math.min(filtered.length - 1, effectiveHighlightIndex + delta));
      setHighlightRow(filtered[next]!.rowIndex);
      scrollIndexIntoView(next);
      return;
    }
    if (!inInput && (event.key === "Home" || event.key === "End")) {
      if (!filtered.length) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : filtered.length - 1;
      setHighlightRow(filtered[next]!.rowIndex);
      scrollIndexIntoView(next);
      return;
    }
    if (event.key === "Enter" && effectiveHighlightIndex >= 0) {
      event.preventDefault();
      selectTurn(filtered[effectiveHighlightIndex]!.rowIndex, true);
    }
  };

  if (!showRail && !open) return null;

  const virtualize = filtered.length > VIRTUALIZE_THRESHOLD;
  const startIdx = virtualize ? Math.max(0, Math.floor(scrollTop / OUTLINE_ROW_HEIGHT) - VIRTUAL_OVERSCAN) : 0;
  const endIdx = virtualize
    ? Math.min(filtered.length, Math.ceil((scrollTop + viewportHeight) / OUTLINE_ROW_HEIGHT) + VIRTUAL_OVERSCAN)
    : filtered.length;
  const visibleItems = virtualize ? filtered.slice(startIdx, endIdx) : filtered;
  const countLabel = query.trim() ? `${filtered.length} / ${turns.length}` : String(turns.length);

  const renderOutlineItem = (turn: TurnMarker, index: number) => {
    const tag = formatTurnTag(turn);
    const active = turn.rowIndex === activeRow;
    const highlighted = index === effectiveHighlightIndex && (pinned || highlightRow !== null);
    const displayText = turn.preview || tx`Turn ${turn.turnNumber}`;
    const timeLabel = turn.sentMs != null ? formatSentAt(turn.sentMs) : null;
    const title = timeLabel ? `${tag} · ${timeLabel}\n${displayText}` : `${tag} ${displayText}`;
    const follow = (e: ReactMouseEvent) => {
      if (highlightRow !== null && !pointerRests(e)) setHighlightRow(turn.rowIndex);
    };
    const ariaLabel = turn.preview ? `${tag} ${turn.preview}` : tx`Turn ${turn.turnNumber}`;
    return (
      <button
        key={turn.rowIndex}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={highlighted}
        aria-current={active ? "location" : undefined}
        aria-label={ariaLabel}
        title={title}
        data-steered={turn.steered ? "" : undefined}
        className={clsx(
          styles.turnOutlineItem,
          turn.steered && styles.turnOutlineItemSteered,
          active && styles.turnOutlineItemActive,
          highlighted && styles.turnOutlineItemHighlighted,
        )}
        style={
          virtualize
            ? {
                position: "absolute",
                top: index * OUTLINE_ROW_HEIGHT,
                left: 0,
                right: 0,
                height: OUTLINE_ROW_HEIGHT,
              }
            : undefined
        }
        onClick={() => selectTurn(turn.rowIndex, false)}
        onMouseEnter={follow}
        onMouseMove={follow}
      >
        <span className={styles.turnOutlineNum}>{tag}</span>
        <span className={styles.turnOutlineText}>{displayText}</span>
      </button>
    );
  };

  return (
    <div
      ref={rootRef}
      className={clsx(styles.turnNav, open && styles.turnNavOpen, pinned && styles.turnNavPinned)}
      onMouseEnter={handlePointerEnter}
      onMouseLeave={handlePointerLeave}
      onBlur={(event) => {
        if (pinned && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close(false);
      }}
    >
      {open && (
        <div
          className={styles.turnOutline}
          role="dialog"
          aria-label={tx("Conversation turns")}
          onKeyDown={handleOutlineKeyDown}
        >
          <div className={styles.turnOutlineHeader}>
            {showFilter ? (
              <SearchField
                ref={filterRef}
                variant="bare"
                value={query}
                onChange={(value) => {
                  setQuery(value);
                  setOpenMode("pinned");
                  setHighlightRow(null);
                  if (listRef.current) listRef.current.scrollTop = 0;
                  setScrollTop(0);
                }}
                onFocus={() => setOpenMode("pinned")}
                aria-label="Filter turns"
                placeholder="Filter turns…"
                className={styles.turnOutlineFilter}
                trailing={<span className={styles.turnOutlineCount}>{countLabel}</span>}
              />
            ) : (
              <div className={styles.turnOutlineTitleRow}>
                <span className={styles.turnOutlineTitle}>{tx("Turns")}</span>
                <span className={styles.turnOutlineCount}>{countLabel}</span>
              </div>
            )}
          </div>
          <div
            ref={listRef}
            className={styles.turnOutlineList}
            role="listbox"
            aria-label={tx("Turns")}
            tabIndex={-1}
            onScroll={(event) => {
              const el = event.currentTarget;
              setScrollTop(el.scrollTop);
              if (el.clientHeight > 0 && el.clientHeight !== viewportHeight) {
                setViewportHeight(el.clientHeight);
              }
            }}
          >
            {filtered.length === 0 ? (
              <div className={styles.turnOutlineEmpty}>{tx("No matching turns")}</div>
            ) : virtualize ? (
              <div className={styles.turnOutlineSpacer} style={{ height: filtered.length * OUTLINE_ROW_HEIGHT }}>
                {visibleItems.map((turn, offsetIdx) => renderOutlineItem(turn, startIdx + offsetIdx))}
              </div>
            ) : (
              visibleItems.map((turn, index) => renderOutlineItem(turn, index))
            )}
          </div>
        </div>
      )}
      {showRail && (
        <nav className={styles.turnRail} aria-label={tx("Conversation turns")}>
          {railTicks.map((tick) => {
            const tag = formatTurnTag(tick.turn);
            const label = tick.turn.preview ? `${tag} ${tick.turn.preview}` : tx`Turn ${tick.turn.turnNumber}`;
            return (
              <button
                key={tick.turn.rowIndex}
                type="button"
                tabIndex={!pinned && tick === railTicks[0] ? 0 : -1}
                className={clsx(styles.turnRailTick, tick.active && styles.turnRailTickActive)}
                data-steered={tick.steered ? "" : undefined}
                aria-label={label}
                aria-current={tick.active ? "location" : undefined}
                onClick={() => selectTurn(tick.turn.rowIndex, false)}
                onFocus={(event) => {
                  if (event.currentTarget.matches(":focus-visible")) setOpenMode("pinned");
                  else if (openMode === "closed") openOnHover();
                }}
              >
                <span className={styles.turnRailBar} aria-hidden="true" />
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}
