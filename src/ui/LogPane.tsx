import { memo, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { useTx } from "@/platform/i18n";
import { hasPrimaryModifier } from "@/platform/keymap";
import { useWorkflowSettings, type LogLevelColorsValid } from "@/platform/workflowSettings";
import { AnsiStream, spanStyle, stripAnsi, type Span } from "./ansi";
import { IconButton } from "./Button";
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
}: {
  line: ShownLine;
  levelColors: LogLevelColorsValid;
}) {
  return (
    <div
      className={clsx(line.stderr && styles.stderr)}
      style={{ color: logLineColor(line.text, line.stderr ? "stderr" : "stdout", levelColors) }}
    >
      {line.spans.length
        ? line.spans.map((span, i) => (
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

/** A followed log (container, program output) in ANSI and log level colours, with toggles, Soft-wrap, Scroll to End and Clear. */
export function LogPane({ sourceKey, ...props }: LogPaneProps) {
  const [on, setOn] = useState<ReadonlySet<string>>(() => new Set());
  const [wrap, setWrap] = useState(true);
  const onKey = [...on].sort().join("\0");
  // A new source (and buffer) per option set.
  return <LogStream key={`${sourceKey}\0${onKey}`} {...props} on={on} setOn={setOn} wrap={wrap} setWrap={setWrap} />;
}

function LogStream(
  props: Omit<LogPaneProps, "sourceKey"> & {
    on: ReadonlySet<string>;
    setOn: (on: ReadonlySet<string>) => void;
    wrap: boolean;
    setWrap: (wrap: boolean) => void;
  },
) {
  const tx = useTx();
  const { toggles = [], live, ariaLabel, on, setOn, wrap, setWrap } = props;
  // As in the Run console: a line whose log level is recognised takes that level's colour.
  const levelColors = useWorkflowSettings((s) => s.console.logColors);
  const [lines, setLines] = useState<ShownLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [exit, setExit] = useState<number | null | undefined>(undefined);
  const scroller = useRef<HTMLDivElement>(null);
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
    <div className={styles.pane}>
      <div className={styles.toolbar}>
        {toggles.map((t) => (
          <Toggle key={t.id} checked={on.has(t.id)} onChange={(checked) => toggle(t.id, checked)} label={t.label} />
        ))}
        <Toggle checked={wrap} onChange={setWrap} label="Soft-wrap" />
        <span className={styles.flex} />
        {props.actions}
        <IconButton
          icon="scroll-to-end"
          size="small"
          title="Scroll to End"
          pressed={follow}
          onClick={() => setFollow((v) => !v)}
        />
        <IconButton icon="trash" size="small" title="Clear" onClick={() => setLines([])} />
      </div>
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
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <LogLineRow line={line} levelColors={levelColors} />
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
