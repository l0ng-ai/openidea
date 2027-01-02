import { usePaneHighlights } from "@/ui/paneHighlights";
import { usePaneShown } from "@/workbench/contributions";
import { useTx } from "@/platform/i18n";
import { IconButton, SearchField } from "@/ui";
import { useEffect, useRef, useState, type RefObject } from "react";
import styles from "../Session.module.css";
import { findRangeFilter, findRanges } from "../conversation";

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

/** Find in Conversation: every match highlighted, Enter / ⇧Enter step through them. */
export function FindBar({
  streamRef,
  focus,
  initialQuery = "",
  onClose,
}: {
  streamRef: RefObject<HTMLDivElement | null>;
  focus: number;
  initialQuery?: string;
  onClose: () => void;
}) {
  const tx = useTx();
  const visible = usePaneShown();
  const setPaneHighlights = usePaneHighlights();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(initialQuery);
  const [ranges, setRanges] = useState<Range[]>([]);
  const [current, setCurrent] = useState(0);
  /** Runs the search that is still waiting. */
  const searchNow = useRef<(() => Range[]) | null>(null);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focus]);

  // Matches follow the conversation as it streams in (and as code gets highlighted).
  useEffect(() => {
    const stream = streamRef.current;
    if (!stream || !visible || !query.trim()) {
      setRanges([]);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const search = () => {
      clearTimeout(timer);
      timer = undefined;
      searchNow.current = null;
      const found = findRanges(stream, query.trim());
      setRanges(found);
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
  }, [query, streamRef, visible]);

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

  const step = (dir: 1 | -1) => {
    const stream = streamRef.current;
    // Enter right after a key steps through the matches of what is typed now.
    const found = searchNow.current?.() ?? ranges;
    if (!found.length || !stream) return;
    const next = (Math.min(current, found.length - 1) + dir + found.length) % found.length;
    setCurrent(next);
    revealRange(found[next]!, stream);
  };
  const close = () => {
    onClose();
    streamRef.current?.focus();
  };

  return (
    <div className={styles.findBar} role="search">
      <SearchField
        ref={input}
        value={query}
        onChange={(v) => {
          setQuery(v);
          setCurrent(0);
        }}
        aria-label={tx("Find in Conversation")}
        placeholder={tx("Find in conversation")}
        className={styles.findField}
        trailing={
          query.trim() ? (
            <span className={styles.findCount}>
              {ranges.length ? `${index + 1}/${ranges.length}` : tx("0 results")}
            </span>
          ) : null
        }
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      />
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
  );
}
