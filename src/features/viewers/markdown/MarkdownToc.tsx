/**
 * Floating and pinnable Table of Contents sidebar for Markdown Preview Only
 * and Live Preview:
 * - Unpinned (default): a compact, vertically centered right-edge tick-mark rail
 *   showing heading hierarchy and reading progress; hovering (with a short intent
 *   delay), clicking, or pressing Enter/Space/ArrowDown opens an inward floating
 *   outline popover without shifting document layout.
 * - Pinned: docks as a right sidebar panel alongside the document when the pane
 *   is wide enough, falling back to the floating rail on narrower panes.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import clsx from "clsx";
import { tx } from "@/platform/i18n";
import { IconButton, Scrollbar, T, hideNativeScrollbar } from "@/ui";
import {
  TOC_MIN_HEADINGS,
  TOC_MIN_PANE_WIDTH,
  TOC_MIN_PINNED_PANE_WIDTH,
  activeHeadingIndex,
  extractHeadings,
  headingScrollOffset,
  initMarkdownTocTab,
  isMarkdownTocPinned,
  openAncestorDetails,
  sameHeadings,
  toggleMarkdownTocPinned,
  useMarkdownToc,
  type TocHeading,
} from "./toc";
import styles from "./MarkdownToc.module.css";

const HOVER_OPEN_DELAY_MS = 140;
const HOVER_CLOSE_DELAY_MS = 180;
const DENSE_TICK_THRESHOLD = 28;

export interface MarkdownTocProps {
  /** Owning editor tab ID (isolates pin state per open tab). */
  tabId: string;
  /** File path used to persist the pin decision across reopens (omitted/empty for drafts). */
  filePath?: string;
  /** Outer flex pane wrapping the TOC and scroll container (measured for responsive hide/dock). */
  paneRef: RefObject<HTMLElement | null>;
  /** Scrollable document element whose `scrollTop` tracks reading position. */
  scrollRef: RefObject<HTMLElement | null>;
  /** Subtree containing rendered headings; defaults to `scrollRef`. */
  contentRef?: RefObject<HTMLElement | null>;
  /** Whether the tab/pane is currently shown. */
  shown: boolean;
  /** Optional revision value that triggers an immediate heading re-scan when changed. */
  revision?: unknown;
  /** Custom navigation callback (e.g. Preview Only history, Structure sync, and reveal pulse). */
  onSelectHeading?: (heading: TocHeading, index: number, openedDetails: HTMLDetailsElement[]) => void;
}

/** Keeps `child` inside `container`'s visible vertical bounds without scrolling ancestor panes. */
function keepChildVisible(container: HTMLElement, child: HTMLElement): void {
  const cRect = container.getBoundingClientRect();
  const itemRect = child.getBoundingClientRect();
  if (cRect.height <= 0 || itemRect.height <= 0) return;
  const pad = 4;
  if (itemRect.top < cRect.top + pad) {
    container.scrollTop -= cRect.top + pad - itemRect.top;
  } else if (itemRect.bottom > cRect.bottom - pad) {
    container.scrollTop += itemRect.bottom - (cRect.bottom - pad);
  }
}

export function MarkdownToc({
  tabId,
  filePath,
  paneRef,
  scrollRef,
  contentRef,
  shown,
  revision,
  onSelectHeading,
}: MarkdownTocProps) {
  const visiblePref = useMarkdownToc((s) => s.visible);
  const pinnedPref = useMarkdownToc((s) => isMarkdownTocPinned(s, tabId, filePath));

  useEffect(() => initMarkdownTocTab(tabId, filePath), [tabId, filePath]);

  const [headings, setHeadings] = useState<TocHeading[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [paneWidth, setPaneWidth] = useState(0);
  const [popoverOpen, setPopoverOpen] = useState(false);

  const listId = useId();
  const hostRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const headingsRef = useRef<TocHeading[]>([]);
  const clickedJumpRef = useRef<{ index: number; targetTop: number } | null>(null);
  const openTimerRef = useRef<number>(0);
  const closeTimerRef = useRef<number>(0);
  const suppressTimerRef = useRef<number>(0);
  const suppressHoverRef = useRef(false);
  const focusActiveOnOpenRef = useRef(false);

  const clearTimers = useCallback(() => {
    window.clearTimeout(openTimerRef.current);
    window.clearTimeout(closeTimerRef.current);
    window.clearTimeout(suppressTimerRef.current);
    openTimerRef.current = 0;
    closeTimerRef.current = 0;
    suppressTimerRef.current = 0;
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  // Measure the enclosing pane width for responsive hide (< 480px) and pinned-dock fallback (< 640px).
  // Use useEffect so the parent paneRef is guaranteed to be attached on initial mount.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane || !shown) return;
    const measure = () => {
      const next = Math.round(pane.clientWidth);
      if (next > 0 && next < TOC_MIN_PANE_WIDTH) setPopoverOpen(false);
      setPaneWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(pane);
    return () => ro.disconnect();
  }, [paneRef, shown]);

  const syncActiveFromScroll = useCallback(() => {
    const scrollEl = scrollRef.current;
    const current = headingsRef.current;
    if (!scrollEl || current.length === 0) return;
    const jump = clickedJumpRef.current;
    if (jump !== null) {
      if (Math.abs(scrollEl.scrollTop - jump.targetTop) <= 6) {
        setActiveIndex((prev) => (prev === jump.index ? prev : jump.index));
        return;
      }
      clickedJumpRef.current = null;
    }
    const next = activeHeadingIndex(current, scrollEl);
    if (next >= 0) setActiveIndex((prev) => (prev === next ? prev : next));
  }, [scrollRef]);

  // Observe heading mutations inside the Markdown content root.
  useEffect(() => {
    if (!shown) return;
    const root = contentRef?.current ?? scrollRef.current;
    if (!root) return;

    let frame = 0;
    const refresh = () => {
      const next = extractHeadings(root);
      if (!sameHeadings(headingsRef.current, next)) {
        headingsRef.current = next;
        clickedJumpRef.current = null;
        setHeadings(next);
      }
      syncActiveFromScroll();
    };
    const schedule = () => {
      if (frame) return;
      let immediate = false;
      const id = requestAnimationFrame(() => {
        immediate = true;
        frame = 0;
        refresh();
      });
      if (!immediate) frame = id;
    };

    refresh();
    const observer = new MutationObserver(schedule);
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [contentRef, scrollRef, shown, revision, syncActiveFromScroll]);

  // Track active heading as the document scrolls.
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || !shown) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      let immediate = false;
      const id = requestAnimationFrame(() => {
        immediate = true;
        frame = 0;
        syncActiveFromScroll();
      });
      if (!immediate) frame = id;
    };
    const clearJumpLock = () => {
      clickedJumpRef.current = null;
    };
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    const gestures = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
    for (const event of gestures) {
      scrollEl.addEventListener(event, clearJumpLock, { capture: true, passive: true });
    }
    return () => {
      cancelAnimationFrame(frame);
      scrollEl.removeEventListener("scroll", onScroll);
      for (const event of gestures) {
        scrollEl.removeEventListener(event, clearJumpLock, true);
      }
    };
  }, [scrollRef, shown, syncActiveFromScroll]);

  const wideEnough = paneWidth === 0 || paneWidth >= TOC_MIN_PANE_WIDTH;
  const canDockPinned = paneWidth === 0 || paneWidth >= TOC_MIN_PINNED_PANE_WIDTH;
  const isShown = shown && visiblePref && wideEnough && headings.length >= TOC_MIN_HEADINGS;
  const isDocked = isShown && pinnedPref && canDockPinned;
  const effectivePopoverOpen = popoverOpen && isShown && !isDocked;
  const clampedActive = headings.length > 0 ? Math.min(Math.max(activeIndex, 0), headings.length - 1) : 0;

  // Cancel pending hover timers whenever the floating rail is not active.
  useEffect(() => {
    if (!isShown || isDocked) clearTimers();
  }, [isShown, isDocked, clearTimers]);

  // Close floating popover on outside pointer down.
  useEffect(() => {
    if (!effectivePopoverOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (hostRef.current && event.target instanceof Node && !hostRef.current.contains(event.target)) {
        clearTimers();
        setPopoverOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [effectivePopoverOpen, clearTimers]);

  // Move focus to the active heading when opened from the keyboard.
  useLayoutEffect(() => {
    if (!effectivePopoverOpen || !focusActiveOnOpenRef.current) return;
    focusActiveOnOpenRef.current = false;
    const list = listRef.current;
    if (!list) return;
    const buttons = list.querySelectorAll<HTMLButtonElement>("button[data-toc-item]");
    const target = buttons[clampedActive] ?? buttons[0];
    target?.focus({ preventScroll: true });
    if (target) keepChildVisible(list, target);
  }, [effectivePopoverOpen, clampedActive]);

  // Keep the active heading button and tick visible when scrolling long outlines.
  useEffect(() => {
    if (!isShown) return;
    if (isDocked || effectivePopoverOpen) {
      const list = listRef.current;
      const activeBtn = list?.querySelector<HTMLElement>('button[data-toc-item][data-active="true"]');
      if (list && activeBtn) keepChildVisible(list, activeBtn);
    } else {
      const rail = triggerRef.current;
      const activeTick = rail?.querySelector<HTMLElement>('[data-toc-tick][data-state="active"]');
      if (rail && activeTick) keepChildVisible(rail, activeTick);
    }
  }, [isShown, isDocked, effectivePopoverOpen, clampedActive, headings.length]);

  const handleMouseEnter = () => {
    if (isDocked) return;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = 0;
    if (effectivePopoverOpen || suppressHoverRef.current) return;
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = 0;
      setPopoverOpen(true);
    }, HOVER_OPEN_DELAY_MS);
  };

  const handleMouseLeave = () => {
    suppressHoverRef.current = false;
    window.clearTimeout(suppressTimerRef.current);
    suppressTimerRef.current = 0;
    if (isDocked) return;
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = 0;
    if (!effectivePopoverOpen) return;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = 0;
      setPopoverOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  };

  const handleTriggerClick = () => {
    clearTimers();
    suppressHoverRef.current = false;
    setPopoverOpen((prev) => !prev);
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      clearTimers();
      focusActiveOnOpenRef.current = true;
      setPopoverOpen(true);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      clearTimers();
      if (effectivePopoverOpen) {
        setPopoverOpen(false);
      } else {
        focusActiveOnOpenRef.current = true;
        setPopoverOpen(true);
      }
    } else if (event.key === "Escape" && effectivePopoverOpen) {
      event.preventDefault();
      clearTimers();
      setPopoverOpen(false);
    }
  };

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const list = listRef.current;
    if (!list) return;
    if (event.key === "Escape" && !isDocked) {
      event.preventDefault();
      event.stopPropagation();
      clearTimers();
      setPopoverOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
      return;
    }
    const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>("button[data-toc-item]"));
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex = -1;
    if (event.key === "ArrowDown") {
      nextIndex = currentIndex < 0 ? 0 : Math.min(buttons.length - 1, currentIndex + 1);
    } else if (event.key === "ArrowUp") {
      nextIndex = currentIndex < 0 ? buttons.length - 1 : Math.max(0, currentIndex - 1);
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = buttons.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      const target = buttons[nextIndex]!;
      target.focus({ preventScroll: true });
      keepChildVisible(list, target);
    }
  };

  const handleItemClick = (heading: TocHeading, index: number, fromKeyboard: boolean) => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || !heading.element.isConnected) return;
    const openedDetails = openAncestorDetails(heading.element, scrollEl);
    const targetTop = headingScrollOffset(heading.element, scrollEl);
    clickedJumpRef.current = { index, targetTop };
    setActiveIndex(index);

    if (onSelectHeading) {
      onSelectHeading(heading, index, openedDetails);
      clickedJumpRef.current = { index, targetTop: scrollEl.scrollTop };
    } else {
      scrollEl.scrollTop = targetTop;
    }

    if (!isDocked) {
      clearTimers();
      if (!fromKeyboard) {
        suppressHoverRef.current = true;
        suppressTimerRef.current = window.setTimeout(() => {
          suppressTimerRef.current = 0;
          suppressHoverRef.current = false;
        }, 50);
      }
      setPopoverOpen(false);
      if (fromKeyboard) triggerRef.current?.focus({ preventScroll: true });
    }
  };

  const handleTogglePin = () => {
    clearTimers();
    suppressHoverRef.current = false;
    toggleMarkdownTocPinned(tabId, filePath);
    setPopoverOpen(false);
  };

  if (!isShown) return null;

  const panelBody = (
    <>
      <div className={styles.header}>
        <span className={styles.headerTitle}>
          <T>Table of Contents</T>
        </span>
        {canDockPinned && (
          <IconButton
            icon="pin"
            size="small"
            iconSize={14}
            pressed={pinnedPref}
            title={pinnedPref ? "Unpin Table of Contents" : "Pin Table of Contents"}
            onClick={handleTogglePin}
          />
        )}
      </div>
      <div className={styles.listWrap}>
        <div
          id={listId}
          ref={listRef}
          className={clsx(styles.list, hideNativeScrollbar)}
          role="list"
          onKeyDown={handleListKeyDown}
        >
          {headings.map((heading, index) => {
            const active = index === clampedActive;
            return (
              <div key={heading.id} role="listitem">
                <button
                  type="button"
                  data-toc-item=""
                  data-depth={heading.depth}
                  data-active={active ? "true" : undefined}
                  aria-current={active ? "location" : undefined}
                  className={styles.item}
                  onClick={(event) => handleItemClick(heading, index, event.detail === 0)}
                >
                  <span className={styles.itemLabel}>{heading.text}</span>
                </button>
              </div>
            );
          })}
        </div>
        <Scrollbar target={listRef} />
      </div>
    </>
  );

  if (isDocked) {
    return (
      <nav className={styles.pinned} aria-label={tx("Table of Contents")} data-markdown-toc="pinned">
        {panelBody}
      </nav>
    );
  }

  return (
    <div ref={hostRef} className={styles.railHost} data-markdown-toc="rail">
      <button
        ref={triggerRef}
        type="button"
        className={styles.railTrigger}
        data-dense={headings.length > DENSE_TICK_THRESHOLD ? "true" : undefined}
        aria-label={tx("Table of Contents")}
        aria-expanded={effectivePopoverOpen}
        aria-controls={effectivePopoverOpen ? listId : undefined}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        {headings.map((heading, index) => {
          const state = index === clampedActive ? "active" : index < clampedActive ? "passed" : "upcoming";
          return (
            <span
              key={heading.id}
              className={styles.tick}
              data-toc-tick=""
              data-depth={heading.depth}
              data-state={state}
              aria-hidden="true"
            />
          );
        })}
      </button>
      {effectivePopoverOpen && (
        <div className={styles.popoverWrap}>
          <nav
            className={styles.popover}
            aria-label={tx("Table of Contents")}
            data-markdown-toc-popover=""
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
          >
            {panelBody}
          </nav>
        </div>
      )}
    </div>
  );
}
