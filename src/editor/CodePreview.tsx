import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import clsx from "clsx";
import {
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
  type Range,
  type Text,
} from "@codemirror/state";
import { Decoration, EditorView, keymap, drawSelection, type DecorationSet } from "@codemirror/view";
import {
  attachDocument,
  codePreviewExtensions,
  editorContributions,
  findPreviewGutters,
  isExternalChange,
  isLibrarySource,
  openCodeLocation,
  type DocumentAttachment,
} from "@/editor/api";
import { offsetToPos, posToOffset } from "@/editor/lsp/positions";
import { editorBaseKeymap } from "@/editor/core/cm/baseKeymap";
import { inGutterMenuArea, previewGutterMenuItems } from "@/editor/core/gutterMenu";
import { findExtension } from "@/editor/core/cm/find";
import { FindPanel, searchAgain, seedFind, type FindTarget } from "@/editor/core/view/FindBar";
import { bindingsFor, isFindStroke, normalizeBinding, registerKeyClaim } from "@/platform/keymap";
import { isVirtualUri } from "@/platform/virtualDocs";
import { isClassFile, isLibraryJavaSource } from "@/platform/classFiles";
import { releasePreview, takePreview } from "./previewDocuments";
import { notifications } from "@/workbench/contributions";
import { showContextMenu, T } from "@/ui";
import { t, tx } from "@/platform/i18n";
import styles from "./CodePreview.module.css";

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
const readOnly = [
  EditorState.readOnly.of(true),
  EditorView.editable.of(false),
  EditorState.changeFilter.of(isExternalChange),
];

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

const isActionStroke = (stroke: string, actionId: string) =>
  bindingsFor(actionId).some((b) => normalizeBinding(b) === stroke);

/**
 * A secondary editor of `path`, sharing the document and its save pipeline,
 * scrolled to `line`, with the matches of `highlights` marked; the editor's
 * look via `codePreviewExtensions`. Read-only documents stay selectable.
 *
 * `findScope`: where ⌘F / Ctrl+F (Find) searches the previewed file, besides the preview itself (the
 * results list beside it), as WebStorm's Find in Files preview does.
 */
export function CodePreview({
  path,
  line,
  col,
  highlights,
  locate,
  version = 0,
  gutter,
  source,
  findScope,
}: {
  path: string | null;
  line: number;
  col?: number;
  highlights: readonly PreviewHighlight[];
  /** Where `line` and `highlights` are by now: the file can have been edited since they were found. */
  locate?: () => { line: number; col?: number; highlights: readonly PreviewHighlight[] };
  version?: number;
  gutter?: (path: string) => Extension;
  source?: "dialog" | "toolWindow" | "usages";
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
        if (
          source === "usages" &&
          path &&
          target === viewRef.current.contentDOM &&
          isActionStroke(stroke, "view.jumpToSource")
        ) {
          const { doc, selection } = viewRef.current.state;
          void openCodeLocation(path, offsetToPos(doc, selection.main.head));
        } else if (isFindStroke(stroke)) findKeys.current.openFind();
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
    [findTarget, findScope, source, path],
  );
  const [loaded, setLoaded] = useState<{ path: string; version: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef<NonNullable<typeof locate>>(() => ({ line, col, highlights }));
  useLayoutEffect(() => {
    latest.current = locate ?? (() => ({ line, col, highlights }));
  });

  useEffect(() => {
    if (!path) return;
    // A reference can point outside the project before navigation has marked the file as a library.
    const library =
      source === "usages" &&
      (isLibrarySource({ path }) || isVirtualUri(path) || isClassFile(path) || isLibraryJavaSource(path));
    const release = (att: DocumentAttachment) => (library ? att.release() : releasePreview(att));
    let alive = true;
    let view: EditorView | null = null;
    let attachment: DocumentAttachment | null = null;
    const timer = setTimeout(async () => {
      try {
        const held = library ? undefined : takePreview(path);
        attachment =
          held ??
          (await attachDocument(path, {
            sharedHistory: !library,
            preserveTabHistory: source === "usages" && !library,
          }));
        if (!alive) {
          attachment.release();
          return;
        }
        const att = attachment;
        const extensions = await codePreviewExtensions(path, !library && !att.readOnly);
        if (!alive) {
          release(att);
          return;
        }
        const fail = (error: unknown) =>
          notifications().notify({ level: "error", title: t("app.unsaved.saveFailed"), body: String(error) });
        // A dirty attachment can outlive the pane. Bind its listeners to this instance on every mount.
        const contributed: Extension[] = [
          extensions,
          library || att.readOnly ? readOnly : [],
          EditorView.updateListener.of((u) => {
            if (u.docChanged || u.selectionSet) findWatchers.current.forEach((fn) => fn(u));
          }),
        ];
        if (source) contributed.push(findPreviewGutters());
        if (gutter) contributed.push(gutter(path));
        if (source === "dialog" || source === "usages") {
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
                findPreviewContributions.of(contributed),
                previewMarks,
                findExtension(),
                att.extension,
                drawSelection(),
                library
                  ? []
                  : keymap.of([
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
                    ]),
                keymap.of(editorBaseKeymap.filter((binding) => binding.key !== "Escape")),
              ],
            }),
          dispatchTransactions: (transactions, editor) => att.dispatchTransactions(transactions, editor),
        });
        viewRef.current = view;
        setViewGen((g) => g + 1);
        setLoaded({ path, version });
        setError(null);
      } catch (error) {
        if (attachment) release(attachment);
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
        if (attachment) release(attachment);
      }
    };
  }, [path, version, gutter, source]);

  const current = !!path && loaded?.path === path && loaded.version === version;
  // A new file or line scrolls to the line; new highlights alone only repaint.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || !current) return;
    const { line, col, highlights } = latest.current();
    const doc = view.state.doc;
    const effects: StateEffect<unknown>[] = [setPreviewMarks.of(previewDecorations(doc, line, highlights))];
    const pos = posToOffset(doc, { line, col: col ?? 0 });
    if (line >= 0 && line < doc.lines) {
      effects.push(EditorView.scrollIntoView(pos, { y: "center" }));
    }
    view.dispatch({ effects, selection: col == null ? undefined : { anchor: pos } });
    if (source !== "usages" || typeof ResizeObserver === "undefined") return;
    // The split can stack and the font can resize after the first scroll. Yield to manual navigation.
    const observer = new ResizeObserver(() => {
      view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head, { y: "center" }) });
    });
    observer.observe(view.scrollDOM);
    observer.observe(view.contentDOM);
    const stop = () => observer.disconnect();
    const events = ["wheel", "pointerdown", "keydown"];
    for (const event of events) view.dom.addEventListener(event, stop, true);
    return () => {
      stop();
      for (const event of events) view.dom.removeEventListener(event, stop, true);
    };
  }, [current, loaded, line, col, source]);
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !current) return;
    const now = latest.current();
    view.dispatch({ effects: setPreviewMarks.of(previewDecorations(view.state.doc, now.line, now.highlights)) });
  }, [current, highlights]);

  const empty = source === "usages" ? <T>Select an item to preview</T> : <T>Select a result to preview</T>;
  const placeholder = !path ? empty : error && !current ? error : null;
  return (
    <div
      ref={rootRef}
      className={clsx(styles.preview, find && current && styles.previewFinding)}
      role="region"
      aria-label={tx("Preview")}
      onContextMenu={(event) => {
        const view = viewRef.current;
        if (!source || !path || !view || event.defaultPrevented || !inGutterMenuArea(event.target)) return;
        event.preventDefault();
        const block = view.lineBlockAtHeight(event.clientY - view.documentTop);
        showContextMenu(event, previewGutterMenuItems(path, view, view.state.doc.lineAt(block.from).number - 1));
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") event.stopPropagation();
        const view = viewRef.current;
        if (!source || !path || !view || event.defaultPrevented || event.target !== view.contentDOM) return;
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
