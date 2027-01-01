/** Python Console tool window: output, the input box below it, and the console's variables beside them. */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { useConsoleFont } from "@/platform/consoleFont";
import { useTx } from "@/platform/i18n";
import { registerKeyClaim } from "@/platform/keymap";
import type { OutputLink } from "@/platform/outputLinks";
import { Button, EmptyState, IconButton, pointerRests, Popup, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { spanStyle } from "@/ui/ansi";
import { segmentSpans } from "@/ui/spanSegments";
import { openOutputLink, splitOutputLines, type OutputLine } from "./outputLinks";
import { PythonHighlight } from "./pythonHighlight";
import {
  complete,
  execute,
  restartConsole,
  sendInput,
  startConsole,
  stopConsole,
  useConsole,
  useShowVariables,
} from "./store";
import styles from "./PythonConsole.module.css";

export function ConsoleView() {
  const status = useConsole((s) => s.status);
  const header = useConsole((s) => s.header);
  const variables = useConsole((s) => s.variables);
  const noInterpreter = useConsole((s) => s.noInterpreter);
  const font = useConsoleFont();
  const showVariables = useShowVariables();
  const t = useTx();

  useEffect(() => void startConsole(), []);

  if (noInterpreter && status === "stopped") {
    return (
      <EmptyState
        title="No Python interpreter"
        actions={
          <>
            <Button onClick={() => void executeAction("python.interpreterSettings")}>
              <T>Interpreter Settings…</T>
            </Button>
            <Button onClick={() => void startConsole()}>
              <T>Retry</T>
            </Button>
          </>
        }
      >
        <T>Select an interpreter for this project to use the Python Console.</T>
      </EmptyState>
    );
  }

  const fontStyle = { fontFamily: font.family, fontSize: font.size, lineHeight: `${font.rowHeight}px` };
  return (
    <div className={styles.view}>
      <div className={styles.toolbar}>
        <IconButton icon="rerun" title="Restart Console" size="small" onClick={restartConsole} />
        <IconButton
          icon="stop"
          title="Stop Console"
          size="small"
          disabled={status === "stopped"}
          onClick={stopConsole}
        />
        <IconButton icon="trash" title="Clear" action="python.console.clear" size="small" />
        <IconButton
          icon="variable"
          title="Show Variables"
          action="python.console.showVariables"
          size="small"
          pressed={showVariables}
        />
        <span className={styles.header}>{header ?? (status === "starting" ? <T>Starting…</T> : null)}</span>
      </div>
      <SplitGroup
        orientation="horizontal"
        id="python-console-split"
        storageKey={showVariables ? "openidea.pythonConsole.split" : undefined}
      >
        <SplitPanel id="console" minSize={200} className={styles.main}>
          <ConsoleOutput />
          <ConsoleInput style={fontStyle} busy={status === "busy"} />
        </SplitPanel>
        {showVariables && (
          <>
            <SplitHandle />
            <SplitPanel id="variables" minSize={140} defaultSize="30%" className={styles.variables}>
              {variables.length ? (
                <div role="list" aria-label={t("Console variables")} className={styles.varList}>
                  {variables.map((v) => (
                    <div role="listitem" key={v.name} className={styles.varRow} title={v.value}>
                      <span className={styles.varName}>{v.name}</span>
                      <span className={styles.varType}>{v.type}</span>
                      <span className={styles.varValue}>{v.value}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <EmptyState title="No variables" />
              )}
            </SplitPanel>
          </>
        )}
      </SplitGroup>
    </div>
  );
}

/** Output subscribes on its own, so status, history, and variables do not repaint the log. */
const ConsoleOutput = memo(function ConsoleOutput() {
  const output = useConsole((s) => s.output);
  const font = useConsoleFont();
  const t = useTx();
  const outputRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = outputRef.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [output]);
  const fontStyle = { fontFamily: font.family, fontSize: font.size, lineHeight: `${font.rowHeight}px` };
  const lines = useMemo(() => splitOutputLines(output), [output]);
  return (
    <div
      ref={outputRef}
      className={styles.output}
      style={fontStyle}
      role="log"
      aria-label={t("Python Console output")}
      tabIndex={0}
      onScroll={(e) => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
      }}
    >
      {lines.map((line, i) => (
        // oxlint-disable-next-line react/no-array-index-key -- output lines repeat; position is the identity
        <OutputLineView key={i} line={line} onActivate={activate} />
      ))}
    </div>
  );
});

function activate(e: MouseEvent<HTMLAnchorElement>, link: OutputLink) {
  e.preventDefault();
  if (e.currentTarget.ownerDocument.getSelection()?.toString()) return;
  openOutputLink(link);
}

const OutputLineView = memo(function OutputLineView({
  line,
  onActivate,
}: {
  line: OutputLine;
  onActivate: (e: MouseEvent<HTMLAnchorElement>, link: OutputLink) => void;
}) {
  const segments = segmentSpans<OutputLink>(line.spans, line.links);
  return (
    <>
      {segments.map((seg, i) =>
        seg.link ? (
          <a
            // oxlint-disable-next-line react/no-array-index-key -- segments repeat; position is the identity
            key={i}
            href={seg.link.kind === "url" ? seg.link.url : undefined}
            className={styles.link}
            style={spanStyle(seg.style)}
            onClick={(e) => onActivate(e, seg.link!)}
            role="link"
            tabIndex={-1}
          >
            {seg.text}
          </a>
        ) : (
          // oxlint-disable-next-line react/no-array-index-key -- segments repeat; position is the identity
          <span key={i} style={spanStyle(seg.style)}>
            {seg.text}
          </span>
        ),
      )}
      {line.newline ? "\n" : null}
    </>
  );
});

type CompletionList = { start: number; end: number; items: string[]; index: number };

/**
 * Enter runs the input (or, while code runs, answers its `input()`); Shift+Enter adds a line;
 * ↑/↓ recall; Tab / Ctrl+Space complete from the console's namespace.
 */
function ConsoleInput({ style, busy }: { style: React.CSSProperties; busy: boolean }) {
  const [text, setText] = useState("");
  const [completions, setCompletions] = useState<CompletionList | null>(null);
  const [field, setField] = useState<HTMLTextAreaElement | null>(null);
  const browse = useRef<number | null>(null);
  const layer = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const seq = useRef(0);
  const t = useTx();

  const closeCompletions = () => {
    seq.current++;
    setCompletions(null);
  };

  // Ctrl+Space in the box asks the console for completions, not the keymap for an editor's.
  useEffect(() => {
    if (!field) return;
    return registerKeyClaim((e, stroke) => stroke === "Ctrl+Space" && e.target === field);
  }, [field]);
  // Code started from elsewhere (Execute Selection, Run File) closes an open list: the namespace will change.
  useEffect(
    () =>
      useConsole.subscribe((state, previous) => {
        if (state.status !== "busy" || previous.status === "busy") return;
        seq.current++;
        setCompletions(null);
      }),
    [],
  );
  useLayoutEffect(() => {
    const at = pendingCaret.current;
    if (at === null || !field) return;
    pendingCaret.current = null;
    field.focus();
    field.setSelectionRange(at, at);
  }, [text, field]);
  // Keep the highlight layer at the textarea's content width (a scrollbar narrows it) and scroll offset;
  // recalling a command or accepting a completion changes the text without a scroll event.
  useLayoutEffect(() => {
    const el = layer.current;
    if (!field || !el) return;
    const sync = () => {
      const gutter = field.offsetWidth - field.clientWidth;
      el.style.width = gutter ? `calc(100% - ${gutter}px)` : "100%";
      el.scrollTop = field.scrollTop;
      el.scrollLeft = field.scrollLeft;
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(field);
    return () => observer.disconnect();
  }, [text, field]);
  useEffect(() => {
    if (!completions) return;
    list.current?.children[completions.index]?.scrollIntoView({ block: "nearest" });
  }, [completions]);

  const requestCompletions = (el: HTMLTextAreaElement) => {
    const code = el.value;
    const cursor = el.selectionStart ?? code.length;
    const mine = ++seq.current;
    void complete(code, cursor).then((result) => {
      if (mine !== seq.current) return;
      if (!result.items.length) {
        setCompletions(null);
        return;
      }
      setCompletions({ start: result.start, end: cursor, items: result.items, index: 0 });
    });
  };

  const acceptCompletion = (index: number) => {
    const current = completions;
    const el = field;
    const item = current?.items[index];
    if (!current || !el || item === undefined) {
      closeCompletions();
      return;
    }
    const code = el.value;
    const next = code.slice(0, current.start) + item + code.slice(current.end);
    const caret = current.start + item.length;
    seq.current++;
    setCompletions(null);
    browse.current = null;
    if (next === code) {
      setText(next);
      el.focus();
      el.setSelectionRange(caret, caret);
    } else {
      pendingCaret.current = caret;
      setText(next);
    }
  };

  return (
    <>
      <div className={styles.inputWrap}>
        <div ref={layer} className={styles.inputLayer} style={style} aria-hidden="true">
          <PythonHighlight text={text} />
        </div>
        <textarea
          ref={setField}
          className={clsx(styles.input, text && styles.inputHighlighted)}
          style={style}
          rows={Math.min(8, text.split("\n").length)}
          value={text}
          spellCheck={false}
          aria-label={t(busy ? "Input for the running code" : "Python Console input")}
          placeholder={busy ? t("Input for the running code") : ">>>"}
          onScroll={(e) => {
            const el = layer.current;
            if (!el) return;
            el.scrollTop = e.currentTarget.scrollTop;
            el.scrollLeft = e.currentTarget.scrollLeft;
          }}
          onChange={(e) => {
            browse.current = null;
            seq.current++;
            setCompletions(null);
            setText(e.target.value);
          }}
          onKeyDown={(e) => {
            const el = e.currentTarget;
            const composing = e.nativeEvent.isComposing;
            const plain = !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
            if (!composing && !busy && e.key === " " && e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
              e.preventDefault();
              requestCompletions(el);
              return;
            }
            if (completions && !composing) {
              if ((e.key === "ArrowDown" || e.key === "ArrowUp") && plain) {
                e.preventDefault();
                const step = e.key === "ArrowDown" ? 1 : -1;
                setCompletions((current) =>
                  current
                    ? { ...current, index: (current.index + step + current.items.length) % current.items.length }
                    : null,
                );
                return;
              }
              if ((e.key === "Enter" || e.key === "Tab") && plain) {
                e.preventDefault();
                acceptCompletion(completions.index);
                return;
              }
              if (e.key === "Tab") {
                closeCompletions();
                return;
              }
              if (e.key === "Enter" && e.shiftKey) {
                closeCompletions();
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeCompletions();
                return;
              }
              if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
                closeCompletions();
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !composing) {
              e.preventDefault();
              closeCompletions();
              if (busy) sendInput(text);
              else execute(text);
              browse.current = null;
              setText("");
              return;
            }
            if (e.key === "Tab" && plain && !busy && !composing) {
              const caret = el.selectionStart ?? el.value.length;
              if (el.value.slice(0, caret).trim()) {
                e.preventDefault();
                requestCompletions(el);
                return;
              }
            }
            const { history } = useConsole.getState();
            const up = e.key === "ArrowUp" && !el.value.slice(0, el.selectionStart).includes("\n");
            const down = e.key === "ArrowDown" && !el.value.slice(el.selectionEnd).includes("\n");
            if ((!up && !down) || !history.length || busy) return;
            e.preventDefault();
            const at = browse.current ?? history.length;
            const next = Math.max(0, Math.min(history.length, at + (up ? -1 : 1)));
            browse.current = next;
            setText(history[next] ?? "");
          }}
        />
      </div>
      {completions && !busy && (
        <Popup
          open
          anchor={field}
          placement="top-start"
          autoFocus={false}
          restoreFocus={false}
          onClose={closeCompletions}
          className={styles.completionPopup}
        >
          <div ref={list} className={styles.completionList} role="listbox" aria-label={t("Completions")}>
            {completions.items.map((item, i) => (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- completions can repeat; position is the identity
                key={i}
                role="option"
                aria-selected={i === completions.index}
                className={clsx(styles.completionItem, i === completions.index && styles.completionActive)}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={(e) =>
                  i !== completions.index &&
                  !pointerRests(e) &&
                  setCompletions((current) => (current ? { ...current, index: i } : null))
                }
                onClick={() => acceptCompletion(i)}
              >
                <span className={styles.completionLabel}>{item}</span>
              </div>
            ))}
          </div>
        </Popup>
      )}
    </>
  );
}
