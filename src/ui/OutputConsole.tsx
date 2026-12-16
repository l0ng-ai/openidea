import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { WidestColumns } from "@/platform/consoleColumns";
import { useConsoleFont } from "@/platform/consoleFont";
import { hasPrimaryModifier } from "@/platform/keymap";
import { PopupDocument } from "./popupDocument";
import { copySelectionOnKeyDown } from "./selectableText";
import { useConsoleVirtualizer } from "./useConsoleVirtualizer";
import styles from "./OutputConsole.module.css";

interface OutputConsoleProps<T extends { text: string }> {
  lines: readonly T[];
  label: string;
  renderLine?: (line: T) => ReactNode;
  lineClassName?: (line: T) => string | undefined;
}

/** Virtualized output with the Build console's font, tail following and native copy support. */
export function OutputConsole<T extends { text: string }>({
  lines,
  label,
  renderLine,
  lineClassName,
}: OutputConsoleProps<T>) {
  const font = useConsoleFont();
  const { rowHeight } = font;
  const ref = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  // A detached tool window moves the mounted output into its own document.
  const ownerDoc = useContext(PopupDocument) ?? document;
  const stick = useRef(true);
  const [widest] = useState(() => new WidestColumns());
  const columns = useMemo(() => widest.measure(lines), [widest, lines]);
  const virtualizer = useConsoleVirtualizer({
    following: () => stick.current,
    count: lines.length,
    getScrollElement: () => ref.current,
    estimateSize: () => rowHeight,
    overscan: 20,
  });
  useLayoutEffect(() => {
    virtualizer.measure();
  }, [rowHeight, virtualizer]);
  useEffect(() => {
    if (stick.current && lines.length) virtualizer.scrollToIndex(lines.length - 1, { align: "end" });
  }, [lines.length, rowHeight, virtualizer]);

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
  const allText = () => lines.map((l) => l.text).join("\n");
  // macOS routes Cmd+A through the native Edit menu (no keydown reaches the webview); Select All
  // asks the body with `selectstart` first, so with the output focused, select the output instead.
  useEffect(() => {
    const onSelectStart = (e: Event) => {
      const el = ref.current;
      if (e.target !== ownerDoc.body || !el || !el.contains(ownerDoc.activeElement)) return;
      e.preventDefault();
      const inner = innerRef.current;
      if (inner) ownerDoc.getSelection()?.selectAllChildren(inner);
    };
    ownerDoc.addEventListener("selectstart", onSelectStart, true);
    return () => ownerDoc.removeEventListener("selectstart", onSelectStart, true);
  }, [ownerDoc]);

  return (
    <div
      ref={ref}
      className={styles.console}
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
      aria-label={label}
      style={{ fontFamily: font.family, fontSize: font.size, fontWeight: font.weight, lineHeight: `${rowHeight}px` }}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < rowHeight * 2;
      }}
    >
      <div
        ref={innerRef}
        className={styles.consoleInner}
        style={{ height: virtualizer.getTotalSize(), minWidth: `calc(${columns}ch + 24px)` }}
      >
        {virtualizer.getVirtualItems().map((v) => {
          const line = lines[v.index]!;
          return (
            <div
              key={v.key}
              className={clsx(styles.line, lineClassName?.(line))}
              style={{ transform: `translateY(${v.start}px)` }}
            >
              {renderLine ? renderLine(line) : line.text}
            </div>
          );
        })}
      </div>
    </div>
  );
}
