import { readClipboardPlainText, writeClipboardText } from "@/platform/clipboard";
import { copySelectionOnKeyDown } from "@/ui/selectableText";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import clsx from "clsx";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { useConsoleFont } from "@/platform/consoleFont";
import { Icon, showContextMenu } from "@/ui";
import { spanStyle } from "@/ui/ansi";
import { segmentSpans } from "@/ui/spanSegments";
import { DOTNET_MESSAGE_INDENT, opensDotnetEntry } from "@/platform/logLevels";
import { detectLogLevel, logLineColor, type LogLevel } from "@/ui/logColors";
import {
  compileConsoleLinks,
  compileConsoleRules,
  matchConsoleLinks,
  matchConsoleRules,
  styleSpans,
  type ConsoleRuleMatch,
  type PluginConsoleLinkMatch,
} from "@/ui/consoleRules";
import { useClearableConsole } from "@/workbench/clearConsole";
import { notifications, useConsoleLinks, useConsoleRules, useOccurrenceNavigator } from "@/workbench/contributions";
import { CONSOLE_LEVELS, type ChunkKind, type ConsoleLine, type ConsoleModel, type TestDiff } from "./console";
import { applyOutputFilters, type OutputFilter } from "@/platform/outputFilters";
import { findConsoleJson, wholeLine } from "./consoleJson";
import { findOutputLinks, type FileTarget, type OutputLink } from "./links";
import { debugConsoleUrl, findByName, openTarget, openUrl } from "./navigate";
import { openTestDiff } from "./testConsole";
import { useLoggerLinks } from "./useLoggerLinks";
import { mergeSegmentLinks, type SegmentLink, type SegmentMark } from "./segments";
import styles from "./Run.module.css";
import { useConsoleSelection } from "@/ui/useConsoleSelection";
import { useConsoleVirtualizer } from "@/ui/useConsoleVirtualizer";
import { useConsoleCaret } from "./useConsoleCaret";
import { caretFromDom, rowElement, type CaretPosition, type CaretRows } from "@/ui/consoleCaret";
import { hostBinding, formatBinding, hasPrimaryModifier, registerKeyClaim, shortcutLabel } from "@/platform/keymap";
import { WidestColumns } from "@/platform/consoleColumns";
import { tx } from "@/platform/i18n";
import { isImeKey } from "@/platform/ime";
import { executeAction } from "@/platform/actions";
import { ConsoleFindBar } from "@/ui/ConsoleFindBar";
import { COMMAND_LINE_FOLD_LENGTH, commandLinePlaceholder } from "@/ui/commandLineFold";
import { AppendedFind, DEFAULT_FIND_OPTIONS, marksByRow, type FindOptions } from "@/ui/consoleFind";

/** A row cut at MAX_LINE_LENGTH: the next row continues its line. */
const cut = (line: ConsoleLine) => !!line.continues;

/** A line's filterable level: explicit (Unity Console) or recognised in its text. */
export function consoleLineLevel(line: ConsoleLine): LogLevel | null {
  if (line.level) return line.level;
  return line.kind === "system" ? null : detectLogLevel(line.text);
}

/** The level-dependent facts about a line, reused while the line's text, kind and level stay the same. */
interface FilterInfo {
  text: string;
  kind: ChunkKind;
  level: LogLevel | undefined;
  lineLevel: LogLevel | null;
  dotnet: boolean;
}

// Open lines mutate in place as output arrives. Reuse level detection across filtered passes.
const filterInfo = new WeakMap<ConsoleLine, FilterInfo>();
function filterInfoOf(line: ConsoleLine): FilterInfo {
  const cached = filterInfo.get(line);
  if (cached && cached.text === line.text && cached.kind === line.kind && cached.level === line.level) return cached;
  const info: FilterInfo = {
    text: line.text,
    kind: line.kind,
    level: line.level,
    lineLevel: consoleLineLevel(line),
    dotnet: line.kind !== "system" && opensDotnetEntry(line.text),
  };
  filterInfo.set(line, info);
  return info;
}

const MARK_COLOR = "var(--bg-search-match)";
const CURRENT_MARK_COLOR = "var(--bg-search-match-current)";
/** A wheel gesture's events arrive closer together than this; a pause starts a new one. */
const WHEEL_GESTURE_MS = 150;

const NO_FILTERS: readonly OutputFilter[] = [];

// Open lines mutate as output arrives. Reuse parsing across viewport scans and row renders.
const parsed = new WeakMap<
  ConsoleLine,
  { text: string; filters: readonly OutputFilter[]; links: OutputLink[]; frame?: FileTarget }
>();
function lineLinks(line: ConsoleLine, filters: readonly OutputFilter[]) {
  const cached = parsed.get(line);
  if (cached?.text === line.text && cached.filters === filters) return cached;
  const links = line.kind === "system" ? [] : applyOutputFilters(line.text, findOutputLinks(line.text), filters);
  const frame = links.find((l) => l.kind === "file" && l.target.resolve === "name" && l.target.className);
  const result = { text: line.text, filters, links, frame: frame?.kind === "file" ? frame.target : undefined };
  parsed.set(line, result);
  return result;
}

type RunLink = SegmentLink | { kind: "diff"; start: number; end: number; diff: TestDiff };

function openDiffOnEnter(e: KeyboardEvent, diff: TestDiff) {
  if (e.key !== "Enter") return;
  e.preventDefault();
  e.stopPropagation();
  openTestDiff(diff);
}

const Line = memo(
  function Line({
    line,
    marks,
    rules,
    pluginLinks,
    filters,
    library,
    cwd,
    module,
    container,
    currentLink,
  }: {
    line: ConsoleLine;
    marks?: readonly SegmentMark[];
    rules?: ConsoleRuleMatch;
    pluginLinks: readonly PluginConsoleLinkMatch[];
    filters: readonly OutputFilter[];
    library: boolean;
    text: string;
    length: number;
    cwd: string;
    /** The run's owning module, which picks between same-named files of a multi-module build. */
    module?: string | null;
    /** The Docker / Compose run target the run is in: its absolute paths are the container's. */
    container?: string | null;
    /** Start of the link Previous / Next Occurrence stepped to on this line. */
    currentLink?: number;
  }) {
    // Not memoised: the open (last) line mutates in place; `memo` below re-renders when the text or its length changes.
    const spans = rules ? styleSpans(line.spans, rules) : line.spans;
    const { links: outputLinks, frame } = lineLinks(line, filters);
    const { links: allLinks, hover } = useLoggerLinks(line.text, outputLinks, module);
    const links: readonly RunLink[] = line.diff
      ? [{ kind: "diff", start: 0, end: line.text.length, diff: line.diff }]
      : line.kind === "system"
        ? []
        : mergeSegmentLinks(allLinks, pluginLinks);
    const segments = segmentSpans(spans, links, marks);
    const activate = (e: MouseEvent, link: RunLink) => {
      e.preventDefault();
      if (e.currentTarget.ownerDocument.getSelection()?.toString()) return;
      if (link.kind === "diff") openTestDiff(link.diff);
      else if (link.kind === "plugin") {
        const text = line.text.slice(link.start, link.end);
        void executeAction(
          `plugin.${link.pluginId}.${link.command}`,
          JSON.stringify({ text, line: line.text, argument: link.argument ?? null }),
        );
      } else if (link.kind !== "url") void openTarget(link.target, cwd, true, module, container);
      else if (!debugConsoleUrl(e, link.url)) void openUrl(link.url, true);
    };
    // A blank line is an empty row: its height comes from CSS, never from a character in the text.
    if (segments.length === 0) return null;
    return (
      <>
        {segments.map((seg, i) => {
          const diff = seg.link?.kind === "diff" ? seg.link.diff : undefined;
          const base = seg.link?.kind === "plugin" && seg.link.style ? { ...seg.style, ...seg.link.style } : seg.style;
          // A match keeps the span's colours but takes the search background (as IDEA does).
          const style = seg.mark
            ? {
                ...spanStyle(base),
                backgroundColor: seg.current ? CURRENT_MARK_COLOR : MARK_COLOR,
                color: "var(--fg-search-match)",
              }
            : spanStyle(base);
          const marked = seg.mark ? { "data-find-match": "", "data-find-current": seg.current ? "" : undefined } : {};
          return seg.link ? (
            <a
              // oxlint-disable-next-line react/no-array-index-key -- segments repeat; position in an immutable line is stable
              key={i}
              href={seg.link.kind === "url" ? seg.link.url : undefined}
              title={seg.link.kind === "plugin" ? (seg.link.tooltip ?? undefined) : undefined}
              className={clsx(styles.link, seg.link.start === currentLink && styles.currentLink)}
              style={
                seg.link.kind === "file" && seg.link.target === frame && !seg.mark
                  ? {
                      ...style,
                      color: library ? "var(--fg-muted)" : "var(--link)",
                      textDecorationColor: "currentColor",
                    }
                  : style
              }
              onClick={(e) => activate(e, seg.link!)}
              role="link"
              tabIndex={diff && i === 0 ? 0 : -1}
              onKeyDown={diff && ((e) => openDiffOnEnter(e, diff))}
              {...hover}
              {...marked}
            >
              {seg.text}
            </a>
          ) : seg.mark ? (
            // oxlint-disable-next-line react/no-array-index-key -- segments repeat; position in an immutable line is stable
            <mark key={i} className={styles.match} style={style} {...hover} {...marked}>
              {seg.text}
            </mark>
          ) : (
            // oxlint-disable-next-line react/no-array-index-key -- segments repeat; position in an immutable line is stable
            <span key={i} style={style} {...hover}>
              {seg.text}
            </span>
          );
        })}
      </>
    );
  },
  (a, b) =>
    a.line === b.line &&
    a.length === b.length &&
    // Equal-length \r overwrites mutate the open line without changing length (#12648).
    a.text === b.text &&
    a.cwd === b.cwd &&
    a.module === b.module &&
    a.library === b.library &&
    a.container === b.container &&
    a.marks === b.marks &&
    a.rules === b.rules &&
    a.pluginLinks === b.pluginLinks &&
    a.filters === b.filters &&
    a.currentLink === b.currentLink,
);

/** A file link in the output, by its line's id (stable across trimming). */
export interface LinkPosition {
  lineId: number;
  start: number;
}

export interface FileLink extends LinkPosition {
  /** Index in the console's lines. */
  line: number;
  link: OutputLink & { kind: "file" };
}

/** The file links on the `shown` lines (a collapsed fold hides its links), in output order. */
/** A copy of a line the model may still append to (the open last line). */
function copyLine(line: ConsoleLine): ConsoleLine {
  return { ...line, spans: line.spans.map((span) => ({ ...span })) };
}

export function fileLinks(
  lines: readonly ConsoleLine[],
  shown: (index: number) => boolean,
  filters: readonly OutputFilter[] = NO_FILTERS,
): FileLink[] {
  const links: FileLink[] = [];
  lines.forEach((line, i) => {
    if (line.kind === "system" || !shown(i)) return;
    for (const link of lineLinks(line, filters).links)
      if (link.kind === "file") links.push({ line: i, lineId: line.id, start: link.start, link });
  });
  return links;
}

/**
 * IDEA's Up / Down the Stack Trace: the 0-based index of the link after (1) / before (-1)
 * `from` among `links`, or `null` past either end. `from` need not be among them (its line
 * was trimmed or folded): line ids only grow, so its place is still known. Without `from`
 * it starts at the first / last link.
 */
export function stepFileLink(links: readonly FileLink[], from: LinkPosition | null, dir: 1 | -1): number | null {
  let index = dir === 1 ? 0 : links.length - 1;
  if (from) {
    const after = links.findIndex((l) => l.lineId > from.lineId || (l.lineId === from.lineId && l.start >= from.start));
    const at = after < 0 ? links.length : after;
    const on = links[at]?.lineId === from.lineId && links[at]?.start === from.start;
    index = dir === 1 ? at + Number(on) : at - 1;
  }
  return index >= 0 && index < links.length ? index : null;
}

/** A run of folded lines (Settings › Console › Fold lines that contain), or a long command line. */
export interface Fold {
  start: number;
  count: number;
  /** Id of the first folded line (stable across trimming). */
  id: number;
  expanded: boolean;
  /** A command line the IDE printed (its rows, when cut): shown collapsed as its program and ` ...`. */
  command?: string;
}

/**
 * The rows of the command line starting at `i` (one line, or a line cut at MAX_LINE_LENGTH and
 * the rows continuing it) when it is long enough to fold: a line the IDE printed itself, so a
 * program's own long output is never folded. `null` otherwise, or while its last row is still open.
 */
function commandLineRows(lines: readonly ConsoleLine[], i: number): number | null {
  const first = lines[i]!;
  if (first.kind !== "system" || lines[i - 1]?.continues) return null;
  let end = i;
  let length = first.text.length;
  while (lines[end]!.continues) {
    if (end + 1 >= lines.length) return null;
    end++;
    length += lines[end]!.text.length;
  }
  return length >= COMMAND_LINE_FOLD_LENGTH ? end - i + 1 : null;
}

/**
 * A visible console row: one line (carrying the fold of the lines after it, IDEA attaches
 * the `<N internal lines>` placeholder to the previous line), or a fold with no line before it.
 */
export type DisplayRow =
  | {
      kind: "line";
      index: number;
      fold?: Fold;
      /** The last row of an expanded command line: it ends with a button that folds it again. */
      foldEnd?: Fold;
    }
  | { kind: "fold"; fold: Fold };

/** Row index of each line row in `rows`: fold rows hide their lines. */
export function lineRows(rows: readonly DisplayRow[]): Map<number, number> {
  const rowsByLine = new Map<number, number>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.kind === "line") rowsByLine.set(row.index, i);
  }
  return rowsByLine;
}

/**
 * IDEA's Fold Lines Like This: the selection when it stays on one line, else the clicked line;
 * trimmed, and `null` when that leaves nothing to fold on.
 */
export function foldLineText(selection: string, line: string | null): string | null {
  const text = (selection || (line ?? "")).trim();
  return text && !/[\r\n]/.test(text) ? text : null;
}

/**
 * Folds runs of consecutive output lines (one or more) that contain one of
 * `patterns`; runs whose first line id is in `expanded` stay open.
 */
export function foldRows(
  lines: readonly ConsoleLine[],
  patterns: readonly string[],
  expanded: ReadonlySet<number>,
): DisplayRow[] {
  const rows: DisplayRow[] = [];
  foldFrom(rows, 0, lines, patterns, expanded);
  return rows;
}

/**
 * Appends the rows of `lines` from `from` on. Returns the line to fold again from (and the length
 * `rows` had there) once the last line changes or more lines come.
 */
function foldFrom(
  rows: DisplayRow[],
  from: number,
  lines: readonly ConsoleLine[],
  patterns: readonly string[],
  expanded: ReadonlySet<number>,
): { line: number; row: number } {
  const matches = (l: ConsoleLine) => l.kind !== "system" && patterns.some((p) => l.text.includes(p));
  let tail = from;
  let tailRow = rows.length;
  let run = from;
  let runRow = rows.length;
  let runEnd = -1;
  for (let i = from; i < lines.length;) {
    tail = i;
    tailRow = rows.length;
    const command = commandLineRows(lines, i);
    if (command !== null) {
      const j = i + command;
      run = i;
      runRow = rows.length;
      runEnd = j;
      const id = lines[i]!.id;
      const fold: Fold = { start: i, count: command, id, expanded: expanded.has(id), command: lines[i]!.text };
      // Its own row, not a placeholder after the line before (that's the `Building…` notice).
      if (fold.expanded) {
        for (let k = i; k < j; k++)
          rows.push({
            kind: "line",
            index: k,
            fold: k === i ? fold : undefined,
            foldEnd: k === j - 1 ? fold : undefined,
          });
      } else rows.push({ kind: "fold", fold });
      i = j;
      continue;
    }
    if (patterns.length && matches(lines[i]!)) {
      let j = i + 1;
      while (j < lines.length && matches(lines[j]!)) j++;
      run = i;
      runRow = rows.length;
      runEnd = j;
      const fold: Fold = { start: i, count: j - i, id: lines[i]!.id, expanded: expanded.has(lines[i]!.id) };
      const prev = rows[rows.length - 1];
      if (prev?.kind === "line") prev.fold = fold;
      else if (fold.expanded) {
        rows.push({ kind: "line", index: i, fold });
        i++;
      } else rows.push({ kind: "fold", fold });
      if (fold.expanded) for (; i < j; i++) rows.push({ kind: "line", index: i });
      i = j;
      continue;
    }
    rows.push({ kind: "line", index: i });
    i++;
  }
  // The last line may still change: a run that reaches it, or ends just before it, may change with it.
  return runEnd >= lines.length - 1 ? { line: run, row: runRow } : { line: tail, row: tailRow };
}

/**
 * `foldRows` kept up to date as a console's output streams in. `ConsoleModel` only appends lines,
 * changes its last one and drops lines from the front, so a call folds again only from the run or
 * line the last lines were in; anything else (trimmed or cleared output, other settings) folds all.
 */
export class FoldedRows {
  private last: {
    lines: readonly ConsoleLine[];
    first: ConsoleLine | undefined;
    length: number;
    patterns: readonly string[];
    expanded: ReadonlySet<number>;
    rows: DisplayRow[];
    resume: { line: number; row: number };
  } | null = null;

  rows(lines: readonly ConsoleLine[], patterns: readonly string[], expanded: ReadonlySet<number>): DisplayRow[] {
    const last = this.last;
    let rows: DisplayRow[] = [];
    let from = 0;
    if (
      last &&
      last.lines === lines &&
      last.first === lines[0] &&
      lines.length >= last.length &&
      last.patterns === patterns &&
      last.expanded === expanded
    ) {
      from = last.resume.line;
      rows = last.rows.slice(0, last.resume.row);
      // Copy the row a resumed run attaches its fold to, so the previous rows stay as they were.
      const prev = rows[rows.length - 1];
      if (prev?.kind === "line") {
        const { fold, ...line } = prev;
        rows[rows.length - 1] = fold && fold.start < from ? { ...line, fold } : line;
      }
    }
    const resume = foldFrom(rows, from, lines, patterns, expanded);
    this.last = { lines, first: lines[0], length: lines.length, patterns, expanded, rows, resume };
    return rows;
  }
}

/** The levels in `levels` as a bit mask, so equal selections compare without the Set identity. */
const levelMask = (levels: ReadonlySet<LogLevel>) =>
  CONSOLE_LEVELS.reduce((mask, level, i) => mask | (levels.has(level) ? 1 << i : 0), 0);

/** Per stream (stdout and stderr interleave) the open .NET entry and whether the last line was cut. */
type StreamCarry = Map<ConsoleLine["kind"], { header: ConsoleLine | null; cut: boolean }>;

/**
 * `levelFilter` kept up to date as a console's output streams in, mirroring `FoldedRows`. Keeps the
 * lines of the chosen levels and those without one; a .NET message goes with its header line.
 * `ConsoleModel` only appends lines and changes its last one, so a resumed pass re-reads just that
 * line; anything else (trimmed, cleared or paused output, other levels) filters all again.
 */
export class FilteredLines {
  private last: {
    source: readonly ConsoleLine[];
    first: ConsoleLine | undefined;
    length: number;
    mask: number;
    lines: ConsoleLine[];
    resumeLine: number;
    resumeOut: number;
    carry: StreamCarry;
  } | null = null;

  filter(source: readonly ConsoleLine[], levels: ReadonlySet<LogLevel>): readonly ConsoleLine[] {
    const mask = levelMask(levels);
    const last = this.last;
    let out: ConsoleLine[];
    let from: number;
    let streams: StreamCarry;
    if (
      last &&
      last.source === source &&
      last.first === source[0] &&
      source.length >= last.length &&
      last.mask === mask
    ) {
      if (source.length === 0 && last.length === 0) return last.lines;
      out = last.lines;
      // Drop what the previous last line emitted: it may have changed since.
      out.length = last.resumeOut;
      from = last.resumeLine;
      streams = new Map(last.carry);
    } else {
      out = [];
      from = 0;
      streams = new Map();
    }
    let resumeLine = 0;
    let resumeOut = 0;
    let carry: StreamCarry = new Map(streams);
    for (let i = from; i < source.length; i++) {
      if (i === source.length - 1) {
        resumeLine = i;
        resumeOut = out.length;
        carry = new Map(streams);
      }
      const line = source[i]!;
      const info = filterInfoOf(line);
      const prev = streams.get(line.kind);
      let header = prev && (prev.cut || line.text.startsWith(DOTNET_MESSAGE_INDENT)) ? prev.header : null;
      if (!header && info.dotnet) header = line;
      streams.set(line.kind, { header, cut: cut(line) });
      const level = header ? filterInfoOf(header).lineLevel : info.lineLevel;
      if (!level || levels.has(level)) out.push(line);
    }
    this.last = { source, first: source[0], length: source.length, mask, lines: out, resumeLine, resumeOut, carry };
    return out;
  }
}

/**
 * The output between two caret positions over `rows`, folded lines included, joined as
 * `ConsoleModel.text` joins them. A fold row is an empty stop before the lines it hides.
 */
export function selectionText(
  lines: readonly ConsoleLine[],
  rows: readonly DisplayRow[],
  a: CaretPosition,
  b: CaretPosition,
): string {
  const [from, to] = a.row < b.row || (a.row === b.row && a.offset <= b.offset) ? [a, b] : [b, a];
  const at = (p: CaretPosition) => {
    const row = rows[p.row];
    if (row?.kind === "line") return { line: row.index, offset: p.offset };
    if (row) return { line: row.fold.start, offset: 0 };
    // The empty line after the output's last line break.
    return { line: lines.length, offset: 0 };
  };
  const start = at(from);
  const end = at(to);
  let out = "";
  for (let i = start.line; i <= end.line; i++) {
    const line = lines[i];
    if (!line) break;
    out += line.text.slice(i === start.line ? start.offset : 0, i === end.line ? end.offset : line.text.length);
    if (i < end.line && !line.continues) out += "\n";
  }
  return out;
}

/** Typed console input (IDEA: type into the console, Enter sends the line). */
export interface ConsoleInput {
  /** Typed, not yet sent. */
  pending: string;
  onChange(pending: string): void;
  /** Sends one line (without the newline). */
  onSubmit(line: string): void;
  /** Closes stdin (EOF). */
  onEof(): void;
}

/** Each Compare with Clipboard opens a diff tab of its own. */
let clipboardDiffs = 0;

export interface ConsoleViewProps {
  model: ConsoleModel;
  version: number;
  softWrap: boolean;
  follow: boolean;
  onFollowChange: (follow: boolean) => void;
  /** Directory relative paths in the output resolve against. */
  cwd: string;
  /** The run's owning module (`RunConfig` module), when it has one. */
  module?: string | null;
  /** The Docker / Compose run target the run is in (`containerTarget`). */
  container?: string | null;
  onClear?: () => void;
  /** Set while the process accepts input. */
  input?: ConsoleInput;
  /** Controlled find bar (the Run toolbar button); without it ⌘F opens it locally. */
  findOpen?: boolean;
  onFindOpenChange?: (open: boolean) => void;
  /** Tool window whose Previous / Next Occurrence step through the file links in the output. */
  occurrences?: string;
  /** Levels to show; absent shows every line. Lines without a level are always shown. */
  levels?: ReadonlySet<LogLevel>;
  /** The external tool's output filters: what they match links to a file. */
  filters?: readonly OutputFilter[];
  "aria-label"?: string;
}

export function ConsoleView({
  model,
  version,
  softWrap,
  follow,
  onFollowChange,
  cwd,
  module,
  container,
  onClear,
  input,
  findOpen: controlledFindOpen,
  onFindOpenChange,
  occurrences,
  levels,
  filters = NO_FILTERS,
  ...aria
}: ConsoleViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useClearableConsole(scrollRef, onClear);
  const innerRef = useRef<HTMLDivElement>(null);
  // Typed input goes through a hidden textarea at the input caret: an input method composes only
  // in an editable element (Chinese, Japanese, Korean input, dictation, dead keys).
  const sinkRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const pointerDownRef = useRef(false);
  const sinkFocusedRef = useRef(false);
  const [composition, setComposition] = useState("");
  // Pause Output: the output so far stays on screen while the process keeps
  // writing; resuming shows everything that arrived meanwhile.
  const [, setPauseChanged] = useState(0);
  const paused = model.paused;
  const allLines = paused ?? model.lines;
  // Every level selected is the default and keeps every line, including those without a level.
  const [filteredLines] = useState(() => new FilteredLines());
  const lines = useMemo(
    () => (levels && levels.size < CONSOLE_LEVELS.length ? filteredLines.filter(allLines, levels) : allLines),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` marks in-place appends to `lines`
    [filteredLines, allLines, levels, version],
  );
  const setPaused = (snapshot: readonly ConsoleLine[] | null) => {
    model.paused = snapshot;
    setPauseChanged((n) => n + 1);
  };
  const togglePaused = () =>
    setPaused(model.paused ? null : model.lines.map((l, i, all) => (i === all.length - 1 ? copyLine(l) : l)));
  const patterns = useWorkflowSettings((s) => s.console.foldPatterns);
  const logColors = useWorkflowSettings((s) => s.console.logColors);
  const consoleRules = compileConsoleRules(useConsoleRules((s) => s.providers));
  const consoleLinks = compileConsoleLinks(useConsoleLinks((s) => s.providers));
  // The Run console uses Tools › Terminal › Font (which can follow Editor › Font),
  // so the font and fallback configured there apply to process output too.
  const consoleFont = useConsoleFont();
  const { rowHeight } = consoleFont;
  /** A row's box: at its virtual offset, and never shorter than one line — a blank line has no text. */
  const rowStyle = (start: number) => ({
    transform: `translateY(${start}px)`,
    height: softWrap ? undefined : rowHeight,
    minHeight: rowHeight,
  });
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const [internalFindOpen, setInternalFindOpen] = useState(false);
  const findOpen = controlledFindOpen ?? internalFindOpen;
  const setFindOpen = (open: boolean) => {
    onFindOpenChange?.(open);
    if (controlledFindOpen === undefined) setInternalFindOpen(open);
  };
  const [query, setQuery] = useState("");
  const [findOptions, setFindOptions] = useState<FindOptions>(DEFAULT_FIND_OPTIONS);
  const [active, setActive] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  /** Line the next search starts from (the top of the viewport when the query changed). */
  const findAnchor = useRef(0);
  const scrolledMatch = useRef<string | null>(null);
  /** Row whose current match still has to be scrolled into view sideways, once it renders. */
  const revealRow = useRef<number | null>(null);
  /** Set while the reveal scrolls sideways, so that scroll is not taken for reaching the end. */
  const revealing = useRef(false);
  const lastScrollTop = useRef(0);
  const wheelUpAt = useRef(-Infinity);
  const [foldedRows] = useState(() => new FoldedRows());
  const folded = useMemo(
    () => foldedRows.rows(lines, patterns, expanded),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` marks in-place appends to `lines`
    [foldedRows, lines, version, patterns, expanded],
  );
  // Pending input continues the open line (a prompt), or starts a row of its own.
  const lastRow = folded[folded.length - 1];
  const lineOpen = !!model.openLine && lastRow?.kind === "line" && lines[lastRow.index] === model.openLine;
  const inputInline = !!input && lineOpen;
  // Output that ends with a line break has an empty line after it, where the caret goes at the end.
  const endRow = !lineOpen && (!!input || folded.length > 0);
  const [widest] = useState(() => new WidestColumns());
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` marks in-place appends to `lines`
  const columns = useMemo(() => widest.measure(lines), [widest, lines, version]);
  const rows = folded;
  const count = rows.length + (endRow ? 1 : 0);
  const toggleFold = (id: number) =>
    setExpanded((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const programmatic = useRef(false);

  const { rangeExtractor, selecting, markKeyboardSelection, keyboardSelection, mount } = useConsoleSelection(
    scrollRef,
    () => onFollowChange(false),
  );
  const virtualizer = useConsoleVirtualizer({
    following: () => follow,
    rangeExtractor,
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => rowHeight,
    overscan: 10,
    getItemKey: (i) => {
      const r = rows[i];
      if (!r) return "end";
      return r.kind === "fold" ? r.fold.id : (lines[r.index]?.id ?? i);
    },
  });

  // Soft wrap changes row heights; re-measure everything.
  useEffect(() => {
    virtualizer.measure();
  }, [softWrap, rowHeight, virtualizer]);

  const wasFollowing = useRef(follow);
  const totalSize = virtualizer.getTotalSize();

  const hasLiveSelection = (el: HTMLElement | null) => {
    const selection = el?.ownerDocument.getSelection();
    return (
      !!el &&
      !!selection &&
      !selection.isCollapsed &&
      (el.contains(selection.anchorNode) || el.contains(selection.focusNode))
    );
  };

  useLayoutEffect(() => {
    const resumed = !wasFollowing.current && follow;
    wasFollowing.current = follow;
    if (!follow || count === 0) return;
    const el = scrollRef.current;
    // A live selection owns the viewport: a batch that lands before `selectionchange` reaches
    // `useConsoleSelection` must not scroll the text out from under it (#9343). Turning following
    // back on (Scroll to End) is an explicit request to scroll: it drops the selection, as moving
    // the caret to the end does, so the output after it is followed too.
    const held = hasLiveSelection(el);
    if (held && !resumed) return;
    if (held) el?.ownerDocument.getSelection()?.removeAllRanges();
    programmatic.current = true;
    if (softWrap) {
      virtualizer.scrollToIndex(count - 1, { align: "end" });
      if (el) el.scrollTop = el.scrollHeight;
    } else if (el) {
      el.scrollTop = totalSize;
    }
    if (el) lastScrollTop.current = el.scrollTop;
    requestAnimationFrame(() => (programmatic.current = false));
  }, [version, count, follow, softWrap, virtualizer, totalSize]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const sideways = el.scrollTop === lastScrollTop.current;
    const movedUp = el.scrollTop < lastScrollTop.current;
    lastScrollTop.current = el.scrollTop;
    if (revealing.current && sideways) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < rowHeight;
    if (atBottom && selecting) return;
    const leftEnd = movedUp || performance.now() - wheelUpAt.current < WHEEL_GESTURE_MS;
    if (follow && !atBottom && !leftEnd && !selecting && !hasLiveSelection(el)) {
      // Wrapped rows measured after the pin, or a delayed browser scroll event, can leave the
      // viewport short of the end while following. Pin it again rather than treating that layout
      // change as the reader scrolling away.
      el.scrollTop = el.scrollHeight;
      lastScrollTop.current = el.scrollTop;
      return;
    }
    if (programmatic.current && !leftEnd) return;
    if (leftEnd) wheelUpAt.current = -Infinity;
    if (atBottom !== follow) onFollowChange(atBottom);
  };

  const caretRows: CaretRows = {
    count,
    text: (i) => {
      const row = rows[i];
      return row?.kind === "line" ? (lines[row.index]?.text ?? "") : "";
    },
  };
  const caret = useConsoleCaret({
    host: scrollRef,
    inner: innerRef,
    rows: caretRows,
    follow,
    onFollowChange,
    pageRows: () => {
      const page = Math.floor((scrollRef.current?.clientHeight ?? 0) / rowHeight);
      return Number.isFinite(page) && page > 0 ? page : 1;
    },
    topRow: () => {
      const offset = scrollRef.current?.scrollTop ?? 0;
      const first = virtualizer.getVirtualItems().find((item) => item.start + item.size > offset);
      return Math.min(first?.index ?? 0, Math.max(0, rows.length - 1));
    },
    reveal: (row, page) => {
      programmatic.current = true;
      // PageUp / PageDown scroll a screen with the caret, as IDEA does; other moves just show it.
      const el = scrollRef.current;
      if (page && el) virtualizer.scrollToOffset(Math.max(0, el.scrollTop + page * rowHeight));
      else virtualizer.scrollToIndex(row, { align: "auto" });
      requestAnimationFrame(() => (programmatic.current = false));
    },
    markKeyboardSelection,
    mount,
  });

  // Find (⌘F): search the whole buffer, not just the rendered rows, from the line the search started at.
  const [appendedFind] = useState(() => new AppendedFind(cut));
  const found = useMemo(
    () =>
      findOpen
        ? appendedFind.find(lines, query, findOptions, findAnchor.current)
        : { matches: [], overflow: false, invalid: false },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` marks in-place appends to `lines`
    [appendedFind, findOpen, lines, version, query, findOptions],
  );
  const activeIndex = found.matches.length ? Math.min(Math.max(active, 0), found.matches.length - 1) : -1;
  const activeMatch = activeIndex >= 0 ? found.matches[activeIndex] : undefined;
  const marksByLine = useMemo(() => marksByRow(found.matches, activeIndex, lines, cut), [found, activeIndex, lines]);
  const findRowOfLine = useMemo(() => (findOpen ? lineRows(rows) : null), [findOpen, rows]);

  /** The line at the top of the viewport: typing searches from there, as IDEA does. */
  const topLine = () => {
    const offset = scrollRef.current?.scrollTop ?? 0;
    const items = virtualizer.getVirtualItems();
    // The virtualizer also renders overscan rows above the viewport.
    const first = items.find((item) => item.start + item.size > offset) ?? items[0];
    const row = first ? rows[first.index] : undefined;
    if (!row) return 0;
    return row.kind === "line" ? row.index : row.fold.start;
  };
  const selectedText = () => {
    const el = scrollRef.current;
    const selection = el?.ownerDocument.getSelection();
    if (!el || !selection || !selection.anchorNode || !el.contains(selection.anchorNode)) return "";
    const text = selection.toString();
    return text && !text.includes("\n") ? text.trim() : "";
  };
  const openFind = () => {
    findAnchor.current = topLine();
    // Opening with selected output searches for it (a single line, like the terminal).
    if (!findOpen) {
      const selection = selectedText();
      if (selection) setQuery(selection);
    }
    scrolledMatch.current = null;
    setFindOpen(true);
    onFollowChange(false);
    findInput.current?.focus();
    findInput.current?.select();
  };
  const closeFind = () => {
    scrolledMatch.current = null;
    setFindOpen(false);
    scrollRef.current?.focus();
  };
  const changeQuery = (value: string) => {
    findAnchor.current = topLine();
    // Typing on may grow the match from the same start: reveal it again.
    scrolledMatch.current = null;
    setQuery(value);
  };
  const changeOptions = (next: FindOptions) => {
    findAnchor.current = topLine();
    scrolledMatch.current = null;
    setFindOptions(next);
  };
  const goToMatch = (direction: 1 | -1) => {
    const total = found.matches.length;
    if (!total) return;
    setActive((current) => {
      const from = current >= 0 && current < total ? current : activeIndex;
      return (from + direction + total) % total;
    });
  };

  const findWasOpen = useRef(false);
  useEffect(() => {
    if (findOpen) {
      findWasOpen.current = true;
      findInput.current?.focus();
      findInput.current?.select();
    } else if (findWasOpen.current) {
      // Closed from the toolbar rather than the bar: put the caret back in the console.
      findWasOpen.current = false;
      scrollRef.current?.focus();
    }
  }, [findOpen]);

  // The bar owns Escape / Enter / F3 / ⌘G while it is focused; keep the IDE keymap out.
  useEffect(() => {
    if (!findOpen) return;
    return registerKeyClaim((e) => !!(e.target as Element | null)?.closest?.("[data-console-find]"));
  }, [findOpen]);

  // A new query (or option) starts from the viewport, not from the top of the output.
  useEffect(() => {
    if (!findOpen) return;
    const next = found.matches.findIndex((match) => match.line >= findAnchor.current);
    setActive(next >= 0 ? next : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- new output keeps the current match
  }, [findOpen, query, findOptions]);

  // Bring the current match into view; expand a collapsed fold that hides it.
  useEffect(() => {
    if (!findOpen || !activeMatch || !findRowOfLine) return;
    const key = `${activeMatch.lineId}:${activeMatch.start}`;
    if (scrolledMatch.current === key) return;
    const rowIndex = findRowOfLine.get(activeMatch.line);
    if (rowIndex === undefined) {
      for (const row of rows) {
        const fold = row.fold;
        if (fold && activeMatch.line >= fold.start && activeMatch.line < fold.start + fold.count) {
          setExpanded((s) => {
            const next = new Set(s);
            next.add(fold.id);
            return next;
          });
          break;
        }
      }
      return;
    }
    virtualizer.scrollToIndex(rowIndex, { align: "center" });
    scrolledMatch.current = key;
    revealRow.current = rowIndex;
  }, [findOpen, activeMatch, findRowOfLine, rows, virtualizer]);
  // A virtualized row may mount a render after the scroll above; then bring the match on a wide line into view.
  useEffect(() => {
    if (revealRow.current === null) return;
    const mark = scrollRef.current?.querySelector(`[data-index="${revealRow.current}"] [data-find-current]`);
    if (!mark) return;
    revealRow.current = null;
    revealing.current = true;
    mark.scrollIntoView({ block: "nearest", inline: "nearest" });
    requestAnimationFrame(() => (revealing.current = false));
  });

  const [currentLink, setCurrentLink] = useState<LinkPosition | null>(null);
  // Read by key repeat before the next render; the links are found on demand, once per output change.
  const stepFrom = useRef<LinkPosition | null>(null);
  const linksCache = useRef<{
    rows: readonly DisplayRow[];
    rowOfLine: Map<number, number>;
    filters: readonly OutputFilter[];
    links: FileLink[];
  } | null>(null);
  useOccurrenceNavigator(occurrences ?? null, (dir, focus) => {
    let cache = linksCache.current;
    if (!cache || cache.rows !== rows || cache.filters !== filters) {
      const rowOfLine = lineRows(rows);
      cache = { rows, rowOfLine, filters, links: fileLinks(lines, (i) => rowOfLine.has(i), filters) };
      linksCache.current = cache;
    }
    const { rowOfLine, links } = cache;
    const index = stepFileLink(links, stepFrom.current, dir);
    if (index === null) return null;
    const hit = links[index]!;
    stepFrom.current = { lineId: hit.lineId, start: hit.start };
    setCurrentLink(stepFrom.current);
    onFollowChange(false);
    programmatic.current = true;
    virtualizer.scrollToIndex(rowOfLine.get(hit.line)!, { align: "center" });
    requestAnimationFrame(() => (programmatic.current = false));
    void openTarget(hit.link.target, cwd, focus, module, container);
    return { index: index + 1, total: links.length };
  });

  /** Rows are virtualized, so "everything" is a selection of the container, not of the mounted rows. */
  const selectAll = () => {
    const inner = innerRef.current;
    if (inner) inner.ownerDocument.getSelection()?.selectAllChildren(inner);
  };
  const allSelected = () => {
    const inner = innerRef.current;
    const s = inner?.ownerDocument.getSelection();
    return (
      !!inner &&
      !!s &&
      !s.isCollapsed &&
      s.anchorNode === inner &&
      s.focusNode === inner &&
      s.anchorOffset === 0 &&
      s.focusOffset === inner.childNodes.length
    );
  };
  /** Both mouse and keyboard selections can span unmounted rows. */
  const selectedBufferText = () => {
    if (allSelected()) return model.text();
    const el = scrollRef.current;
    const s = el?.ownerDocument.getSelection();
    if (!el || !s || s.isCollapsed || !s.rangeCount) return null;
    const range = s.getRangeAt(0);
    const start = caretFromDom(el, range.startContainer, range.startOffset);
    const end = caretFromDom(el, range.endContainer, range.endOffset);
    if (!start || !end) return null;
    const keyboard = keyboardSelection();
    if (!keyboard && start.row === end.row) return null;
    const text = selectionText(lines, rows, start, end);
    if (keyboard) return text;
    // Pending input and the final row's line break are outside the output caret range.
    const last = rowElement(el, range.endContainer)!;
    const extra =
      last.querySelector("[data-caret-skip]") ?? (last.lastChild?.nodeValue === "\n" ? last.lastChild : null);
    if (!extra || !range.isPointInRange(extra, 0)) return text;
    const tail = range.cloneRange();
    tail.setStart(extra, 0);
    return text + tail.toString();
  };
  const selectedOutput = () =>
    selectedBufferText() ?? scrollRef.current?.ownerDocument.getSelection()?.toString() ?? "";

  /** The output line a context menu opened on; folds and the input row have none. */
  const lineAt = (target: EventTarget) => {
    const index = (target as Element).closest?.("[data-index]")?.getAttribute("data-index");
    const row = index == null ? undefined : rows[Number(index)];
    const line = row?.kind === "line" ? lines[row.index] : undefined;
    return line && line.kind !== "system" ? line : null;
  };

  /** IDEA's Compare with Clipboard: the selected output, or all of it without a selection. */
  const compareWithClipboard = async (selection: string) => {
    let clipboard: string;
    try {
      clipboard = await readClipboardPlainText();
    } catch {
      notifications().notify({ group: "run", level: "info", title: "The clipboard could not be read" });
      return;
    }
    const file = tx("Console");
    await executeAction("diff.compareTexts", {
      path: `console-clipboard:${++clipboardDiffs}`,
      title: selection ? tx`Clipboard ↔ ${file} (selection)` : tx`Clipboard ↔ ${file}`,
      left: { text: clipboard, label: tx("From Clipboard") },
      right: { text: selection || model.text(), label: selection ? tx`Selection from ${file}` : file },
    });
  };

  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    const selection = selectedOutput();
    const clicked = lineAt(e.target);
    const foldText = foldLineText(selection, clicked?.text ?? null);
    // WebKit selects the word under the pointer before the menu opens: without JSON in it, take the line.
    const json =
      findConsoleJson(foldLineText(selection, null) ?? "") ??
      (clicked && findConsoleJson(wholeLine(allLines, clicked) ?? ""));
    showContextMenu(e, [
      {
        label: "Copy",
        icon: "copy",
        shortcut: formatBinding(hostBinding("Meta+C")),
        disabled: !selection,
        run: () => void writeClipboardText(selection).catch(() => undefined),
      },
      { label: "Select All", shortcut: formatBinding(hostBinding("Meta+A")), run: selectAll },
      { label: "Copy All", run: () => void writeClipboardText(model.text()).catch(() => undefined) },
      { label: "Compare with Clipboard", icon: "diff-with-clipboard", run: () => void compareWithClipboard(selection) },
      {
        label: "Find…",
        icon: "search",
        shortcut: formatBinding(hostBinding("Meta+F")),
        run: openFind,
      },
      {
        label: "Search with Google",
        disabled: !selection.trim(),
        run: () => void openUrl(`https://www.google.com/search?q=${encodeURIComponent(selection.trim())}`),
      },
      ...(json
        ? [
            {
              label: "Show as JSON",
              icon: "file-json",
              run: () => void executeAction("viewer.showJson", { json: json.json, name: json.prefix }),
            },
          ]
        : []),
      { kind: "separator" },
      {
        label: "Fold Lines Like This",
        disabled: !foldText,
        // Opens Settings › Console with the text added to the fold patterns, for OK / Cancel there.
        run: () => void executeAction("file.settings", `build.console#${foldText}`),
      },
      { label: "Pause Output", icon: "pause", checked: !!paused, run: togglePaused },
      {
        label: "Clear All",
        icon: "trash",
        shortcut: shortcutLabel("console.clearAll"),
        disabled: !onClear,
        run: () => {
          onClear?.();
        },
      },
      ...(input
        ? [
            { kind: "separator" } as const,
            { label: "Send EOF", shortcut: formatBinding("Ctrl+D"), run: () => input.onEof() },
          ]
        : []),
    ]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Also the Enter / Space that picks a candidate: WebKit sends it after `compositionend`.
    if (isImeKey(e.nativeEvent)) return;
    if (hasPrimaryModifier(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      openFind();
      return;
    }
    if (hasPrimaryModifier(e) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
      e.preventDefault();
      selectAll();
      return;
    }
    if (copySelectionOnKeyDown(e, selectedOutput)) return;
    if (e.target instanceof HTMLButtonElement) return;
    if (caret.onKeyDown(e)) return;
    if (!input) return;
    if (e.key === "d" && e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      input.onEof();
    } else if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      caret.leaveOutput();
      input.onSubmit(input.pending);
      input.onChange("");
    } else if (e.key === "Backspace" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      caret.leaveOutput();
      input.onChange(e.altKey ? input.pending.replace(/\S*\s*$/, "") : [...input.pending].slice(0, -1).join(""));
    } else if (e.key.length === 1 && [...e.key].length === 1 && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      caret.leaveOutput();
      input.onChange(input.pending + e.key);
      focusInputSink();
    }
  };

  // When the process stops taking input its textarea goes away: the console keeps the focus.
  const accepting = !!input;
  useEffect(() => {
    if (accepting || !sinkFocusedRef.current) return;
    sinkFocusedRef.current = false;
    const root = scrollRef.current;
    const active = root?.ownerDocument.activeElement;
    if (root && (!active || active === root.ownerDocument.body)) root.focus({ preventScroll: true });
  }, [accepting]);

  // The input method's candidate window opens at the textarea: keep it on the input caret.
  useLayoutEffect(() => {
    const sink = sinkRef.current;
    const inner = innerRef.current;
    const at = inner?.querySelector<HTMLElement>(`.${styles.inputCaret}`);
    if (!sink || !inner || !at) return;
    const box = inner.getBoundingClientRect();
    const rect = at.getBoundingClientRect();
    sink.style.left = `${rect.left - box.left}px`;
    sink.style.top = `${rect.top - box.top}px`;
  });

  /** Moves focus to the input textarea, unless output text is selected (it keeps Copy). */
  const focusInputSink = () => {
    const sink = sinkRef.current;
    if (!input || !sink || document.activeElement === sink) return;
    const selection = sink.ownerDocument.getSelection();
    const root = scrollRef.current;
    if (selection && !selection.isCollapsed && root?.contains(selection.anchorNode)) return;
    sink.focus({ preventScroll: true });
  };

  /** Whether the caret a click placed is on the last row, the one pending input is typed on. */
  const clickedInputRow = () => {
    const node = sinkRef.current?.ownerDocument.getSelection()?.focusNode;
    const el = node instanceof Element ? node : node?.parentElement;
    const row = el?.closest<HTMLElement>("[data-index]");
    if (!row || !innerRef.current?.contains(row)) return true;
    return Number(row.dataset.index) >= rows.length - 1;
  };

  /** Appends what the input method committed to the textarea. */
  const commitSink = () => {
    const sink = sinkRef.current;
    if (!sink) return;
    const text = sink.value.replace(/\r\n?|\n/g, "");
    sink.value = "";
    setComposition("");
    if (!text || !input) return;
    caret.leaveOutput();
    input.onChange(input.pending + text);
  };

  const onSinkInput = (e: FormEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || (e.nativeEvent as InputEvent).isComposing) return;
    commitSink();
  };

  const onSinkCompositionUpdate = (e: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = true;
    setComposition(e.data);
  };

  const onSinkCompositionEnd = () => {
    composingRef.current = false;
    commitSink();
  };

  const onPaste = (e: ClipboardEvent) => {
    if (!input) return;
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    e.preventDefault();
    const parts = (input.pending + text).replace(/\r\n?/g, "\n").split("\n");
    const rest = parts.pop() ?? "";
    for (const line of parts) input.onSubmit(line);
    input.onChange(rest);
  };

  const pendingInput = input && (
    <span className={styles.userInput} data-caret-skip="">
      {input.pending}
      {composition && <span className={styles.inputComposition}>{composition}</span>}
      <span className={styles.inputCaret} aria-hidden />
    </span>
  );
  const foldButton = (fold: Fold, attached: boolean) =>
    fold.command !== undefined && !fold.expanded ? (
      <button
        key={fold.id}
        type="button"
        className={clsx(styles.fold, styles.commandFold)}
        title={tx("Expand folded lines")}
        aria-expanded={false}
        onClick={() => toggleFold(fold.id)}
      >
        {commandLinePlaceholder(fold.command)}
      </button>
    ) : fold.expanded ? (
      <button
        key={fold.id}
        type="button"
        className={styles.foldToggle}
        style={{ height: rowHeight }}
        title={tx("Collapse folded lines")}
        aria-label={tx("Collapse folded lines")}
        aria-expanded={true}
        onClick={() => toggleFold(fold.id)}
      >
        <Icon name="chevron-down" size={10} />
      </button>
    ) : (
      <button
        key={fold.id}
        type="button"
        className={styles.fold}
        title={tx("Expand folded lines")}
        aria-expanded={false}
        onClick={() => toggleFold(fold.id)}
      >
        {`${attached ? " " : ""}${fold.count === 1 ? tx`<${fold.count} internal line>` : tx`<${fold.count} internal lines>`}`}
      </button>
    );

  const items = virtualizer.getVirtualItems();
  // One bounded batch for the viewport, shared by repeated frames and subsequent scrolls.
  const cache = useMemo(() => ({ classes: new Map<string, boolean>(), busy: false }), [model, module]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (cache.busy) return;
    const missing = new Map<string, FileTarget>();
    for (const item of items) {
      const row = rows[item.index];
      const line = row?.kind === "line" && lines[row.index];
      const target = line && lineLinks(line, filters).frame;
      if (target && target.className && !cache.classes.has(target.className)) missing.set(target.className, target);
      if (missing.size === 8) break;
    }
    if (!missing.size) return;
    cache.busy = true;
    void Promise.all(
      [...missing].map(async ([name, target]) => {
        // A failed lookup keeps the link coloured, and must not leave the batch busy for good.
        const path = await findByName(target, module).catch(() => undefined);
        return [name, path === null] as const;
      }),
    ).then((results) => {
      cache.busy = false;
      for (const [name, library] of results) cache.classes.set(name, library);
      setRevision((n) => n + 1);
    });
  }, [items, rows, lines, cache, module, version, revision, filters]);
  return (
    <div className={styles.consoleWrap}>
      {/* A console whose find bar is not driven by a toolbar (a stack-trace tab, say) still
          needs a visible way in: the same Find the Run toolbar offers, over the output. */}
      {controlledFindOpen === undefined && !findOpen && (
        <button
          type="button"
          className={styles.consoleFindOpen}
          title="Find…"
          aria-label="Find in console"
          onClick={() => setFindOpen(true)}
        >
          <Icon name="search" size={14} />
        </button>
      )}
      {findOpen && (
        <ConsoleFindBar
          query={query}
          onChange={changeQuery}
          options={findOptions}
          onOptionsChange={changeOptions}
          count={found.matches.length}
          active={activeIndex}
          overflow={found.overflow}
          invalid={found.invalid}
          inputRef={findInput}
          onNext={() => goToMatch(1)}
          onPrevious={() => goToMatch(-1)}
          onClose={closeFind}
        />
      )}
      <div
        ref={scrollRef}
        className={clsx(styles.console, softWrap && styles.wrap)}
        style={{
          fontFamily: consoleFont.family,
          fontSize: `${consoleFont.size}px`,
          fontWeight: consoleFont.weight,
          ["--fw-code-bold" as string]: String(consoleFont.boldWeight),
          lineHeight: `${rowHeight}px`,
        }}
        role="log"
        aria-live="off"
        aria-label={aria["aria-label"] ?? "Console"}
        tabIndex={0}
        onScroll={onScroll}
        onWheel={(e) => {
          if (follow && e.deltaY < 0) wheelUpAt.current = performance.now();
        }}
        onContextMenu={onContextMenu}
        onKeyDown={onKeyDown}
        onFocus={(e) => {
          // Keyboard focus and autofocus land in the input; a click decides on pointer up.
          if (e.target === e.currentTarget && !pointerDownRef.current) focusInputSink();
        }}
        onPointerDown={(e) => {
          pointerDownRef.current = true;
          // Released outside the console (a drag that left it), the press is over too.
          e.currentTarget.ownerDocument.addEventListener(
            "pointerup",
            () => {
              pointerDownRef.current = false;
            },
            { once: true, capture: true },
          );
        }}
        onPointerUp={() => {
          pointerDownRef.current = false;
          // A click in the output places the output caret there; one on the input row types.
          if (clickedInputRow()) focusInputSink();
        }}
        onCopy={(e) => {
          // Native copy (menu, macOS) would take only the mounted rows.
          const text = selectedBufferText();
          if (text === null) return;
          e.preventDefault();
          e.clipboardData.setData("text/plain", text);
        }}
        onPaste={onPaste}
        data-autofocus=""
      >
        <div
          ref={innerRef}
          className={styles.consoleInner}
          style={{
            height: virtualizer.getTotalSize(),
            // Rows are mounted only near the viewport; the widest line sets the scroll width.
            minWidth: softWrap ? undefined : `calc(${columns}ch + 24px)`,
          }}
        >
          <div ref={caret.caretRef} className={styles.caret} hidden aria-hidden />
          {input && (
            <textarea
              ref={sinkRef}
              className={styles.inputSink}
              aria-label={tx("Console input")}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              rows={1}
              tabIndex={-1}
              onInput={onSinkInput}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionUpdate={onSinkCompositionUpdate}
              onCompositionEnd={onSinkCompositionEnd}
              onFocus={() => {
                sinkFocusedRef.current = true;
              }}
              onBlur={() => {
                sinkFocusedRef.current = false;
                if (!composingRef.current) return;
                composingRef.current = false;
                commitSink();
              }}
            />
          )}
          {items.map((item) => {
            const row = rows[item.index];
            if (!row) {
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={softWrap ? virtualizer.measureElement : undefined}
                  className={styles.line}
                  style={rowStyle(item.start)}
                >
                  {pendingInput}
                </div>
              );
            }
            if (row.kind === "fold") {
              return (
                <div
                  key={item.key}
                  data-index={item.index}
                  ref={softWrap ? virtualizer.measureElement : undefined}
                  className={styles.line}
                  style={rowStyle(item.start)}
                >
                  {foldButton(row.fold, false)}
                </div>
              );
            }
            const line = lines[row.index];
            if (!line) return null;
            // a plugin's whole-line rule replaces the level colour; ANSI colours printed by the
            // program win over log-level colouring so uncoloured gaps keep the default colour.
            const ruled = matchConsoleRules(line.text, line.kind, consoleRules);
            const pluginLinks = matchConsoleLinks(line.text, line.kind, consoleLinks);
            const hasAnsiColor = line.spans.some((s) => !!s.fg);
            const color = ruled?.line
              ? ruled.line.fg
              : line.level === "error"
                ? "var(--danger)"
                : line.level === "warn"
                  ? "var(--warning)"
                  : hasAnsiColor
                    ? undefined
                    : line.level && logColors.enabled
                      ? logColors[line.level]
                      : logLineColor(line.text, line.kind, logColors);
            return (
              <div
                key={item.key}
                data-index={item.index}
                ref={softWrap ? virtualizer.measureElement : undefined}
                className={clsx(styles.line, styles[line.kind])}
                style={{ ...rowStyle(item.start), color, background: ruled?.line?.bg }}
              >
                {row.fold?.expanded && foldButton(row.fold, false)}
                <Line
                  line={line}
                  marks={marksByLine.get(row.index)}
                  rules={ruled}
                  pluginLinks={pluginLinks}
                  filters={filters}
                  library={cache.classes.get(lineLinks(line, filters).frame?.className ?? "") === true}
                  text={line.text}
                  length={line.text.length}
                  cwd={cwd}
                  module={module}
                  container={container}
                  currentLink={currentLink?.lineId === line.id ? currentLink.start : undefined}
                />
                {row.fold && !row.fold.expanded && foldButton(row.fold, true)}
                {row.foldEnd && (
                  // A long line wraps over many rows and the arrow before it scrolls away: fold it from its end too.
                  <button
                    type="button"
                    className={styles.commandFoldEnd}
                    data-caret-skip=""
                    title={tx("Collapse folded lines")}
                    aria-label={tx("Collapse folded lines")}
                    aria-expanded={true}
                    onClick={() => toggleFold(row.foldEnd!.id)}
                  >
                    <Icon name="chevron-up" size={10} />
                  </button>
                )}
                {inputInline && item.index === rows.length - 1 && pendingInput}
                {/* A row cut at MAX_LINE_LENGTH continues on the next: no line break in a copied selection. */}
                {!line.continues && "\n"}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
