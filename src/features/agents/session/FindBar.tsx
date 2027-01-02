import type { AgentSearchHit } from "@/bindings";
import { usePaneHighlights } from "@/ui/paneHighlights";
import { usePaneShown } from "@/workbench/contributions";
import { useTx } from "@/platform/i18n";
import { HighlightedText, Icon, IconButton, SearchField, Spinner, T } from "@/ui";
import clsx from "clsx";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import styles from "../Session.module.css";
import { findRangeFilter, findRanges } from "../conversation";
import { highlightRangesToIndices, hitKindLabel, isSearchQueryActive, useTaskSearch } from "../historySearch";

/** Between a key and the search, and between two searches while the agent writes. */
const TYPING_DELAY_MS = 120;
const STREAM_INTERVAL_MS = 500;

/** Scrolls `range` into view in `stream`, opening the collapsed tool output or thought holding it. */
function revealRange(range: Range, stream: HTMLElement) {
  for (let el = range.startContainer.parentElement; el && el !== stream; el = el.parentElement) {
    if (el instanceof HTMLDetailsElement) el.open = true;
  }
  const r = range.getBoundingClientRect();
  const box = stream.getBoundingClientRect();
  if (r.top < box.top + 24 || r.bottom > box.bottom - 24) {
    stream.scrollTop += r.top - box.top - box.height / 3;
  }
}

/** Find in Conversation: every match highlighted, Enter / ⇧Enter step through them, plus FTS5 ranked hits. */
export function FindBar({
  streamRef,
  focus,
  initialQuery = "",
  taskId,
  subagentTitles,
  onJumpHit,
  onClose,
}: {
  streamRef: RefObject<HTMLDivElement | null>;
  focus: number;
  initialQuery?: string;
  taskId?: string;
  subagentTitles?: ReadonlyMap<string, string>;
  onJumpHit?: (hit: AgentSearchHit, query: string) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const visible = usePaneShown();
  const setPaneHighlights = usePaneHighlights();
  const wrapRef = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const [query, setQuery] = useState(initialQuery);
  const [userEdited, setUserEdited] = useState(false);
  const [ranges, setRanges] = useState<Range[]>([]);
  const [exactSettledQuery, setExactSettledQuery] = useState("");
  const [current, setCurrent] = useState(0);
  const [manualPanel, setManualPanel] = useState<{ query: string; open: boolean } | null>(null);
  const [selectedHit, setSelectedHit] = useState(0);
  /** Runs the search that is still waiting. */
  const searchNow = useRef<(() => Range[]) | null>(null);

  const trimmed = query.trim();
  const ftsEnabled = visible && Boolean(taskId && onJumpHit);
  const fts = useTaskSearch(taskId, query, ftsEnabled);
  const ftsCurrent = fts.settledQuery === trimmed;
  const ftsHits = ftsCurrent ? fts.hits : [];
  const ftsMatchCount = ftsCurrent ? fts.matchCount : 0;
  const ftsIndexing = fts.indexing;
  const hasRankedHits = ftsHits.length > 0;
  const exactReady = exactSettledQuery === trimmed;
  const exactMissWithRanked = exactReady && ranges.length === 0 && hasRankedHits;
  const autoOpen = userEdited && exactMissWithRanked;
  const wantPanelOpen = manualPanel?.query === trimmed ? manualPanel.open : autoOpen;
  const panelOpen = wantPanelOpen && (hasRankedHits || ftsIndexing);
  const showRankedButton = ftsEnabled && isSearchQueryActive(trimmed) && (ftsMatchCount > 0 || ftsIndexing);
  const activeHitIndex = ftsHits.length ? Math.min(selectedHit, ftsHits.length - 1) : -1;

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focus]);

  // Matches follow the conversation as it streams in (and as code gets highlighted).
  useEffect(() => {
    const stream = streamRef.current;
    if (!stream || !visible || !trimmed) {
      setRanges([]);
      setExactSettledQuery("");
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const search = () => {
      clearTimeout(timer);
      timer = undefined;
      searchNow.current = null;
      const found = findRanges(stream, trimmed);
      setRanges(found);
      setExactSettledQuery(trimmed);
      return found;
    };
    const searchIn = (ms: number) => {
      timer ??= setTimeout(search, ms);
      searchNow.current = search;
    };
    searchIn(TYPING_DELAY_MS);
    const observer = new MutationObserver(() => searchIn(STREAM_INTERVAL_MS));
    observer.observe(stream, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    return () => {
      clearTimeout(timer);
      searchNow.current = null;
      observer.disconnect();
    };
  }, [trimmed, streamRef, visible]);

  const index = ranges.length ? Math.min(current, ranges.length - 1) : -1;
  // Expanding or collapsing a tool output shows or hides its matches.
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const stream = streamRef.current;
    if (!stream || !visible) return;
    const toggled = () => setShown((n) => n + 1);
    stream.addEventListener("toggle", toggled, true);
    return () => stream.removeEventListener("toggle", toggled, true);
  }, [streamRef, visible]);
  useEffect(() => {
    const stream = streamRef.current;
    if (!stream || !visible) return;
    // Only rendered selectable matches outside closed <details>: WebKit paints unrendered
    // or user-select:none ranges in CSS.highlights over the next selectable row instead.
    const shownRange = findRangeFilter(stream);
    const current = index >= 0 ? ranges[index]! : null;
    setPaneHighlights("agent-find", stream, ranges.filter(shownRange));
    setPaneHighlights("agent-find-current", stream, current && shownRange(current) ? [current] : []);
  }, [ranges, index, shown, streamRef, visible, setPaneHighlights]);

  // Dismiss the ranked popover when clicking outside the find bar.
  useEffect(() => {
    if (!panelOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setManualPanel({ query: trimmed, open: false });
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [panelOpen, trimmed]);

  useEffect(() => {
    if (!panelOpen || activeHitIndex < 0) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-hit-index="${activeHitIndex}"]`);
    if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
  }, [panelOpen, activeHitIndex]);

  const step = (dir: 1 | -1) => {
    const stream = streamRef.current;
    // Enter right after a key steps through the matches of what is typed now.
    const found = searchNow.current?.() ?? ranges;
    if (!found.length || !stream) return;
    const next = (Math.min(current, found.length - 1) + dir + found.length) % found.length;
    setCurrent(next);
    revealRange(found[next]!, stream);
  };
  const jumpToHit = (hit: AgentSearchHit) => {
    setManualPanel({ query: trimmed, open: false });
    onJumpHit?.(hit, trimmed);
  };
  const close = () => {
    onClose();
    streamRef.current?.focus();
  };

  const count = ftsMatchCount;
  const shownHits = ftsHits.length;
  const rankedSummary =
    count > shownHits
      ? tx`Showing ${shownHits} of ${count} matching messages`
      : count === 1
        ? tx("1 matching message")
        : tx`${count} matching messages`;

  return (
    <div ref={wrapRef} className={styles.findBarWrap}>
      <div className={styles.findBar} role="search">
        <SearchField
          ref={input}
          value={query}
          onChange={(v) => {
            setQuery(v);
            setUserEdited(true);
            setCurrent(0);
            setSelectedHit(0);
          }}
          aria-label={tx("Find in Conversation")}
          placeholder={tx("Find in conversation")}
          className={styles.findField}
          trailing={
            trimmed ? (
              <span className={styles.findCount}>
                {ranges.length ? `${index + 1}/${ranges.length}` : hasRankedHits ? tx("0 on screen") : tx("0 results")}
              </span>
            ) : null
          }
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && hasRankedHits) {
              e.preventDefault();
              if (!panelOpen) {
                setManualPanel({ query: trimmed, open: true });
                setSelectedHit(0);
              } else {
                setSelectedHit((n) => (n + 1) % ftsHits.length);
              }
            } else if (e.key === "ArrowUp" && panelOpen && hasRankedHits) {
              e.preventDefault();
              setSelectedHit((n) => (n - 1 + ftsHits.length) % ftsHits.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (panelOpen && activeHitIndex >= 0) {
                jumpToHit(ftsHits[activeHitIndex]!);
              } else {
                step(e.shiftKey ? -1 : 1);
              }
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (panelOpen) setManualPanel({ query: trimmed, open: false });
              else close();
            }
          }}
        />
        {showRankedButton && (
          <button
            type="button"
            className={clsx(styles.findRankedToggle, panelOpen && styles.findRankedToggleActive)}
            aria-label={tx("Matching messages in this session and subagents")}
            title={tx("Matching messages in this session and subagents")}
            aria-expanded={panelOpen}
            aria-controls={panelId}
            data-testid="find-ranked-toggle"
            onClick={() => {
              setManualPanel({ query: trimmed, open: !panelOpen });
              setSelectedHit(0);
              input.current?.focus();
            }}
          >
            <Icon name="list" size={13} />
            {ftsIndexing && ftsMatchCount === 0 ? <Spinner size={11} /> : <span>{ftsMatchCount}</span>}
          </button>
        )}
        <IconButton
          icon="arrow-up"
          title={tx("Previous Occurrence")}
          size="small"
          disabled={!ranges.length}
          onClick={() => step(-1)}
        />
        <IconButton
          icon="arrow-down"
          title={tx("Next Occurrence")}
          size="small"
          disabled={!ranges.length}
          onClick={() => step(1)}
        />
        <IconButton icon="close" title={tx("Close")} size="small" onClick={close} />
      </div>

      {panelOpen && (
        <div id={panelId} className={styles.findRankedPanel} data-testid="find-ranked-panel">
          <div className={styles.findRankedHeader}>
            <span className={styles.findRankedTitle}>
              {exactMissWithRanked ? (
                <>
                  <span>{tx("No exact matches on screen")}</span>
                  <span aria-hidden="true">·</span>
                  <strong>{rankedSummary}</strong>
                </>
              ) : (
                <>
                  <strong>{rankedSummary}</strong>
                  <span aria-hidden="true">·</span>
                  <span>{tx("This session & subagents")}</span>
                </>
              )}
            </span>
            {ftsIndexing ? (
              <span className={styles.findRankedIndexing}>
                <Spinner size={11} />
                <T>Indexing…</T>
              </span>
            ) : (
              <span className={styles.findRankedScope}>{tx("Best match")}</span>
            )}
          </div>
          {ftsHits.length > 0 && (
            <div ref={listRef} className={styles.findRankedList} role="listbox" aria-label={tx("Matching messages")}>
              {ftsHits.map((hit, hitIndex) => {
                const selected = hitIndex === activeHitIndex;
                const kindText = tx(hitKindLabel(hit.kind));
                const subTitle = hit.subagentId ? (subagentTitles?.get(hit.subagentId) ?? tx("Subagent")) : null;
                return (
                  <button
                    key={`${hit.subagentId ?? ""}:${hit.entryIndex}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={selected}
                    data-hit-index={hitIndex}
                    data-subagent-hit={hit.subagentId ?? ""}
                    className={clsx(styles.findRankedRow, selected && styles.findRankedRowSelected)}
                    title={subTitle ? `${kindText} · ${subTitle}: ${hit.snippet}` : `${kindText}: ${hit.snippet}`}
                    onMouseEnter={() => setSelectedHit(hitIndex)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => jumpToHit(hit)}
                  >
                    <span className={styles.findHitKind}>{kindText}</span>
                    {subTitle && (
                      <span className={styles.findHitSubagent}>
                        <Icon name="toolwindow-hierarchy" size={12} />
                        <span className={styles.findHitSubagentName}>{subTitle}</span>
                      </span>
                    )}
                    <span className={styles.findHitSnippet}>
                      <HighlightedText text={hit.snippet} indices={highlightRangesToIndices(hit.highlights)} />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
