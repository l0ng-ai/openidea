import { useLayoutEffect, useRef, type ComponentProps, type ReactNode } from "react";
import clsx from "clsx";
import { CodePreview as EditorPreview } from "@/editor/CodePreview";
import { tokenSpans, useLineTokens, type LineSource } from "@/editor/lineTokens";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import type { SearchQuery } from "@/platform/ipc";
import { previewReplacement } from "./session";
import type { PreviewLine } from "./replaceFlow";
import styles from "./parts.module.css";
import { bookmarkGutter } from "../bookmarks/gutter";

export { previewDecorations, type PreviewHighlight } from "@/editor/CodePreview";

/**
 * A result line with matches highlighted; in replace mode shows `old → new`
 * inline. With `source`, syntax-coloured with the whole file as context.
 */
export function MatchText({
  text,
  ranges,
  replacement,
  query,
  preserveCase = false,
  source,
}: {
  text: string;
  ranges: ReadonlyArray<readonly [number, number]>;
  replacement?: string | null;
  query?: Pick<SearchQuery, "pattern" | "isRegex" | "caseSensitive"> | null;
  preserveCase?: boolean;
  source?: LineSource;
}) {
  const tokens = useLineTokens(source, text);
  const parts: ReactNode[] = [];
  let pos = 0;
  ranges.forEach(([s, e], i) => {
    if (s < pos) return;
    if (s > pos) parts.push(...tokenSpans(text, pos, s, tokens, `g${i}:`));
    const matched = text.slice(s, e);
    if (replacement != null && query) {
      parts.push(
        <del key={`d:${s}:${e}`} className={styles.removed}>
          {matched}
        </del>,
        <ins key={`i:${s}:${e}`} className={styles.inserted}>
          {previewReplacement(matched, query, replacement, preserveCase)}
        </ins>,
      );
    } else {
      parts.push(
        <mark key={`m:${s}:${e}`} className={styles.match}>
          {tokenSpans(text, s, e, tokens, "")}
        </mark>,
      );
    }
    pos = e;
  });
  if (pos < text.length) parts.push(...tokenSpans(text, pos, text.length, tokens, "end:"));
  return <span className={clsx(styles.text, styles.code)}>{parts}</span>;
}

const WINDOW = 300;

const bookmarks = (path: string) =>
  bookmarkGutter(path, (line) => void executeAction("navigate.toggleBookmark", { path, line }));

export function CodePreview({
  showBookmarkGutter,
  findInFiles,
  ...props
}: ComponentProps<typeof EditorPreview> & { showBookmarkGutter?: boolean; findInFiles?: "dialog" | "toolWindow" }) {
  return <EditorPreview {...props} source={findInFiles} gutter={showBookmarkGutter ? bookmarks : undefined} />;
}

/** Replace › Preview: unified line diff of the replacement around `line`. */
export function ReplaceDiffPreview({ lines, line }: { lines: readonly PreviewLine[] | null; line: number }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = scrollRef.current;
    const el = box?.querySelector<HTMLElement>("[data-focus]");
    if (box && el) box.scrollTop = el.offsetTop - box.clientHeight / 2 + el.offsetHeight / 2;
  }, [lines, line]);
  if (!lines) return <div className={styles.preview} />;
  const focus = lines.findIndex((l) => l.kind !== "same" && (l.kind === "del" ? l.line >= line : true));
  const from = Math.max(0, focus - WINDOW);
  const shown = lines.slice(from, Math.max(focus, 0) + WINDOW);
  return (
    <div ref={scrollRef} className={styles.preview} role="region" aria-label={tx("Replace preview")}>
      <pre className={styles.pre}>
        {shown.map((l, i) => (
          <div
            // oxlint-disable-next-line react/no-array-index-key -- diff lines repeat; position in the window is the identity
            key={from + i}
            data-focus={from + i === focus ? "" : undefined}
            data-kind={l.kind}
            className={clsx(
              styles.codeLine,
              l.kind === "del" && styles.lineDeleted,
              l.kind === "add" && styles.lineAdded,
            )}
          >
            <span className={styles.gutter}>{l.line + 1}</span>
            <span className={styles.sign}>{l.kind === "del" ? "-" : l.kind === "add" ? "+" : " "}</span>
            <span className={styles.code}>{l.text || " "}</span>
          </div>
        ))}
      </pre>
    </div>
  );
}
