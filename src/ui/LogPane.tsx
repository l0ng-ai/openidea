import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { useTx } from "@/platform/i18n";
import { hasPrimaryModifier } from "@/platform/keymap";
import { useWorkflowSettings, type LogLevelColorsValid } from "@/platform/workflowSettings";
import { AnsiStream, spanStyle, stripAnsi, type Span } from "./ansi";
import { IconButton } from "./Button";
import { SearchField } from "./Input";
import { createLogMatcher, type LogMatch } from "./logSearch";
import { logLineColor } from "./logColors";
import { Toggle } from "./Checkbox";
import { PopupDocument } from "./popupDocument";
import { copySelectionOnKeyDown } from "./selectableText";
import { useConsoleSelection } from "./useConsoleSelection";
import { useConsoleVirtualizer } from "./useConsoleVirtualizer";
import styles from "./LogPane.module.css";

export interface LogLine {
  stderr: boolean;
  text: string;
}

export interface LogToggle {
  id: string;
  label: string;
}

export interface LogPaneProps {
  /**
   * Starts the source and returns its stop function; called again whenever the toggles or `sourceKey` change.
   * A program's source reports its exit code with `onExit`.
   */
  start(
    onLine: (l: LogLine) => void,
    onError: (message: string) => void,
    on: ReadonlySet<string>,
    onExit: (code: number | null) => void,
  ): () => void;
  sourceKey: string;
  toggles?: LogToggle[];
  /** Extra toolbar buttons placed before Clear. */
  actions?: ReactNode;
  /** "Waiting for output…" rather than "No output" while empty. */
  live: boolean;
  ariaLabel: string;
  /** Offer Find in Log (Ctrl/Cmd+F, toolbar button) with highlights and match navigation. */
  searchable?: boolean;
}

/** A line as shown: its ANSI-coloured spans and the plain text (level detection, copy). */
interface ShownLine {
  seq: number;
  stderr: boolean;
  text: string;
  spans: Span[];
}

const MAX_LINES = 5000;
/** A row's height before it is measured: one code line (`--lh-code`). */
const ROW_HEIGHT = 22;

/** One log line, memoised: a flush only renders the lines it added. */
const LogLineRow = memo(function LogLineRow({
  line,
  levelColors,
  matches,
  currentStart,
}: {
  line: ShownLine;
  levelColors: LogLevelColorsValid;
  matches?: readonly LogMatch[];
  currentStart?: number | null;
}) {
  return (
    <div
      className={clsx(line.stderr && styles.stderr)}
      style={{ color: logLineColor(line.text, line.stderr ? "stderr" : "stdout", levelColors) }}
    >
      {line.spans.length
        ? matches?.length
          ? highlightedSpans(line.spans, matches, currentStart ?? null)
          : line.spans.map((span, i) => (
              <span
                // oxlint-disable-next-line react/no-array-index-key -- ANSI spans repeat; position in an immutable line is stable
                key={i}
                style={spanStyle(span)}
              >
                {span.text}
              </span>
            ))
        : " "}
    </div>
  );
});

/** Splits a line's ANSI spans at search matches; the current match gets `data-current`. */
function highlightedSpans(spans: Span[], matches: readonly LogMatch[], currentStart: number | null) {
  const nodes: ReactNode[] = [];
  let matchIndex = 0;
  let offset = 0;
  let key = 0;
  for (const span of spans) {
    const spanStart = offset;
    const spanEnd = offset + span.text.length;
    offset = spanEnd;
    let pos = spanStart;
    while (pos < spanEnd) {
      while (matchIndex < matches.length && matches[matchIndex]!.end <= pos) matchIndex++;
      const current = matches[matchIndex];
      const match = current && current.start <= pos ? current : undefined;
      let end = spanEnd;
      if (match) end = Math.min(spanEnd, match.end);
      else if (current) end = Math.min(spanEnd, current.start);
      if (end <= pos) end = pos + 1;
      const text = span.text.slice(pos - spanStart, end - spanStart);
      const style = spanStyle(span);
      if (match) {
        nodes.push(
          <mark
            key={key++}
            className={clsx(styles.findMatch, match.start === currentStart && styles.findMatchCurrent)}
            data-current={match.start === currentStart || undefined}
            // The match's own colours: an ANSI colour can be unreadable on its background.
            style={{ ...style, color: undefined, background: undefined }}
          >
            {text}
          </mark>,
        );
      } else {
        nodes.push(
          <span key={key++} style={style}>
            {text}
          </span>,
        );
      }
      pos = end;
    }
  }
  return nodes;
}

interface LogSearchState {
  open: boolean;
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
  /** The match last gone to, by its line's `seq`: the buffer drops old lines, which moves indexes. */
  current: { seq: number; start: number } | null;
}

const CLOSED_SEARCH: LogSearchState = {
  open: false,
  query: "",
  caseSensitive: false,
  wholeWord: false,
  regexp: false,
  current: null,
};

/** A followed log (container, program output) in ANSI and log level colours, with toggles, Soft-wrap, Scroll to End and Clear. */
export function LogPane({ sourceKey, ...props }: LogPaneProps) {
  const [on, setOn] = useState<ReadonlySet<string>>(() => new Set());
  const [wrap, setWrap] = useState(true);
  // Kept here so a restart (Timestamps toggle) or Clear keeps the find query and options.
  const [search, setSearch] = useState<LogSearchState>(CLOSED_SEARCH);
  const onKey = [...on].sort().join("\0");
  // A new source (and buffer) per option set.
  return (
    <LogStream
      key={`${sourceKey}\0${onKey}`}
      {...props}
      on={on}
      setOn={setOn}
      wrap={wrap}
      setWrap={setWrap}
      search={search}
      setSearch={setSearch}
    />
  );
}

function LogStream(
  props: Omit<LogPaneProps, "sourceKey"> & {
    on: ReadonlySet<string>;
    setOn: (on: ReadonlySet<string>) => void;
    wrap: boolean;
    setWrap: (wrap: boolean) => void;
    search: LogSearchState;
    setSearch: (update: (state: LogSearchState) => LogSearchState) => void;
  },
) {
  const tx = useTx();
  const { toggles = [], live, ariaLabel, on, setOn, wrap, setWrap, searchable, search, setSearch } = props;
  // As in the Run console: a line whose log level is recognised takes that level's colour.
  const levelColors = useWorkflowSettings((s) => s.console.logColors);
  const [lines, setLines] = useState<ShownLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [exit, setExit] = useState<number | null | undefined>(undefined);
  const scroller = useRef<HTMLDivElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  /** Holds the mounted rows: Select All and Copy cover the whole buffer from it. */
  const inner = useRef<HTMLDivElement>(null);
  // A detached tool window moves the mounted pane into its own document, which has its own selection.
  const ownerDoc = useContext(PopupDocument) ?? document;
  // Scroll to End: follows new output; scrolling up turns it off, back to the end turns it on.
  const [follow, setFollow] = useState(true);
  const source = useRef({ start: props.start, on });

  useEffect(() => {
    let buffer: ShownLine[] = [];
    // One parser per stream: a colour set on one line carries to the next of the same stream.
    const ansi = [new AnsiStream(), new AnsiStream()];
    let frame = 0;
    let seq = 0;
    // Output that arrives after the stop (a source that already ran) is dropped.
    let stopped = false;
    const flush = () => {
      frame = 0;
      const add = buffer;
      buffer = [];
      setLines((prev) => {
        const next = prev.concat(add);
        return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
      });
    };
    const stop = source.current.start(
      (line) => {
        if (stopped) return;
        const spans = ansi[line.stderr ? 1 : 0]!.parse(line.text);
        buffer.push({ seq: seq++, stderr: line.stderr, text: stripAnsi(line.text), spans });
        frame ||= requestAnimationFrame(flush);
      },
      (message) => !stopped && setError(message),
      source.current.on,
      (code) => {
        if (stopped) return;
        flush();
        setExit(code);
      },
    );
    return () => {
      stopped = true;
      cancelAnimationFrame(frame);
      stop();
    };
  }, []);

  const { rangeExtractor, selecting } = useConsoleSelection(scroller, () => setFollow(false));
  const virtualizer = useConsoleVirtualizer({
    following: () => follow,
    rangeExtractor,
    count: lines.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    // Rows are identified by their line, not by position: the buffer drops old lines.
    getItemKey: (i) => lines[i]?.seq ?? i,
  });

  const { query, caseSensitive, wholeWord, regexp } = search;
  const matcher = useMemo(
    () => createLogMatcher({ query, caseSensitive, wholeWord, regexp }),
    [query, caseSensitive, wholeWord, regexp],
  );
  const scan = useMemo(() => {
    const byLine = new Map<number, LogMatch[]>();
    const flat: Array<LogMatch & { line: number; seq: number }> = [];
    if (search.open) {
      for (let i = 0; i < lines.length; i++) {
        const matches = matcher.matches(lines[i]!.text);
        if (!matches.length) continue;
        byLine.set(i, matches);
        for (const match of matches) flat.push({ line: i, seq: lines[i]!.seq, ...match });
      }
    }
    return { byLine, flat };
  }, [lines, matcher, search.open]);
  const total = scan.flat.length;
  const at = search.current;
  // The match gone to, or the next one once its line has left the buffer; the first in a new log.
  const current = total
    ? Math.max(
        0,
        at ? scan.flat.findIndex((hit) => hit.seq > at.seq || (hit.seq === at.seq && hit.start >= at.start)) : 0,
      )
    : -1;
  const currentHit = current >= 0 ? scan.flat[current] : undefined;
  const invalid = search.query !== "" && matcher.invalid;
  const none = !!search.query && !invalid && total === 0;
  const counter = invalid
    ? tx("Bad regex")
    : !search.query
      ? ""
      : total === 0
        ? tx("0 results")
        : `${current + 1}/${total}`;
  const updateSearch = (patch: Partial<LogSearchState>, resetCurrent = false) =>
    setSearch((state) => ({ ...state, ...patch, ...(resetCurrent ? { current: null } : {}) }));
  const closeSearch = () => {
    updateSearch({ open: false });
    scroller.current?.focus();
  };
  const step = (delta: number) => {
    if (!total) return;
    setFollow(false);
    const { seq, start } = scan.flat[(current + delta + total) % total]!;
    updateSearch({ current: { seq, start } });
  };
  useEffect(() => {
    if (searchable && search.open) searchField.current?.focus();
  }, [searchable, search.open]);
  // Jump to the current match; only its position changing (query, options, navigation) scrolls.
  useEffect(() => {
    if (!searchable || !search.open || !currentHit) return;
    setFollow(false);
    virtualizer.scrollToIndex(currentHit.line, { align: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scroll only when the hit changes, not on every new log line
  }, [searchable, search.open, currentHit?.seq, currentHit?.start]);
  // Wrapping changes every row's height: measure them again.
  useLayoutEffect(() => {
    virtualizer.measure();
  }, [wrap, virtualizer]);

  // Follow the tail: pin the last row, then the end, once the rows below are measured.
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !follow) return;
    if (lines.length) virtualizer.scrollToIndex(lines.length - 1, { align: "end" });
    el.scrollTop = el.scrollHeight;
  }, [lines, follow, totalSize, virtualizer]);

  const toggle = (id: string, checked: boolean) => {
    const next = new Set(on);
    if (checked) next.add(id);
    else next.delete(id);
    setOn(next);
  };

  // Rows are virtualized, so "everything" is a selection of the rows container, not of the mounted rows.
  const selectAll = () => {
    const el = inner.current;
    if (el) el.ownerDocument.getSelection()?.selectAllChildren(el);
  };
  const allSelected = () => {
    const el = inner.current;
    const sel = el?.ownerDocument.getSelection();
    return (
      !!el &&
      !!sel &&
      !sel.isCollapsed &&
      sel.anchorNode === el &&
      sel.focusNode === el &&
      sel.anchorOffset === 0 &&
      sel.focusOffset === el.childNodes.length
    );
  };
  const allText = () => lines.map((l) => l.text).join("\n");
  // macOS routes Cmd+A through the native Edit menu (no keydown reaches the webview); Select All
  // asks the body with `selectstart` first, so with the log focused, select the log instead.
  useEffect(() => {
    const onSelectStart = (e: Event) => {
      const el = scroller.current;
      if (e.target !== ownerDoc.body || !el || !el.contains(ownerDoc.activeElement)) return;
      e.preventDefault();
      const rows = inner.current;
      if (rows) ownerDoc.getSelection()?.selectAllChildren(rows);
    };
    ownerDoc.addEventListener("selectstart", onSelectStart, true);
    return () => ownerDoc.removeEventListener("selectstart", onSelectStart, true);
  }, [ownerDoc]);

  return (
    <div
      className={styles.pane}
      onKeyDownCapture={(e) => {
        if (!searchable || !hasPrimaryModifier(e) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "f") return;
        e.preventDefault();
        if (search.open) searchField.current?.select();
        else updateSearch({ open: true });
      }}
    >
      <div className={styles.toolbar}>
        {toggles.map((t) => (
          <Toggle key={t.id} checked={on.has(t.id)} onChange={(checked) => toggle(t.id, checked)} label={t.label} />
        ))}
        <Toggle checked={wrap} onChange={setWrap} label={tx("Soft-wrap")} />
        <span className={styles.flex} />
        {props.actions}
        {searchable && (
          <IconButton
            icon="search"
            size="small"
            title="Find in Log"
            pressed={search.open}
            onClick={() => updateSearch({ open: !search.open })}
          />
        )}
        <IconButton
          icon="scroll-to-end"
          size="small"
          title="Scroll to End"
          pressed={follow}
          onClick={() => setFollow((v) => !v)}
        />
        <IconButton icon="trash" size="small" title="Clear" onClick={() => setLines([])} />
      </div>
      {searchable && search.open && (
        <div className={styles.findBar} role="search" aria-label={tx("Find in Log")}>
          <div className={styles.findField}>
            <SearchField
              ref={searchField}
              value={search.query}
              onChange={(value) => updateSearch({ query: value }, true)}
              placeholder="Find"
              aria-label="Find"
              invalid={invalid}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  closeSearch();
                } else if (e.key === "Enter" || e.key === "F3") {
                  e.preventDefault();
                  step(e.shiftKey ? -1 : 1);
                }
              }}
              toggles={[
                {
                  id: "case",
                  icon: "case",
                  title: "Match Case",
                  pressed: search.caseSensitive,
                  onToggle: (pressed) => updateSearch({ caseSensitive: pressed }, true),
                },
                {
                  id: "word",
                  icon: "word",
                  title: "Words",
                  pressed: search.wholeWord,
                  onToggle: (pressed) => updateSearch({ wholeWord: pressed }, true),
                },
                {
                  id: "regex",
                  icon: "regex",
                  title: "Regex",
                  pressed: search.regexp,
                  onToggle: (pressed) => updateSearch({ regexp: pressed }, true),
                },
              ]}
            />
          </div>
          <span className={clsx(styles.findCount, (invalid || none) && styles.findCountNone)} aria-live="polite">
            {counter}
          </span>
          <IconButton
            icon="arrow-up"
            title="Previous Occurrence"
            size="small"
            disabled={!total}
            onClick={() => step(-1)}
          />
          <IconButton
            icon="arrow-down"
            title="Next Occurrence"
            size="small"
            disabled={!total}
            onClick={() => step(1)}
          />
          <IconButton icon="close" title="Close" size="small" onClick={closeSearch} />
        </div>
      )}
      <div
        ref={scroller}
        className={clsx(styles.log, wrap && styles.wrap)}
        tabIndex={0}
        role="log"
        onKeyDown={(e) => {
          if (hasPrimaryModifier(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
            e.preventDefault();
            selectAll();
            return;
          }
          copySelectionOnKeyDown(e, (selection) => (allSelected() ? allText() : selection.toString()));
        }}
        onCopy={(e) => {
          // Native copy (Edit menu, macOS) would take only the mounted rows.
          if (!allSelected()) return;
          e.preventDefault();
          e.clipboardData.setData("text/plain", allText());
        }}
        aria-label={ariaLabel}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (!selecting) setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24);
        }}
      >
        <div ref={inner} className={styles.rows} style={{ height: totalSize }}>
          {virtualizer.getVirtualItems().map((item) => {
            const line = lines[item.index];
            if (!line) return null;
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                className={styles.row}
                style={{ top: item.start }}
              >
                <LogLineRow
                  line={line}
                  levelColors={levelColors}
                  matches={scan.byLine.get(item.index)}
                  currentStart={currentHit?.line === item.index ? currentHit.start : null}
                />
              </div>
            );
          })}
        </div>
        {error && <div className={styles.stderr}>{error}</div>}
        {exit !== undefined && (
          <div className={styles.dim}>
            {exit === null ? "Process finished" : `Process finished with exit code ${exit}`}
          </div>
        )}
        {!lines.length && !error && exit === undefined && (
          <div className={styles.dim}>{tx(live ? "Waiting for output…" : "No output")}</div>
        )}
      </div>
    </div>
  );
}
