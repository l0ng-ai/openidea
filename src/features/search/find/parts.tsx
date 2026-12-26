import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import clsx from "clsx";
import { Compartment, EditorState, Prec, StateEffect, StateField, type Range, type Text } from "@codemirror/state";
import { Decoration, EditorView, keymap, drawSelection, type DecorationSet } from "@codemirror/view";
import {
  attachDocument,
  codePreviewExtensions,
  editorContributions,
  findPreviewGutters,
  type DocumentAttachment,
} from "@/editor/api";
import { editorBaseKeymap } from "@/editor/core/cm/baseKeymap";
import { inGutterMenuArea, previewGutterMenuItems } from "@/editor/core/gutterMenu";
import { findExtension } from "@/editor/core/cm/find";
import { FindPanel, searchAgain, seedFind, type FindTarget } from "@/editor/core/view/FindBar";
import { bindingsFor, isFindStroke, normalizeBinding, registerKeyClaim } from "@/platform/keymap";
import { tokenSpans, useLineTokens, type LineSource } from "@/editor/lineTokens";
import { executeAction } from "@/platform/actions";
import type { SearchQuery } from "@/platform/ipc";
import { previewReplacement } from "./session";
import { releasePreview, takePreview } from "./preview";
import { notifications } from "@/workbench/contributions";
import type { PreviewLine } from "./replaceFlow";
import styles from "./parts.module.css";
import { showContextMenu, T } from "@/ui";
import { t, tx } from "@/platform/i18n";
import { bookmarkGutter } from "../bookmarks/gutter";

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
const findPreviewContributions = new Compartment();

export interface PreviewHighlight {
  line: number;
  /** Columns in the real line. */
  ranges: ReadonlyArray<readonly [number, number]>;
}

const setPreviewMarks = StateEffect.define<DecorationSet>();
const previewMarks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (value, tr) => {
    for (const e of tr.effects) if (e.is(setPreviewMarks)) return e.value;
    return value.map(tr.changes);
  },
  // Above the syntax highlighter (`Prec.high`), so a match nests inside its token span as find
  // matches do in an editor tab.
  provide: (f) => Prec.highest(EditorView.decorations.from(f)),
});
/** IDEA's SEARCH_RESULT_ATTRIBUTES: a background only, so the syntax colours stay (#2858). */
const matchMark = Decoration.mark({ class: "cm-openidea-searchResult" });
const currentLineMark = Decoration.line({ class: "cm-activeLine" });
const readOnly = [EditorState.readOnly.of(true), EditorView.editable.of(false)];

/** Match and current-line decorations for `highlights` (0-based lines, UTF-16 columns). */
export function previewDecorations(doc: Text, line: number, highlights: readonly PreviewHighlight[]): DecorationSet {
  const out: Array<Range<Decoration>> = [];
  if (line >= 0 && line < doc.lines) out.push(currentLineMark.range(doc.line(line + 1).from));
  for (const h of highlights) {
    if (h.line < 0 || h.line >= doc.lines) continue;
    const l = doc.line(h.line + 1);
    for (const [a, b] of h.ranges) {
      const from = l.from + Math.min(a, l.length);
      const to = l.from + Math.min(b, l.length);
      if (to > from) out.push(matchMark.range(from, to));
    }
  }
  return Decoration.set(out, true);
}

/**
 * A secondary editor of `path`, sharing the document and its save pipeline,
 * scrolled to `line`, with the matches of `highlights` marked; the editor's
 * look via `codePreviewExtensions`. Read-only documents stay selectable.
 */
const isActionStroke = (stroke: string, actionId: string) =>
  bindingsFor(actionId).some((b) => normalizeBinding(b) === stroke);

/**
 * `findScope`: where ⌘F / Ctrl+F (Find) searches the previewed file, besides the preview itself (the
 * results list beside it), as WebStorm's Find in Files preview does.
 */
export function CodePreview({
  path,
  line,
  highlights,
  locate,
  version = 0,
  showBookmarkGutter = false,
  findInFiles,
  findScope,
}: {
  path: string | null;
  line: number;
  highlights: readonly PreviewHighlight[];
  /** Where `line` and `highlights` are by now: the file can have been edited since they were found. */
  locate?: () => { line: number; highlights: readonly PreviewHighlight[] };
  version?: number;
  showBookmarkGutter?: boolean;
  findInFiles?: "dialog" | "toolWindow";
  findScope?: RefObject<HTMLElement | null>;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [find, setFind] = useState<{ seq: number } | null>(null);
  const [viewGen, setViewGen] = useState(0);
  const findOpenRef = useRef(false);
  const findWatchers = useRef(new Set<(u: { docChanged: boolean; selectionSet: boolean }) => void>());
  const findId = useId();
  const findTarget = useMemo<FindTarget>(
    () => ({
      id: `findPreview:${findId}`,
      view: () => viewRef.current,
      watch(fn) {
        findWatchers.current.add(fn);
        return () => void findWatchers.current.delete(fn);
      },
      isOpen: () => findOpenRef.current,
    }),
    [findId],
  );
  const openFind = () => {
    if (!viewRef.current) return;
    findOpenRef.current = true;
    seedFind(findTarget, false);
    setFind((f) => ({ seq: (f?.seq ?? 0) + 1 }));
  };
  const closeFind = () => {
    findOpenRef.current = false;
    setFind(null);
    viewRef.current?.focus();
  };
  const findKeys = useRef({ openFind, closeFind });
  useLayoutEffect(() => {
    findKeys.current = { openFind, closeFind };
  });
  useEffect(
    () =>
      registerKeyClaim((e, stroke) => {
        const target = e.target as Node | null;
        const inPreview = !!target && !!rootRef.current?.contains(target);
        if (!stroke || !viewRef.current || !(inPreview || (target && findScope?.current?.contains(target))))
          return false;
        let handled = true;
        if (isFindStroke(stroke)) findKeys.current.openFind();
        else if (findOpenRef.current && isActionStroke(stroke, "find.next")) searchAgain(findTarget, true);
        else if (findOpenRef.current && isActionStroke(stroke, "find.previous")) searchAgain(findTarget, false);
        else if (findOpenRef.current && inPreview && stroke === "Escape") findKeys.current.closeFind();
        else handled = false;
        if (handled) {
          e.preventDefault();
          e.stopPropagation();
        }
        return handled;
      }),
    [findTarget, findScope],
  );
  const [loaded, setLoaded] = useState<{ path: string; version: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(() => ({ line, highlights }));
  useLayoutEffect(() => {
    latest.current = locate ?? (() => ({ line, highlights }));
  });

  useEffect(() => {
    if (!path) return;
    let alive = true;
    let view: EditorView | null = null;
    let attachment: DocumentAttachment | null = null;
    const timer = setTimeout(async () => {
      try {
        const held = takePreview(path);
        attachment = held ?? (await attachDocument(path, { sharedHistory: true }));
        if (!alive) {
          attachment.release();
          return;
        }
        const att = attachment;
        const extensions = await codePreviewExtensions(path, !att.readOnly);
        if (!alive) {
          releasePreview(att);
          return;
        }
        const fail = (error: unknown) =>
          notifications().notify({ level: "error", title: t("app.unsaved.saveFailed"), body: String(error) });
        const contributed = findInFiles ? [findPreviewGutters()] : [];
        if (findInFiles === "dialog") {
          for (const c of editorContributions()) {
            if (c.findPreviewExtensions) contributed.push(c.findPreviewExtensions(att.context()));
          }
        }
        const saved = att.editorState();
        view = new EditorView({
          parent: hostRef.current!,
          state:
            saved?.update({ effects: findPreviewContributions.reconfigure(contributed) }).state ??
            EditorState.create({
              doc: att.text(),
              extensions: [
                extensions,
                findPreviewContributions.of(contributed),
                ...(showBookmarkGutter
                  ? [
                      bookmarkGutter(
                        path,
                        (bookmarkLine) => void executeAction("navigate.toggleBookmark", { path, line: bookmarkLine }),
                      ),
                    ]
                  : []),
                previewMarks,
                findExtension(),
                EditorView.updateListener.of((u) => {
                  if (u.docChanged || u.selectionSet) findWatchers.current.forEach((fn) => fn(u));
                }),
                att.extension,
                drawSelection(),
                keymap.of([
                  { key: "Mod-z", run: () => att.undo(), preventDefault: true },
                  { key: "Mod-Shift-z", run: () => att.redo(), preventDefault: true },
                  { key: "Mod-y", run: () => att.redo(), preventDefault: true },
                  {
                    key: "Mod-s",
                    run: () => {
                      void att.save().catch(fail);
                      return true;
                    },
                  },
                  ...editorBaseKeymap.filter((binding) => binding.key !== "Escape"),
                ]),
                att.readOnly ? readOnly : [],
              ],
            }),
          dispatchTransactions: (transactions, editor) => att.dispatchTransactions(transactions, editor),
        });
        viewRef.current = view;
        setViewGen((g) => g + 1);
        setLoaded({ path, version });
        setError(null);
      } catch (error) {
        if (attachment) releasePreview(attachment);
        attachment = null;
        if (alive) setError(String((error as Error)?.message ?? error));
      }
    }, 80);
    return () => {
      alive = false;
      clearTimeout(timer);
      viewRef.current = null;
      if (view) {
        view.destroy();
        if (attachment) releasePreview(attachment);
      }
    };
  }, [path, version, showBookmarkGutter, findInFiles]);

  const current = !!path && loaded?.path === path && loaded.version === version;
  // A new file or line scrolls to the line; new highlights alone only repaint.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !current) return;
    const { line, highlights } = latest.current();
    const doc = view.state.doc;
    const effects: StateEffect<unknown>[] = [setPreviewMarks.of(previewDecorations(doc, line, highlights))];
    if (line >= 0 && line < doc.lines)
      effects.push(EditorView.scrollIntoView(doc.line(line + 1).from, { y: "center" }));
    view.dispatch({ effects });
  }, [current, loaded, line]);
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !current) return;
    const now = latest.current();
    view.dispatch({ effects: setPreviewMarks.of(previewDecorations(view.state.doc, now.line, now.highlights)) });
  }, [current, highlights]);

  const placeholder = !path ? <T>Select a result to preview</T> : error && !current ? error : null;
  return (
    <div
      ref={rootRef}
      className={clsx(styles.preview, find && current && styles.previewFinding)}
      role="region"
      aria-label={tx("Preview")}
      onContextMenu={(event) => {
        const view = viewRef.current;
        if (!findInFiles || !path || !view || event.defaultPrevented || !inGutterMenuArea(event.target)) return;
        event.preventDefault();
        const block = view.lineBlockAtHeight(event.clientY - view.documentTop);
        showContextMenu(event, previewGutterMenuItems(path, view, view.state.doc.lineAt(block.from).number - 1));
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") event.stopPropagation();
        const view = viewRef.current;
        if (!findInFiles || !path || !view || event.defaultPrevented || event.target !== view.contentDOM) return;
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault();
        const { head } = view.state.selection.main;
        const { left, top } = view.scrollDOM.getBoundingClientRect();
        showContextMenu(
          { x: left, y: view.coordsAtPos(head)?.bottom ?? top },
          previewGutterMenuItems(path, view, view.state.doc.lineAt(head).number - 1),
          { owner: view.dom },
        );
      }}
    >
      {find && current && (
        <div className={styles.previewFind}>
          <FindPanel target={findTarget} version={viewGen} replace={false} seq={find.seq} onClose={closeFind} />
        </div>
      )}
      <div ref={hostRef} className={clsx(styles.previewEditor, (!current || placeholder) && styles.previewHidden)} />
      {placeholder && <div className={styles.previewEmpty}>{placeholder}</div>}
    </div>
  );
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
