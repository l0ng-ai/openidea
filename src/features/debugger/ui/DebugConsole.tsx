import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import clsx from "clsx";
import type { Range } from "@tanstack/react-virtual";
import { isImeKey } from "@/platform/ime";
import { call, commands, type Variable } from "@/platform/ipc";
import { copySelectionOnKeyDown, copyText } from "@/ui/selectableText";
import { useConsoleSelection } from "@/ui/useConsoleSelection";
import { useConsoleVirtualizer } from "@/ui/useConsoleVirtualizer";
import { EmptyState, Icon, IconButton, lazyComponent, showContextMenu, T, type MenuItem } from "@/ui";
import { CommandLineFoldTracker, commandLinePlaceholder } from "@/ui/commandLineFold";
import { formatBinding, hasPrimaryModifier, hostBinding, registerKeyClaim, shortcutLabel } from "@/platform/keymap";
import { tx } from "@/platform/i18n";
import { setConsoleSoftWrap, useWorkflowSettings } from "@/platform/workflowSettings";
import { useConsoleFont } from "@/platform/consoleFont";
import { spanStyle } from "@/ui/ansi";
import { logLineColor } from "@/ui/logColors";
import { executeAction } from "@/platform/actions";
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
import { useConsoleLinks, useConsoleRules } from "@/workbench/contributions";
import { ConsoleFindBar } from "@/ui/ConsoleFindBar";
import { AppendedFind, DEFAULT_FIND_OPTIONS, marksByRow, type FindOptions, type FindResult } from "@/ui/consoleFind";
import {
  appendConsole,
  clearConsole,
  evaluate,
  isCut,
  isLive,
  isProcessStopping,
  readsProgramInput,
  sendProgramInput,
  useDebug,
  type ConsoleLine,
  type DebugSession,
} from "../state";
import { findResultJson } from "../consoleJson";
import { pushHistory, readHistory, setConsoleHistoryBrowser } from "./expressionHistory";
import { useExpressionCompletion } from "./ExpressionCompletion";
import { findConsoleJson, wholeLine } from "@/features/run/consoleJson";
import { findOutputLinks } from "@/features/run/links";
import { debugConsoleUrl, openTarget, openUrl, runDirectory } from "@/features/run/navigate";
import { containerTarget } from "@/features/run/remote";
import { mergeSegmentLinks, segmentLine, type SegmentLink, type SegmentMark } from "@/features/run/segments";
import { useLoggerLinks } from "@/features/run/useLoggerLinks";
import styles from "./DebugToolWindow.module.css";
import { textColumns, WidestColumns } from "@/platform/consoleColumns";

// The live prompt stays mounted (including its selection and IME composition) while scrolling.

const EMPTY_LINE: ConsoleLine = { id: -1, category: "", text: "", spans: [] };
const EMPTY_FIND: FindResult = { matches: [], overflow: false, invalid: false };
const NO_LINES: readonly ConsoleLine[] = [];
const ConsoleValueView = lazyComponent(() => import("./ConsoleValueView").then((m) => m.ConsoleValueView));
/** A selected simple variable or attribute path — never a call or another expression. */
const VARIABLE_SELECTION = /^[\p{L}_$][\p{L}\p{M}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{M}\p{N}_$]*)*$/u;
/** How long the selection must stay unchanged before its value is evaluated. */
const VARIABLE_HINT_DELAY = 180;
/** `line` without its line break, so a button can follow its text on the same row. */
function withoutLineBreak(line: ConsoleLine): ConsoleLine {
  if (!line.text.endsWith("\n")) return line;
  const spans = [...line.spans];
  while (spans.length && spans.at(-1)!.text.endsWith("\n")) {
    const last = spans.pop()!;
    const text = last.text.slice(0, -1);
    if (text) {
      spans.push({ ...last, text });
      break;
    }
  }
  return { ...line, text: line.text.slice(0, -1), spans };
}

/** Output the IDE or the adapter printed (the launch command line among it), not the program's. */
const printedByIde = (line: ConsoleLine) => line.category === "console" || line.category === "system";

const MARK_COLOR = "var(--bg-search-match)";
const CURRENT_MARK_COLOR = "var(--bg-search-match-current)";

const DebugLine = memo(
  function DebugLine({
    line,
    marks,
    rules,
    pluginLinks,
    cwd,
    module,
    container,
  }: {
    line: ConsoleLine;
    marks?: readonly SegmentMark[];
    rules?: ConsoleRuleMatch;
    pluginLinks: readonly PluginConsoleLinkMatch[];
    length: number;
    cwd: string;
    /** The run's owning module, which picks between same-named files of a multi-module build. */
    module?: string | null;
    /** The Docker / Compose run target the run is in: its absolute paths are the container's. */
    container?: string | null;
  }) {
    const spans = rules ? styleSpans(line.spans, rules) : line.spans;
    const { links: outputLinks, hover } = useLoggerLinks(line.text, findOutputLinks(line.text), module);
    const links = line.category === "system" ? [] : mergeSegmentLinks(outputLinks, pluginLinks);
    const segments = segmentLine(spans, links, marks);
    const activate = (e: MouseEvent, link: SegmentLink) => {
      e.preventDefault();
      if (e.currentTarget.ownerDocument.getSelection()?.toString()) return;
      if (link.kind === "plugin") {
        const text = line.text.slice(link.start, link.end);
        void executeAction(
          `plugin.${link.pluginId}.${link.command}`,
          JSON.stringify({ text, line: line.text, argument: link.argument ?? null }),
        );
      } else if (link.kind !== "url") void openTarget(link.target, cwd, true, module, container);
      else if (!debugConsoleUrl(e, link.url)) void openUrl(link.url, true);
    };
    if (segments.length === 0) return <>{"\u200B"}</>;
    return (
      <>
        {segments.map((seg, i) => {
          const base = seg.link?.kind === "plugin" && seg.link.style ? { ...seg.style, ...seg.link.style } : seg.style;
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
              className={styles.link}
              style={style}
              onClick={(e) => activate(e, seg.link!)}
              role="link"
              tabIndex={-1}
              {...hover}
              {...marked}
            >
              {seg.text}
            </a>
          ) : seg.mark ? (
            // oxlint-disable-next-line react/no-array-index-key -- segments repeat; position in an immutable line is stable
            <mark key={i} className={styles.findMatch} style={style} {...hover} {...marked}>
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
    a.cwd === b.cwd &&
    a.module === b.module &&
    a.container === b.container &&
    a.marks === b.marks &&
    a.rules === b.rules &&
    a.pluginLinks === b.pluginLinks,
);

export function DebugServiceConsole({ sessionId }: { sessionId: number }) {
  const session = useDebug((s) => s.sessions[sessionId]);
  return session ? (
    <DebugConsole key={sessionId} session={session} interactive={false} />
  ) : (
    <EmptyState title="No debug output available" />
  );
}

export function DebugConsole({ session, interactive = true }: { session: DebugSession; interactive?: boolean }) {
  const processStopping = useDebug(() => isProcessStopping(session));
  const lines = useDebug((s) => s.console[session.id]);
  const dropped = useDebug((s) => s.consoleDropped[session.id] ?? 0);
  const count = dropped.toLocaleString();
  const scroller = useRef<HTMLDivElement>(null);
  useClearableConsole(scroller, () => clearConsole(session.id));
  const inner = useRef<HTMLDivElement>(null);
  // Scroll to End: follows new output; scrolling up turns it off, back to the end turns it on.
  const [follow, setFollow] = useState(true);
  const stick = useRef(true);
  stick.current = follow;
  // The debug console uses the same font as the Run console.
  const consoleFont = useConsoleFont();
  const { rowHeight } = consoleFont;
  const fontStyle = {
    fontFamily: consoleFont.family,
    fontSize: `${consoleFont.size}px`,
    fontWeight: consoleFont.weight,
    ["--fw-code-bold" as string]: String(consoleFont.boldWeight),
  };
  // Settings › Console › Use soft wraps is shared by every console; the toolbar toggle writes it.
  const softWrap = useWorkflowSettings((s) => s.console.softWrap);
  const logColors = useWorkflowSettings((s) => s.console.logColors);
  const consoleRules = compileConsoleRules(useConsoleRules((s) => s.providers));
  const consoleLinks = compileConsoleLinks(useConsoleLinks((s) => s.providers));
  const [widest] = useState(() => new WidestColumns());
  const columns = useMemo(() => widest.measure(lines ?? []), [widest, lines]);
  // IDEA's command line folding: a long launch command line shows as its program and ` ...`.
  const [foldTracker] = useState(() => new CommandLineFoldTracker<ConsoleLine>());
  const commandFolds = useMemo(
    () => foldTracker.foldsFor(lines ?? NO_LINES, printedByIde, isCut),
    [foldTracker, lines],
  );
  const [expandedCommands, setExpandedCommands] = useState<ReadonlySet<number>>(() => new Set());
  const collapsed = useMemo(() => {
    const starts = new Set<number>();
    const hidden = new Set<number>();
    /** The last row of each expanded command line, by its first row. */
    const ends = new Map<number, number>();
    for (const [start, count] of commandFolds) {
      if (expandedCommands.has(lines![start]!.id)) {
        ends.set(start + count - 1, start);
        continue;
      }
      starts.add(start);
      for (let i = start + 1; i < start + count; i++) hidden.add(i);
    }
    return { starts, hidden, ends };
  }, [commandFolds, expandedCommands, lines]);
  // Rows of the output: the lines, less the rows a collapsed command line continues on (they
  // take no room, so a fold leaves no gap). `null` while nothing is hidden: a row is its line.
  const shown = useMemo(() => {
    if (!collapsed.hidden.size || !lines) return null;
    const rowLines: number[] = [];
    const rowOfLine = new Map<number, number>();
    for (let i = 0; i < lines.length; i++) {
      if (collapsed.hidden.has(i)) continue;
      rowOfLine.set(i, rowLines.length);
      rowLines.push(i);
    }
    return { rowLines, rowOfLine };
  }, [collapsed, lines]);
  /** The line on `row` (the prompt's row is past the last line). */
  const lineAt = (row: number) =>
    shown ? (shown.rowLines[row] ?? (lines?.length ?? 0) + row - shown.rowLines.length) : row;
  /** The row showing `line`, or the folded command line's when it is hidden. */
  const rowOf = (line: number) => {
    if (!shown) return line;
    for (let l = line; l >= 0; l--) {
      const row = shown.rowOfLine.get(l);
      if (row !== undefined) return row;
    }
    return 0;
  };
  const toggleCommand = (start: number) => {
    const id = lines?.[start]?.id;
    if (id === undefined) return;
    setExpandedCommands((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  const programmatic = useRef(false);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState("");
  const program = interactive && readsProgramInput(session);
  const last = lines?.at(-1);
  // Program stdin shares an unfinished last output line; the evaluation prompt always has its own row.
  const shareProgramLine = program && !!last && !last.text.endsWith("\n");
  const hasPrompt = interactive;
  const lineRows = shown ? shown.rowLines.length : (lines?.length ?? 0);
  const placeholder = !isLive(session)
    ? processStopping
      ? tx("Stopping…")
      : "Session finished"
    : program
      ? tx("Input for the program (pause to evaluate)")
      : "Evaluate in the debug console";
  const history = useRef<string[]>(readHistory("console"));
  const historyPos = useRef(-1);
  const programRef = useRef<HTMLInputElement>(null);
  const evalRef = useRef<HTMLTextAreaElement>(null);
  const valueRowRef = useRef<HTMLSpanElement>(null);
  const completion = useExpressionCompletion(evalRef, input, setInput, session);

  const [variableHint, setVariableHint] = useState<{
    expression: string;
    variable: Variable;
    count: number | null;
  } | null>(null);
  const [valuePanelMaxHeight, setValuePanelMaxHeight] = useState(320);
  const hintSeq = useRef(0);
  const hintTimer = useRef<number | null>(null);
  const clearVariableHint = useCallback(() => {
    hintSeq.current += 1;
    if (hintTimer.current != null) {
      window.clearTimeout(hintTimer.current);
      hintTimer.current = null;
    }
    setVariableHint(null);
  }, []);
  useEffect(
    () => () => {
      hintSeq.current += 1;
      if (hintTimer.current != null) window.clearTimeout(hintTimer.current);
    },
    [],
  );
  // A value belongs to one stop and frame; anything that changes them (or the program input) retires it.
  useEffect(() => {
    clearVariableHint();
  }, [session.id, session.status, session.stops, session.selectedFrame, program, clearVariableHint]);
  // The value summary behaves like PyCharm's popup: a click anywhere outside it and the prompt closes it.
  const hintOpen = variableHint != null;
  useEffect(() => {
    if (!hintOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target && (target.closest("[data-console-value]") || evalRef.current?.contains(target))) return;
      clearVariableHint();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [hintOpen, clearVariableHint]);

  // Rows: the console lines, then the prompt, then (when a variable is selected) its value tree.
  const promptRow = hasPrompt ? (shareProgramLine ? lineRows - 1 : lineRows) : -1;
  const valueRow = hasPrompt && promptRow >= 0 && variableHint ? promptRow + 1 : -1;
  const rowCount = lineRows + (hasPrompt && !shareProgramLine ? 1 : 0) + (valueRow >= 0 ? 1 : 0);

  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [findOptions, setFindOptions] = useState<FindOptions>(DEFAULT_FIND_OPTIONS);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  /** Line the next search starts from (the top of the viewport when the query changed). */
  const findAnchor = useRef(0);
  const scrolledMatch = useRef<string | null>(null);
  /** Row whose current match still has to be scrolled into view sideways, once it renders. */
  const revealRow = useRef<number | null>(null);
  /** Set while the reveal scrolls sideways, so that scroll is not taken for reaching the end. */
  const revealing = useRef(false);
  const lastScrollTop = useRef(0);

  // As in the Run console: a selection keeps its rows mounted and stops following new output, so
  // scrolling or output arriving doesn't carry it away (#10666).
  const { rangeExtractor: keepSelection } = useConsoleSelection(scroller, () => setFollow(false));
  const rangeExtractor = useCallback(
    (range: Range) => {
      const rows = keepSelection(range);
      // Keep the live prompt and the value viewer below it mounted: the prompt holds focus and typed text.
      for (const index of [promptRow, valueRow]) if (index >= 0 && !rows.includes(index)) rows.push(index);
      return rows;
    },
    [keepSelection, promptRow, valueRow],
  );
  const virtualizer = useConsoleVirtualizer({
    following: () => follow,
    count: rowCount,
    rangeExtractor,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    overscan: 30,
    // Keep the prompt and its value viewer on the same rows when output arrives, without losing focus.
    getItemKey: (i) => (i === valueRow ? "console-value" : i === promptRow ? "prompt" : (lines?.[lineAt(i)]?.id ?? i)),
  });

  // Wrapping changes every row's height; the end is pinned again below.
  useLayoutEffect(() => virtualizer.measure?.(), [softWrap, rowHeight, virtualizer]);

  // Grow the multiline evaluation prompt with its text, up to eight rows.
  useLayoutEffect(() => {
    const el = evalRef.current;
    if (!(el instanceof HTMLTextAreaElement)) return;
    el.style.height = "auto";
    const max = rowHeight * 8;
    const content = el.scrollHeight || rowHeight;
    el.style.height = `${Math.max(rowHeight, Math.min(content, max))}px`;
    el.style.overflowY = content > max ? "auto" : "hidden";
  }, [input, program, rowHeight, interactive]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !stick.current || !rowCount) return;
    programmatic.current = true;
    virtualizer.scrollToIndex(rowCount - 1, { align: "end" });
    el.scrollTop = el.scrollHeight;
    // Rows measured after this frame grow the content: pin the end once more.
    requestAnimationFrame(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
      requestAnimationFrame(() => (programmatic.current = false));
    });
  }, [lines, rowCount, virtualizer, follow, softWrap, input, pending]);

  // The tree grows as its children load or expand: keep the end of the transcript in view while following.
  useEffect(() => {
    const row = valueRowRef.current;
    const el = scroller.current;
    if (!row || !el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [valueRow, variableHint]);

  // The value tree lives under the prompt: keep the prompt visible and let the tree scroll in the rest.
  useEffect(() => {
    if (valueRow < 0) return;
    const el = scroller.current;
    if (!el) return;
    const update = () => {
      const promptHeight = evalRef.current?.offsetHeight ?? rowHeight;
      setValuePanelMaxHeight(Math.max(96, Math.min(360, el.clientHeight - promptHeight - 40)));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [valueRow, rowHeight, input]);

  const cwd = useMemo(
    () => runDirectory(session.launch?.cwd ?? session.runConfig?.cwd),
    [session.launch?.cwd, session.runConfig?.cwd],
  );
  const module = session.runConfig?.module;
  const container = containerTarget(session.runConfig);

  // Find (⌘F): search the whole buffer, not just the rendered rows, from the line the search started at.
  // Streamed output is searched only from the last line on.
  const [appendedFind] = useState(() => new AppendedFind(isCut));
  const found = useMemo(
    () => (findOpen ? appendedFind.find(lines ?? NO_LINES, query, findOptions, findAnchor.current) : EMPTY_FIND),
    [appendedFind, findOpen, lines, query, findOptions],
  );
  const activeIndex = found.matches.length ? Math.min(Math.max(activeMatchIndex, 0), found.matches.length - 1) : -1;
  const current = activeIndex >= 0 ? found.matches[activeIndex] : undefined;
  const marksByLine = useMemo(
    () => marksByRow(found.matches, activeIndex, lines ?? [], isCut),
    [found, activeIndex, lines],
  );

  // The line at the top of the viewport: typing searches from there, as IDEA does.
  const topLine = () => {
    const offset = scroller.current?.scrollTop ?? 0;
    const items = virtualizer.getVirtualItems();
    const first = items.find((item) => item.start + item.size > offset) ?? items[0];
    return lineAt(first?.index ?? 0);
  };
  const openFind = () => {
    findAnchor.current = topLine();
    // Opening with selected output searches for it (a single line, like the terminal).
    if (!findOpen) {
      const text = selectedText();
      if (text) setQuery(text);
    }
    scrolledMatch.current = null;
    setFindOpen(true);
    setFollow(false);
    findInput.current?.focus();
    findInput.current?.select();
  };
  const closeFind = () => {
    scrolledMatch.current = null;
    setFindOpen(false);
    scroller.current?.focus();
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
    const from = activeMatchIndex >= 0 && activeMatchIndex < total ? activeMatchIndex : activeIndex;
    setActiveMatchIndex((from + direction + total) % total);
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
      scroller.current?.focus();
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
    setActiveMatchIndex(next >= 0 ? next : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- new output keeps the current match
  }, [findOpen, query, findOptions]);

  // Bring the current match into view.
  useEffect(() => {
    if (!findOpen || !current) return;
    const key = `${current.lineId}:${current.start}`;
    if (scrolledMatch.current === key) return;
    for (const [start, count] of commandFolds) {
      if (current.line >= start && current.line < start + count && collapsed.starts.has(start)) {
        toggleCommand(start);
        return;
      }
    }
    virtualizer.scrollToIndex(rowOf(current.line), { align: "center" });
    scrolledMatch.current = key;
    revealRow.current = rowOf(current.line);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toggleCommand reads the same lines
  }, [findOpen, current, virtualizer, commandFolds, collapsed]);
  // A virtualized row may mount a render after the scroll above; then bring the match on a wide line into view.
  useEffect(() => {
    if (revealRow.current === null) return;
    const mark = scroller.current?.querySelector(`[data-index="${revealRow.current}"] [data-find-current]`);
    if (!mark) return;
    revealRow.current = null;
    revealing.current = true;
    mark.scrollIntoView({ block: "nearest", inline: "nearest" });
    requestAnimationFrame(() => (revealing.current = false));
  });

  const submit = async () => {
    if (program) {
      // Like the Run console: the line as typed, empty or not, goes to the program.
      setPending("");
      try {
        await sendProgramInput(session, `${pending}\n`);
      } catch (err) {
        appendConsole(session.id, "stderr", `${err instanceof Error ? err.message : String(err)}\n`);
      }
      return;
    }
    const e = input.trim();
    if (!e) return;
    pushHistory("console", e);
    history.current = readHistory("console");
    historyPos.current = -1;
    setInput("");
    clearVariableHint();
    appendConsole(session.id, "input", `> ${e}\n`);
    try {
      const v = await evaluate(e, "repl", session);
      appendConsole(session.id, "result", `${v.value}\n`);
    } catch (err) {
      appendConsole(session.id, "stderr", `${err instanceof Error ? err.message : String(err)}\n`);
    }
  };

  /** IDEA's Browse History popup: the expressions typed before, most recent first. */
  const browseHistory = () => {
    const el = evalRef.current;
    const r = el?.getBoundingClientRect();
    const items: MenuItem[] = history.current.length
      ? history.current.slice(0, 30).map((h, i) => ({
          id: String(i),
          verbatim: true,
          label: h.length > 120 ? `${h.slice(0, 120)}…` : h,
          run: () => {
            clearVariableHint();
            setInput(h);
            historyPos.current = i;
            el?.focus();
          },
        }))
      : [{ id: "none", label: "No history", disabled: true }];
    showContextMenu({ x: r?.left ?? 120, y: (r?.top ?? 200) - 4 }, items);
  };

  /** PyCharm's value hint: selecting a variable in the prompt evaluates it after the selection settles. */
  const previewSelectedVariable = (field: HTMLTextAreaElement) => {
    const expression = field.value.slice(field.selectionStart, field.selectionEnd).trim();
    if (
      program ||
      session.status !== "paused" ||
      !isLive(session) ||
      !expression ||
      !VARIABLE_SELECTION.test(expression)
    ) {
      clearVariableHint();
      return;
    }
    hintSeq.current += 1;
    if (hintTimer.current != null) {
      window.clearTimeout(hintTimer.current);
      hintTimer.current = null;
    }
    const seq = hintSeq.current;
    setVariableHint(null);
    if (!field.isConnected) return;
    const stops = session.stops;
    const frame = session.selectedFrame;
    const stillCurrent = () => {
      const current = useDebug.getState().sessions[session.id];
      return (
        hintSeq.current === seq &&
        !!current &&
        current.status === "paused" &&
        isLive(current) &&
        current.stops === stops &&
        current.selectedFrame === frame &&
        field.isConnected &&
        field.value.slice(field.selectionStart, field.selectionEnd).trim() === expression
      );
    };
    hintTimer.current = window.setTimeout(() => {
      hintTimer.current = null;
      void evaluate(expression, "hover", session).then(
        (variable) => {
          if (!stillCurrent()) return;
          setVariableHint({ expression, variable, count: null });
          if (variable.variablesReference <= 0 || session.adapter !== "debugpy") return;
          // debugpy lists a container's true size as a synthetic `len()` child: `{dict: 12}`.
          void call(commands.debugVariables(session.id, variable.variablesReference)).then(
            (children) => {
              if (!stillCurrent()) return;
              const raw = children.find((child) => child.name === "len()")?.value.trim() ?? "";
              if (!/^\d+$/.test(raw)) return;
              setVariableHint((hint) => (hint && hintSeq.current === seq ? { ...hint, count: Number(raw) } : hint));
            },
            () => undefined,
          );
        },
        () => {
          if (stillCurrent()) setVariableHint(null);
        },
      );
    }, VARIABLE_HINT_DELAY);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (isImeKey(e.nativeEvent) || (!program && completion.onKeyDown(e))) return;
    if (e.key === "Enter") {
      // Shift+Enter adds a line to the evaluation prompt. Program input stays single-line.
      if (!program && e.shiftKey) return;
      e.preventDefault();
      void submit();
      return;
    }
    if (program || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    const field = e.currentTarget;
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? start;
    if (start !== end) return;
    const before = field.value.slice(0, start);
    const after = field.value.slice(end);
    // In a multiline expression, arrows stay inside the text until they reach its first or last line.
    if (e.key === "ArrowUp" ? before.includes("\n") : after.includes("\n")) return;
    const h = history.current;
    if (!h.length) return;
    e.preventDefault();
    const pos = Math.max(-1, Math.min(h.length - 1, historyPos.current + (e.key === "ArrowUp" ? 1 : -1)));
    historyPos.current = pos;
    setInput(pos < 0 ? "" : h[pos]!);
    requestAnimationFrame(() => {
      const el = evalRef.current;
      if (!el || program) return;
      el.focus();
      const at = el.value.length;
      el.setSelectionRange(at, at);
    });
  };

  /** Rows are virtualized, so "everything" is a selection of the container, not of the mounted rows. */
  const selectAll = () => {
    if (inner.current) inner.current.ownerDocument.getSelection()?.selectAllChildren(inner.current);
  };
  const allSelected = () => {
    const el = inner.current;
    const s = el?.ownerDocument.getSelection();
    return (
      !!el &&
      !!s &&
      !s.isCollapsed &&
      s.anchorNode === el &&
      s.focusNode === el &&
      s.anchorOffset === 0 &&
      s.focusOffset === el.childNodes.length
    );
  };
  const bufferText = () => (lines ?? []).map((l) => l.text).join("");
  /** The selected text; after Select All the whole buffer, including rows that are not mounted. */
  const selectedOutput = () => {
    if (allSelected()) return bufferText();
    const el = scroller.current;
    const s = el?.ownerDocument.getSelection();
    if (!s || !el || !s.anchorNode || !el.contains(s.anchorNode)) return "";
    const range = s.rangeCount ? s.getRangeAt(0).cloneContents() : null;
    const folded = range?.querySelectorAll<HTMLElement>("[data-command-fold]");
    const collapseButtons = range?.querySelectorAll("[data-command-collapse]");
    if (!range || (!folded?.length && !collapseButtons?.length)) return s.toString();
    for (const button of collapseButtons ?? []) button.remove();
    // A collapsed command line copies as the whole line, as IDEA copies a folded region.
    for (const button of folded ?? []) {
      const start = Number(button.dataset.commandFold);
      const count = commandFolds.get(start) ?? 1;
      const text = (lines ?? [])
        .slice(start, start + count)
        .map((l) => l.text)
        .join("");
      button.replaceWith(text);
    }
    return range.textContent ?? "";
  };
  const selectedText = () => {
    const el = scroller.current;
    const selection = el?.ownerDocument.getSelection();
    if (!el || !selection || !selection.anchorNode || !el.contains(selection.anchorNode)) return "";
    const text = selection.toString();
    return text && !text.includes("\n") ? text.trim() : "";
  };

  const onOutputKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isImeKey(e.nativeEvent)) return;
    if (e.target instanceof Element && e.target.closest("[data-console-value]")) return;
    const editing = e.target === programRef.current || e.target === evalRef.current;
    if (hasPrimaryModifier(e) && !e.altKey && !e.shiftKey) {
      const key = e.key.toLowerCase();
      if (key === "f") {
        e.preventDefault();
        openFind();
        return;
      }
      if (!editing && key === "a") {
        e.preventDefault();
        selectAll();
        return;
      }
    }
    if (editing || copySelectionOnKeyDown(e, selectedOutput)) return;
    if (!program || e.target !== e.currentTarget || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Enter" || e.key.length === 1) {
      e.preventDefault();
      programRef.current?.focus();
      if (e.key === "Enter") void submit();
      else setPending(pending + e.key);
    }
  };

  const lineJson = (line: ConsoleLine) => {
    if (line.category === "system") return null;
    const text = wholeLine(lines ?? NO_LINES, line, (l) => !!l.continues || isCut(l)) ?? "";
    if (line.category === "result") return findResultJson(text);
    // WebKit selects the word under the pointer before the menu opens: without JSON in it, take the line.
    const selection = selectedText();
    return (line.text.includes(selection) && findConsoleJson(selection)) || findConsoleJson(text);
  };

  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    const selection = selectedOutput();
    const row = (e.target as Element).closest?.("[data-index]")?.getAttribute("data-index");
    const clicked = row == null ? undefined : lines?.[lineAt(Number(row))];
    const json = clicked && lineJson(clicked);
    showContextMenu(e, [
      {
        label: "Copy",
        icon: "copy",
        shortcut: formatBinding(hostBinding("Meta+C")),
        disabled: !selection,
        run: () => void copyText(selection, scroller.current?.ownerDocument),
      },
      { label: "Select All", shortcut: formatBinding(hostBinding("Meta+A")), run: selectAll },
      { label: "Copy All", run: () => void copyText(bufferText(), scroller.current?.ownerDocument) },
      { label: "Find…", icon: "search", shortcut: formatBinding(hostBinding("Meta+F")), run: openFind },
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
        label: "Clear All",
        icon: "trash",
        shortcut: shortcutLabel("console.clearAll"),
        run: () => clearConsole(session.id),
      },
    ]);
  };

  return (
    <div className={styles.consoleArea}>
      <div
        className={styles.consoleToolbar}
        role="toolbar"
        aria-orientation="vertical"
        aria-label={tx("Console actions")}
      >
        <IconButton
          icon="search"
          title="Find…"
          shortcut={formatBinding(hostBinding("Meta+F"))}
          pressed={findOpen}
          onClick={() => (findOpen ? closeFind() : openFind())}
        />
        <IconButton icon="scroll-to-end" title="Scroll to End" pressed={follow} onClick={() => setFollow((v) => !v)} />
        <IconButton
          icon="soft-wrap"
          title="Soft-Wrap"
          pressed={softWrap}
          onClick={() => void setConsoleSoftWrap(!softWrap)}
        />
        <IconButton icon="trash" title="Clear Console" onClick={() => clearConsole(session.id)} />
      </div>
      <div className={styles.console}>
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
        {dropped > 0 && <div className={styles.consoleNotice}>{tx`${count} earlier lines were discarded`}</div>}
        <div
          ref={scroller}
          className={clsx(styles.consoleOutput, !softWrap && styles.noWrap)}
          style={{ ...fontStyle, lineHeight: `${rowHeight}px` }}
          onScroll={(e) => {
            const el = e.currentTarget;
            const sideways = el.scrollTop === lastScrollTop.current;
            lastScrollTop.current = el.scrollTop;
            if (programmatic.current || (revealing.current && sideways)) return;
            const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            if (atEnd !== stick.current) setFollow(atEnd);
          }}
          onClick={(e) => {
            if (!interactive || e.defaultPrevented || e.detail > 1 || selectedOutput()) return;
            if (e.target instanceof Element && e.target.closest("[data-console-value]")) return;
            // Only a click on the prompt's row or on blank space goes to the input. A click in the
            // output above leaves it where it is, so it doesn't jump to the end (#10666).
            const row = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-index]") : null;
            if (row && Number(row.dataset.index) !== promptRow) return;
            if (program) programRef.current?.focus({ preventScroll: true });
            else evalRef.current?.focus({ preventScroll: true });
          }}
          onContextMenu={(e) => {
            if (e.target instanceof Element && e.target.closest("[data-console-value]")) return;
            if (e.target !== programRef.current && e.target !== evalRef.current) onContextMenu(e);
          }}
          role="log"
          onKeyDown={onOutputKeyDown}
          aria-label={tx("Debug console")}
          tabIndex={0}
        >
          {!lines?.length && session.launch?.request === "attach" && (
            <T>The attached process may not provide standard output to the debugger.</T>
          )}
          <div
            ref={inner}
            className={styles.consoleInner}
            style={{ height: virtualizer.getTotalSize(), minWidth: softWrap ? undefined : `${columns}ch` }}
          >
            {virtualizer.getVirtualItems().map((item) => {
              if (item.index === valueRow && variableHint) {
                return (
                  <span
                    key={item.key}
                    data-index={item.index}
                    ref={virtualizer.measureElement}
                    className={clsx(styles.out, styles.consoleValueRow)}
                    style={{ transform: `translateY(${item.start}px)` }}
                  >
                    <span ref={valueRowRef} className={styles.consoleValueAnchor}>
                      <ConsoleValueView
                        session={session.id}
                        expression={variableHint.expression}
                        variable={variableHint.variable}
                        count={variableHint.count}
                        maxHeight={valuePanelMaxHeight}
                      />
                    </span>
                  </span>
                );
              }
              const atPrompt = hasPrompt && item.index === promptRow;
              const index = lineAt(item.index);
              // The evaluation prompt has a row of its own; program input can share an unfinished last line.
              const l =
                atPrompt && !shareProgramLine ? EMPTY_LINE : (lines?.[index] ?? (atPrompt ? EMPTY_LINE : undefined));
              if (!l) return null;
              // As in the Run console: a whole-line rule replaces the level colour, and a line the
              // program coloured itself keeps its own colours.
              const folded = collapsed.starts.has(index);
              const expandedCommand = !folded && commandFolds.has(index);
              const commandEnd = collapsed.ends.has(index);
              const ruled = matchConsoleRules(l.text, l.category, consoleRules);
              const pluginLinks = matchConsoleLinks(l.text, l.category, consoleLinks);
              const color = ruled?.line
                ? ruled.line.fg
                : l.spans.some((s) => s.fg)
                  ? undefined
                  : logLineColor(l.text, l.category, logColors);
              const showsLine = !atPrompt || shareProgramLine;
              return (
                <span
                  key={item.key}
                  data-index={item.index}
                  ref={virtualizer.measureElement}
                  className={clsx(styles.out, styles[`cat-${l.category}`], atPrompt && !program && styles.promptRow)}
                  style={{ transform: `translateY(${item.start}px)`, color, background: ruled?.line?.bg }}
                >
                  {showsLine && expandedCommand && (
                    <button
                      type="button"
                      className={styles.commandFoldToggle}
                      title={tx("Collapse folded lines")}
                      aria-label={tx("Collapse folded lines")}
                      aria-expanded={true}
                      onClick={() => toggleCommand(index)}
                    >
                      <Icon name="chevron-down" size={10} />
                    </button>
                  )}
                  {showsLine && folded ? (
                    <>
                      <button
                        type="button"
                        className={styles.commandFold}
                        data-command-fold={index}
                        title={tx("Expand folded lines")}
                        aria-expanded={false}
                        onClick={() => toggleCommand(index)}
                      >
                        {commandLinePlaceholder(l.text)}
                      </button>
                      {"\n"}
                    </>
                  ) : showsLine ? (
                    <DebugLine
                      line={commandEnd ? withoutLineBreak(l) : l}
                      marks={marksByLine.get(index)}
                      rules={ruled}
                      pluginLinks={pluginLinks}
                      length={l.text.length}
                      cwd={cwd}
                      module={module}
                      container={container}
                    />
                  ) : null}
                  {showsLine && commandEnd && (
                    // A long line wraps over many rows and the arrow before it scrolls away: fold it from its end too.
                    <button
                      type="button"
                      className={styles.commandFoldEnd}
                      data-command-collapse=""
                      title={tx("Collapse folded lines")}
                      aria-label={tx("Collapse folded lines")}
                      aria-expanded={true}
                      onClick={() => toggleCommand(collapsed.ends.get(index)!)}
                    >
                      <Icon name="chevron-up" size={10} />
                    </button>
                  )}
                  {showsLine && l.text.endsWith("\n") && commandEnd && "\n"}
                  {atPrompt && program && (
                    <input
                      ref={programRef}
                      className={styles.programInput}
                      style={{ width: `${textColumns(pending, 4) + 2}ch`, maxWidth: "100%" }}
                      value={pending}
                      onChange={(e) => setPending(e.target.value)}
                      onKeyDown={onKeyDown}
                      placeholder={placeholder}
                      aria-label={tx("Debug console input")}
                      spellCheck={false}
                      autoComplete="off"
                    />
                  )}
                  {atPrompt && !program && (
                    <>
                      <span className={styles.prompt} style={fontStyle} aria-hidden>
                        ›
                      </span>
                      <textarea
                        ref={evalRef}
                        className={styles.consolePrompt}
                        rows={1}
                        value={input}
                        placeholder={placeholder}
                        disabled={!isLive(session)}
                        aria-label={tx("Debug console input")}
                        spellCheck={false}
                        autoComplete="off"
                        onFocus={() => setConsoleHistoryBrowser(browseHistory)}
                        onBlur={() => {
                          setConsoleHistoryBrowser(null);
                          completion.close();
                        }}
                        onChange={(e) => {
                          clearVariableHint();
                          setInput(e.target.value);
                          completion.onInput();
                        }}
                        onSelect={(e) => previewSelectedVariable(e.currentTarget)}
                        onKeyDown={onKeyDown}
                      />
                    </>
                  )}
                </span>
              );
            })}
          </div>
        </div>
        {interactive && completion.popup}
      </div>
    </div>
  );
}
