/**
 * Read-only source view around a line, with line numbers and highlighted
 * ranges: the preview pane beside result trees (TODO, Problems, Inspection
 * Results…). The caller supplies the text loader (open buffer or disk).
 *
 * With `colorize` (the editor's whole-file highlighter), lines are syntax-coloured
 * from one parse of the file, so a line inside a block comment or multi-line
 * string is coloured as such, like the result lines of Find in Files / Show
 * Usages. Files beyond `MAX_PARSE` stay plain rather than colouring the window
 * with the wrong block-comment context.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import clsx from "clsx";
import { T } from "./T";
import { tokenSpans, type SourceToken } from "./tokenSpans";
import styles from "./SourcePreview.module.css";
import { useSelectionBoundary } from "./useSelectionBoundary";
import { tx } from "@/platform/i18n";

export interface SourceHighlight {
  line: number;
  /** UTF-16 column ranges in the line. */
  ranges: ReadonlyArray<readonly [number, number]>;
}

const EMPTY_HIGHLIGHTS: readonly SourceHighlight[] = [];

/** Lines rendered on each side of the current one. */
const WINDOW = 300;

/** Files larger than this aren't parsed for colouring (same cap as `lineTokens`). */
const MAX_PARSE = 500_000;

/** Whole-file highlighter over the parsed text, or null when it stays plain. */
type Highlighter = ((from: number, to: number) => SourceToken[]) | null;

/** Parses `text` (the file at `path`) for syntax colours; null leaves it plain. */
export type SourceColorizer = (text: string, path: string) => Promise<Highlighter>;

export interface SourcePreviewProps {
  path: string | null;
  /** 0-based line to centre and mark as current. */
  line: number;
  highlights?: readonly SourceHighlight[];
  /** Stable (module-level) loader; a new function reloads. */
  load: (path: string) => Promise<string>;
  /** Bump to reload the same path. */
  version?: number;
  /** Stable (module-level) syntax colouring; without it lines stay plain. */
  colorize?: SourceColorizer;
  /** Fit the gutter to the line numbers and keep the selected line visible when the pane resizes. */
  editorLayout?: boolean;
  /** Columns a tab spans: the file's tab size in its editor. */
  tabSize?: number;
  className?: string;
}

export function SourcePreview({
  path,
  line,
  highlights = EMPTY_HIGHLIGHTS,
  load,
  version = 0,
  colorize,
  editorLayout,
  tabSize,
  className,
}: SourcePreviewProps) {
  const [text, setText] = useState<{ path: string; lines: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [highlighter, setHighlighter] = useState<{ path: string; fn: Highlighter } | null>(null);
  const current = text && text.path === path ? text : null;

  useEffect(() => {
    if (!path) return;
    let alive = true;
    // Debounced so arrowing through results doesn't load every file.
    const t = setTimeout(() => {
      load(path).then(
        (content) => {
          if (!alive) return;
          setText({ path, lines: content.split(/\r\n|\r|\n/) });
          setError(null);
        },
        (e) => alive && setError(String((e as Error)?.message ?? e)),
      );
    }, 80);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [path, version, load]);

  // One whole-file parse per loaded text: `current` changes identity only when
  // another text loads, not when the centred line moves. Grammar loading is
  // async, so the pane renders plain first and recolours when the parse lands;
  // `alive` drops late results after a fast switch to another file.
  useEffect(() => {
    if (!current) return;
    let alive = true;
    const { path } = current;
    const full = current.lines.join("\n");
    const build = !colorize || full.length > MAX_PARSE ? Promise.resolve(null) : colorize(full, path);
    void build.then((fn) => {
      if (alive) setHighlighter({ path, fn });
    });
    return () => {
      alive = false;
    };
  }, [current, colorize]);

  // Offsets of every line in the newline-normalised text, so whole-file token
  // ranges can be sliced per rendered line.
  const offsets = useMemo(() => {
    if (!current) return null;
    const o = new Array<number>(current.lines.length);
    let at = 0;
    for (let i = 0; i < current.lines.length; i++) {
      o[i] = at;
      at += current.lines[i]!.length + 1;
    }
    return o;
  }, [current]);

  // The window's whole-file token ranges, sliced per line into in-line offsets.
  const tokensByLine = useMemo(() => {
    if (!current || !offsets) return null;
    const fn = highlighter?.path === current.path ? highlighter.fn : null;
    if (!fn) return null;
    const lines = current.lines;
    const start = Math.max(0, line - WINDOW);
    const end = Math.min(lines.length, line + WINDOW);
    const last = lines.length - 1;
    const map = new Map<number, SourceToken[]>();
    let li = start;
    const from = offsets[start]!;
    const to = end < offsets.length ? offsets[end]! : offsets[last]! + (lines[last]?.length ?? 0);
    for (const t of fn(from, to)) {
      // A token may span lines (a block comment); clip it into each covered line.
      while (li + 1 < end && offsets[li + 1]! <= t.from) li++;
      for (let n = li; n < end && offsets[n]! < t.to; n++) {
        const at = offsets[n]!;
        const s = Math.max(t.from, at) - at;
        const e = Math.min(t.to, at + (lines[n]?.length ?? 0)) - at;
        if (e > s) {
          const spans = map.get(n) ?? [];
          spans.push({ from: s, to: e, cls: t.cls });
          map.set(n, spans);
        }
      }
    }
    return map;
  }, [current, offsets, highlighter, line]);

  if (!path)
    return (
      <div className={clsx(styles.preview, styles.empty, className)}>
        <T>Select an item to preview</T>
      </div>
    );
  if (error && !current) return <div className={clsx(styles.preview, styles.empty, className)}>{error}</div>;
  if (!current) return <div className={clsx(styles.preview, className)} />;

  return (
    <PreviewBody
      path={path}
      line={line}
      lines={current.lines}
      tokensByLine={tokensByLine}
      highlights={highlights}
      editorLayout={editorLayout}
      tabSize={tabSize}
      className={className}
    />
  );
}

/**
 * The rendered lines. A separate component so the selection boundary mounts
 * with the scroll element: the pane's own `path` may go null → set, after
 * this component's effects already ran, and the ref would stay empty.
 */
function PreviewBody({
  path,
  line,
  lines,
  tokensByLine,
  highlights,
  editorLayout,
  tabSize,
  className,
}: {
  path: string;
  line: number;
  lines: string[];
  tokensByLine: Map<number, SourceToken[]> | null;
  highlights: readonly SourceHighlight[];
  editorLayout?: boolean;
  tabSize?: number;
  className?: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useSelectionBoundary(scrollRef);
  // Re-run on the loaded lines (not the parent's `current` object): the body
  // remounts per text, so recentring must fire when the new lines arrive.
  useLayoutEffect(() => {
    const box = scrollRef.current;
    const el = box?.querySelector<HTMLElement>(`[data-line="${line}"]`);
    if (!box || !el) return;
    const center = () => {
      box.scrollTop = el.offsetTop - box.clientHeight / 2 + el.offsetHeight / 2;
    };
    center();
    if (!editorLayout || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (el.offsetTop < box.scrollTop || el.offsetTop + el.offsetHeight > box.scrollTop + box.clientHeight) {
        center();
      }
    });
    observer.observe(box);
    observer.observe(el);
    return () => observer.disconnect();
  }, [editorLayout, line, path, lines]);

  const byLine = new Map<number, Array<readonly [number, number]>>();
  for (const h of highlights) {
    const ranges = byLine.get(h.line);
    if (ranges) ranges.push(...h.ranges);
    else byLine.set(h.line, [...h.ranges]);
  }
  const start = Math.max(0, line - WINDOW);
  const end = Math.min(lines.length, line + WINDOW);
  const rows: ReactNode[] = [];
  for (let n = start; n < end; n++) {
    const content = lines[n] ?? "";
    const ranges = byLine.get(n);
    const lineTokens = tokensByLine?.get(n);
    rows.push(
      <div key={n} data-line={n} className={clsx(styles.codeLine, n === line && styles.currentLine)}>
        <span className={styles.gutter}>{n + 1}</span>
        <span className={styles.code}>
          {ranges || lineTokens?.length ? highlight(content, ranges ?? [], lineTokens ?? null) : content || " "}
        </span>
      </div>,
    );
  }
  return (
    <div ref={scrollRef} className={clsx(styles.preview, className)} role="region" aria-label={tx("Preview")}>
      <pre
        className={styles.pre}
        style={
          {
            tabSize,
            ...(editorLayout && {
              "--source-preview-gutter-width": `calc(${String(lines.length).length}ch + var(--space-4))`,
            }),
          } as CSSProperties
        }
      >
        {rows}
      </pre>
    </div>
  );
}

/** `text` with `ranges` marked up; every segment coloured by the line's `tokens`. */
function highlight(
  text: string,
  ranges: ReadonlyArray<readonly [number, number]>,
  tokens: readonly SourceToken[] | null,
): ReactNode[] {
  const parts: ReactNode[] = [];
  let pos = 0;
  // Segments are asked for in order, so the tokens are walked once.
  let first = 0;
  const spans = (from: number, to: number, key: string) => {
    if (!tokens) return tokenSpans(text, from, to, null);
    while (first < tokens.length && tokens[first]!.to <= from) first++;
    let end = first;
    while (end < tokens.length && tokens[end]!.from < to) end++;
    return tokenSpans(text, from, to, tokens.slice(first, end), key);
  };
  [...ranges]
    .sort((a, b) => a[0] - b[0])
    .forEach(([from, e], i) => {
      const s = Math.max(from, pos);
      if (e <= s) return;
      if (s > pos) parts.push(...spans(pos, s, `g${i}:`));
      parts.push(
        <mark key={`${s}-${e}`} className={styles.match}>
          {spans(s, e, `m${i}:`)}
        </mark>,
      );
      pos = e;
    });
  if (pos < text.length) parts.push(...spans(pos, text.length, "t:"));
  return parts;
}
