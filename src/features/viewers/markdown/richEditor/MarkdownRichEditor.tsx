/**
 * TipTap-powered in-place rich WYSIWYG Markdown editor (`mode === "live"`).
 *
 * Syncs bidirectionally with the tab's backing CodeMirror document so Save,
 * dirty state, external reloads, Git diff, and split-pane editing stay unified.
 * Strictly limited to CommonMark + GFM constructs so every edit writes clean `.md`.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import type { EditorView } from "@codemirror/view";
import clsx from "clsx";
import { editorsFor } from "@/editor/api";
import { WINDOWS_TEXT_CURSOR } from "@/editor/core/cm/theme";
import { imageName, saveImage } from "@/editor/core/cm/markdownImages";
import { usePlatform } from "@/platform/platformInfo";
import { editorPrefs, useEditorPrefs } from "@/platform/editorSettings";
import { call, commands } from "@/platform/ipc";
import { openExternalUrl as openPlatformExternalUrl } from "@/platform/openUrl";
import { useMarkdownPreviewFontSize } from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { wheelZoomStep } from "@/platform/wheelZoom";
import { maybeEditorService, notifications, registerFontZoomSurface, usePaneShown } from "@/workbench/contributions";
import { Scrollbar, hideNativeScrollbar, selectableText } from "@/ui";
import { isMarkdownPath, isMdxPath } from "../../fileKinds";
import { resolveDocsRootDocLink } from "../../previewMedia";
import {
  SELECTION_MATCH_HIGHLIGHT,
  invalidatePreviewIndex,
  selectionMatchesInNode,
  usePreviewHighlights,
} from "../highlight";
import { forwardDraftFocus, publishPreviewTop, type LiveMarkdown, useLiveMarkdown } from "../live";
import { patchSingleCodeBlock, resolveCodeBlockRange } from "../codeBlockRange";
import { trackMarkdownCopy } from "../markdownCopy";
import { MarkdownFontZoomIndicator, useMarkdownFontZoomIndicator } from "../MarkdownFontZoomIndicator";
import { headingLine, resolveLink } from "../render";
import { syncBalancedTableColumns } from "../tableAutoBalance";
import { useTableColumnResize } from "../tableColumnWidths";
import {
  matchSourceBlocks,
  minimalTextDiff,
  parseWithLayout,
  tipTapDocToMarkdown,
  type MarkdownBlockLineRange,
  type SourceLayout,
} from "./markdownCodec";
import { RichEditorHostContext } from "./NodeViews";
import { anchorOfRichScroll, offsetForRichAnchor } from "./richScroll";
import { RichToolbar } from "./RichToolbar";
import { createMarkdownTipTapExtensions } from "./schema";
import styles from "./MarkdownRichEditor.module.css";

interface MarkdownRichEditorProps {
  /** Backing source document path (may be a virtual revision URI). */
  path: string;
  /** Display file path used for resolving relative links and images. */
  filePath: string;
  tabId: string;
  draftView?: EditorView;
}

function openExternalUrl(url: string) {
  void openPlatformExternalUrl(url, { allowHandlers: true }).catch(() => {});
}

function allowedRootsFor(filePath: string): string[] {
  const project = useProject.getState().project;
  if (!project) return [filePath.slice(0, Math.max(0, filePath.lastIndexOf("/"))) || "/"];
  const roots = [project.root];
  if (project.workspace?.projects) {
    for (const member of project.workspace.projects) {
      if (!roots.includes(member)) roots.push(member);
    }
  }
  return roots;
}

async function resolveAnchorLine(path: string, anchor: string): Promise<number | undefined> {
  if (!isMarkdownPath(path, "source")) return undefined;
  const open = editorsFor(path)[0];
  const text = open ? open.view.state.doc.toString() : await call(commands.fsReadText(path)).catch(() => null);
  return (text === null ? null : headingLine(text, anchor)) ?? undefined;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read clipboard image"));
    reader.readAsDataURL(blob);
  });
}

function richEditorSelectionOf(root: HTMLElement): { text: string; range: Range } | null {
  if (typeof window === "undefined") return null;
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  let text = sel.toString();
  const trailing = /^\S+(\s+)$/.exec(text)?.[1];
  if (trailing) text = text.slice(0, -trailing.length);
  if (text.length < 2 || text.length > 200 || text.includes("\n") || !text.trim()) return null;
  return { text, range: range.cloneRange() };
}

/** The nodes as loaded into the editor, with their source if every one of them has it. */
function loadedSource(editor: Editor, layout: SourceLayout | undefined) {
  const nodes = editor.state.doc.children;
  return { editor, nodes, layout: layout?.blocks.length === nodes.length ? layout : undefined };
}

export function MarkdownRichEditor({ path, filePath, tabId, draftView }: MarkdownRichEditorProps) {
  const shown = usePaneShown();
  const highlightSelection = useEditorPrefs().codeEditing.highlightSelection;
  const setPreviewHighlight = usePreviewHighlights();
  const editorPaneRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const proseHostRef = useRef<HTMLDivElement>(null);
  const liveText = useLiveMarkdown((s) => s[path]?.text);
  const fontZoom = useLiveMarkdown((s) => s[path]?.fontZoom ?? 0);
  const fontSize = useMarkdownPreviewFontSize();
  const zoomScale = Number((Math.max(4, fontSize + fontZoom) / fontSize).toFixed(4));
  const { stepZoom, indicator: zoomIndicator } = useMarkdownFontZoomIndicator(
    path,
    scrollRef,
    fontSize,
    fontZoom,
    () => {
      const editable = proseHostRef.current?.querySelector<HTMLElement>("[contenteditable='true']");
      (editable ?? scrollRef.current)?.focus();
    },
  );

  const findBackingEditor = useCallback(() => {
    if (draftView) return { view: draftView, readOnly: false };
    const matches = editorsFor(path);
    const handle = matches.find((ed) => ed.tabId === tabId) ?? matches[0];
    return handle && { view: handle.view, readOnly: handle.ctx.readOnly };
  }, [path, tabId, draftView]);

  const backing = findBackingEditor();
  const readOnly = Boolean(backing?.readOnly || backing?.view.state.readOnly);
  const currentSource = backing ? backing.view.state.doc.toString() : (liveText?.toString() ?? "");

  const lastSyncedRef = useRef<string>(currentSource);
  const trailingNewlineRef = useRef<boolean>(
    (!draftView && currentSource.length === 0) || currentSource.endsWith("\n"),
  );
  const suppressEmitRef = useRef<boolean>(false);
  const readOnlyRef = useRef<boolean>(readOnly);

  const extensions = useMemo(() => createMarkdownTipTapExtensions(), []);
  const [initial] = useState(() => parseWithLayout(currentSource));
  const blockLinesRef = useRef<MarkdownBlockLineRange[]>(initial.lines);
  // The nodes as loaded, with their source: unchanged blocks are written back verbatim (e.g. /my_skill in a
  // draft, or a table in a file) instead of being escaped or reformatted when the user edits a different block.
  const loadedRef = useRef<ReturnType<typeof loadedSource>>(undefined);
  const scrolledTo = useRef<number | null>(null);
  const restoreRetry = useRef<number | null>(null);
  const restoreAnchor = useRef<LiveMarkdown["previewAnchor"]>(undefined);
  const dirtyAnchorRef = useRef(false);

  const syncToBackingEditor = useCallback(
    (nextMarkdown: string) => {
      const handle = findBackingEditor();
      if (!handle || handle.readOnly || handle.view.state.readOnly) return;
      const curDoc = handle.view.state.doc.toString();
      const diff = minimalTextDiff(curDoc, nextMarkdown);
      if (!diff) return;
      lastSyncedRef.current = nextMarkdown;
      handle.view.dispatch({
        changes: diff,
      });
    },
    [findBackingEditor],
  );

  const syncToBackingEditorRef = useRef(syncToBackingEditor);

  const pasteImageBlob = useCallback(
    async (file: File, pmView: import("@tiptap/pm/view").EditorView) => {
      if (readOnlyRef.current) return;
      try {
        const g = editorPrefs(useProject.getState().settings).general;
        const name = imageName(file.name, file.type || "image/png", g.markdownImageNamePattern);
        const data = await blobToBase64(file);
        const mdLink = await saveImage(filePath, g.markdownImageFolder, name, data);
        const match = /^!\[([^\]]*)\]\((.+)\)$/.exec(mdLink);
        const src = match?.[2] ?? "";
        const alt = match?.[1] ?? "";
        const imageType = pmView.state.schema.nodes.markdownImage;
        if (src && imageType && !pmView.isDestroyed) {
          const node = imageType.create({ src, alt, title: null });
          pmView.dispatch(pmView.state.tr.replaceSelectionWith(node).scrollIntoView());
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notifications().notify({ level: "error", title: tx("Could not save image"), body: message });
      }
    },
    [filePath],
  );
  const pasteImageBlobRef = useRef(pasteImageBlob);

  useLayoutEffect(() => {
    readOnlyRef.current = readOnly;
    syncToBackingEditorRef.current = syncToBackingEditor;
    pasteImageBlobRef.current = pasteImageBlob;
  }, [readOnly, syncToBackingEditor, pasteImageBlob]);

  const editor = useEditor(
    {
      extensions,
      content: initial.doc,
      editable: !readOnly,
      editorProps: {
        attributes: {
          class: clsx(styles.prose, selectableText),
          "aria-label": tx("Rich Markdown editor"),
          "aria-readonly": readOnly ? "true" : "false",
          spellcheck: "false",
          // On Windows use the editor's drawn I-beam like the code editor (#14301); the inline
          // cursor beats the class rules, while links and controls keep their own cursors.
          ...(usePlatform.getState().os === "windows" ? { style: `cursor: ${WINDOWS_TEXT_CURSOR}` } : {}),
        },
        handleDOMEvents: {
          // Mod+Click opens the link and leaves the caret alone. ProseMirror would select the whole block, and
          // a caret entering a table shows its toolbar, which moves the link away before the click.
          mousedown(pmView, event) {
            if (event.button !== 0 || !(event.metaKey || event.ctrlKey)) return false;
            if (!(event.target as HTMLElement | null)?.closest("a[href]")) return false;
            event.preventDefault();
            pmView.focus();
            return true;
          },
        },
        handlePaste(pmView, event) {
          if (readOnlyRef.current || draftView) return false;
          const items = event.clipboardData?.items;
          if (!items) return false;
          for (const item of Array.from(items)) {
            if (item.kind === "file" && item.type.startsWith("image/")) {
              const file = item.getAsFile();
              if (file) {
                event.preventDefault();
                void pasteImageBlobRef.current(file, pmView);
                return true;
              }
            }
          }
          return false;
        },
      },
      onUpdate({ editor: ed }) {
        if (suppressEmitRef.current) return;
        const loaded = loadedRef.current;
        const nextBlockLines: MarkdownBlockLineRange[] = [];
        const nextMd = tipTapDocToMarkdown(
          ed.getJSON(),
          trailingNewlineRef.current,
          loaded && {
            layout: loaded.layout,
            matches: matchSourceBlocks(ed.state.doc.children, loaded.nodes),
            draft: Boolean(draftView),
          },
          nextBlockLines,
        );
        blockLinesRef.current = nextBlockLines;
        dirtyAnchorRef.current = true;
        syncToBackingEditorRef.current(nextMd);
        syncTableColsRef.current();
        if (scrollRef.current) syncBalancedTableColumns(scrollRef.current);
      },
    },
    [extensions],
  );

  const {
    handleRef: tableColHandleRef,
    handleProps: tableColHandleProps,
    sync: syncTableCols,
  } = useTableColumnResize(editorPaneRef, scrollRef, filePath, editor);
  const syncTableColsRef = useRef(syncTableCols);
  useLayoutEffect(() => {
    syncTableColsRef.current = syncTableCols;
  }, [syncTableCols]);

  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root || !editor) return;
    syncBalancedTableColumns(root);
    if (!window.ResizeObserver) return;
    let lastWidth = root.clientWidth;
    const observer = new ResizeObserver(() => {
      const nextWidth = root.clientWidth;
      if (nextWidth === lastWidth) return;
      lastWidth = nextWidth;
      syncBalancedTableColumns(root);
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [editor, fontSize, fontZoom]);

  useLayoutEffect(() => {
    if (!editor || loadedRef.current?.editor === editor) return;
    loadedRef.current = loadedSource(editor, initial.layout);
  }, [editor, initial]);

  useEffect(() => {
    if (editor && draftView && shown) return forwardDraftFocus(editor.view.dom, () => editor.view.focus());
  }, [editor, draftView, shown]);

  useEffect(() => {
    if (!editor) return;
    if (editor.isEditable !== !readOnly) {
      editor.setEditable(!readOnly);
    }
    editor.view.dom.setAttribute("aria-readonly", readOnly ? "true" : "false");
  }, [editor, readOnly]);

  // Pull external edits (split pane, agent edits, reload from disk, mode switch) into TipTap.
  useEffect(() => {
    if (!editor) return;
    const handle = findBackingEditor();
    const latest = handle ? handle.view.state.doc.toString() : (liveText?.toString() ?? "");
    if (latest === lastSyncedRef.current) return;
    lastSyncedRef.current = latest;
    trailingNewlineRef.current = latest.length === 0 || latest.endsWith("\n");
    const next = parseWithLayout(latest);
    blockLinesRef.current = next.lines;
    const prevScrollTop = scrollRef.current?.scrollTop;
    suppressEmitRef.current = true;
    try {
      if (!patchSingleCodeBlock(editor, next.doc)) {
        editor.commands.setContent(next.doc, { emitUpdate: false });
      }
      loadedRef.current = loadedSource(editor, next.layout);
      syncTableCols();
      if (scrollRef.current) {
        syncBalancedTableColumns(scrollRef.current);
        if (prevScrollTop !== undefined) scrollRef.current.scrollTop = prevScrollTop;
      }
    } finally {
      suppressEmitRef.current = false;
    }
  }, [editor, liveText, findBackingEditor, syncTableCols]);

  useEffect(() => {
    if (!editor || draftView) return;
    const current = () => {
      const doc = findBackingEditor()?.view.state.doc;
      return doc?.toString() === lastSyncedRef.current ? doc : undefined;
    };
    return trackMarkdownCopy(editor.view.dom, path, current, { editor, lines: blockLinesRef });
  }, [editor, draftView, path, findBackingEditor]);

  const publishCurrentScroll = useCallback(() => {
    const root = scrollRef.current;
    if (!root || !editor || editor.isDestroyed || !shown) return;
    const { top, anchor } = anchorOfRichScroll(root, editor, blockLinesRef.current);
    dirtyAnchorRef.current = false;
    publishPreviewTop(path, top, anchor);
  }, [editor, path, shown]);

  // Share the scroll position with Preview Only across mode switches and remounts.
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !editor) return;
    const interrupt = () => {
      if (restoreAnchor.current) restoreRetry.current = null;
      restoreAnchor.current = undefined;
    };
    const onScroll = () => {
      if (!shown || restoreAnchor.current) return;
      // A clamped restore keeps the saved offset until it is applied in full.
      if (restoreRetry.current !== null && Math.abs(root.scrollTop - (scrolledTo.current ?? -1)) < 1) return;
      scrolledTo.current = null;
      restoreRetry.current = null;
      publishCurrentScroll();
    };
    const surface = root.parentElement?.parentElement ?? root.parentElement ?? root;
    const events = ["wheel", "pointerdown", "touchstart", "keydown"] as const;
    for (const event of events) surface.addEventListener(event, interrupt, { capture: true, passive: true });
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      for (const event of events) surface.removeEventListener(event, interrupt, true);
      root.removeEventListener("scroll", onScroll);
    };
  }, [editor, path, shown, publishCurrentScroll]);

  useLayoutEffect(
    () => () => {
      if (dirtyAnchorRef.current && !restoreAnchor.current && scrollRef.current?.isConnected) {
        publishCurrentScroll();
      }
    },
    [publishCurrentScroll],
  );

  // Restore the saved reading position on mount (e.g. Preview Only -> Live Preview or tab remount).
  useLayoutEffect(() => {
    const root = scrollRef.current;
    restoreAnchor.current = undefined;
    restoreRetry.current = null;
    scrolledTo.current = null;
    if (!root || !editor || !shown) return;
    const state = useLiveMarkdown.getState()[path];
    const saved = state?.previewTop ?? 0;
    const anchor = saved > 0 ? state?.previewAnchor : undefined;
    restoreAnchor.current = anchor;
    if (saved <= 0) return;
    const target = anchor ? (offsetForRichAnchor(root, editor, blockLinesRef.current, anchor) ?? saved) : saved;
    root.scrollTop = target;
    scrolledTo.current = root.scrollTop;
    restoreRetry.current = root.scrollTop < target ? target : null;
  }, [editor, path, shown]);

  // Keep the restored block anchored while NodeViews, images, and diagrams finish laying out.
  useLayoutEffect(() => {
    const root = scrollRef.current;
    const content = proseHostRef.current;
    if (!root || !content || !editor || !shown) return;
    if (!restoreAnchor.current && restoreRetry.current === null) return;
    const restore = () => {
      if (!root.isConnected || editor.isDestroyed) return;
      const anchor = restoreAnchor.current;
      if (anchor) {
        const target = offsetForRichAnchor(root, editor, blockLinesRef.current, anchor);
        if (target === null) return;
        root.scrollTop = target;
        scrolledTo.current = root.scrollTop;
        restoreRetry.current = root.scrollTop < target ? target : null;
        return;
      }
      const saved = restoreRetry.current;
      if (saved === null) return;
      if (scrolledTo.current === null) {
        restoreRetry.current = null;
        return;
      }
      root.scrollTop = saved;
      scrolledTo.current = root.scrollTop;
      if (root.scrollTop >= saved) restoreRetry.current = null;
    };
    restore();
    if (!window.ResizeObserver) return;
    const observer = new ResizeObserver(restore);
    observer.observe(content);
    return () => observer.disconnect();
  }, [editor, path, shown, fontZoom, fontSize]);

  const handleLinkClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      const anchor = (e.target as HTMLElement | null)?.closest("a[href]");
      if (!anchor) return;
      e.preventDefault();
      if (!(e.metaKey || e.ctrlKey) && !readOnly) return;
      const rawHref = anchor.getAttribute("href") ?? "";
      const target = resolveLink(filePath, rawHref);
      if (!target) return;
      e.stopPropagation();

      if (target.kind === "external") {
        openExternalUrl(target.url);
        return;
      }
      if (target.kind === "anchor" || (target.path === filePath && target.anchor)) {
        const id = target.kind === "anchor" ? target.id : target.anchor!;
        const headings = e.currentTarget.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6");
        const want = id.toLowerCase().replace(/\s+/g, "-");
        for (const h of headings) {
          const slug = (h.textContent ?? "")
            .trim()
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s_-]/gu, "")
            .replace(/\s/g, "-");
          if (slug === want) {
            h.scrollIntoView({ block: "center" });
            break;
          }
        }
        return;
      }
      void (async () => {
        const docsTarget =
          isMdxPath(filePath) && rawHref.trim().startsWith("/")
            ? await resolveDocsRootDocLink(filePath, rawHref, allowedRootsFor(filePath))
            : null;
        const dest = docsTarget ?? target;
        const line = dest.line ?? (dest.anchor ? await resolveAnchorLine(dest.path, dest.anchor) : undefined);
        await maybeEditorService()?.openFile(dest.path, {
          focus: true,
          ...(line !== undefined ? { selection: { line, col: 0 } } : {}),
        });
      })();
    },
    [filePath, readOnly],
  );

  useEffect(() => {
    const root = proseHostRef.current;
    if (!root || !shown) return;
    const applySelection = () => {
      if (!highlightSelection) {
        setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, []);
        return;
      }
      const domSel = richEditorSelectionOf(root);
      if (!domSel) {
        setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, []);
        return;
      }
      setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, selectionMatchesInNode(root, domSel.text, domSel.range));
    };
    applySelection();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      invalidatePreviewIndex(root);
      clearTimeout(timer);
      timer = setTimeout(applySelection, 120);
    });
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    document.addEventListener("selectionchange", applySelection);
    return () => {
      if (observer.takeRecords().length) invalidatePreviewIndex(root);
      observer.disconnect();
      clearTimeout(timer);
      document.removeEventListener("selectionchange", applySelection);
      setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, []);
    };
  }, [highlightSelection, setPreviewHighlight, shown]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      if (!editorPrefs().general.wheelZoom) return;
      const zoom = wheelZoomStep(e);
      if (zoom === null) return;
      if ((e.target as Element | null)?.closest?.('[data-zoomed="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      if (zoom) stepZoom(zoom);
    };
    root.addEventListener("wheel", onWheel, { capture: true, passive: false });
    const release = registerFontZoomSurface(root, stepZoom);
    return () => {
      root.removeEventListener("wheel", onWheel, { capture: true });
      release();
      const focused = document.activeElement;
      if (!focused || focused === document.body || root.contains(focused)) setContext("markdownPreviewFocus", false);
    };
  }, [path, stepZoom]);

  const resolveBlockRange = useCallback(
    (pos: number | undefined, language: string, text: string) => {
      const doc = findBackingEditor()?.view.state.doc ?? liveText;
      if (!doc) return null;
      let range: { line: number; endLine: number } | null = null;
      let occurrence = 0;
      if (editor && typeof pos === "number" && pos >= 0 && pos <= editor.state.doc.content.size) {
        const resolved = editor.state.doc.resolve(pos);
        const topIndex = resolved.index(0);
        const blockRange = blockLinesRef.current[topIndex];
        if (blockRange) range = { line: blockRange.line, endLine: blockRange.endLine };
        const topNode = editor.state.doc.child(topIndex);
        let topStart = 0;
        for (let i = 0; i < topIndex; i++) topStart += editor.state.doc.child(i).nodeSize;
        const normalizedLang = language.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        const normalizedText = text.replace(/\r\n/g, "\n").replace(/\n+$/, "");
        if (topNode.type.name !== "codeBlock") {
          topNode.descendants((child, relPos) => {
            const absPos = topStart + 1 + relPos;
            if (absPos >= pos) return false;
            if (child.type.name === "codeBlock") {
              const childLang =
                (typeof child.attrs.language === "string" ? child.attrs.language : "")
                  .trim()
                  .split(/\s+/)[0]
                  ?.toLowerCase() ?? "";
              const childText = child.textContent.replace(/\r\n/g, "\n").replace(/\n+$/, "");
              if (childLang === normalizedLang && childText === normalizedText) occurrence++;
            }
            return true;
          });
        }
      }
      return resolveCodeBlockRange(doc, { range, language, text, occurrence });
    },
    [editor, findBackingEditor, liveText],
  );

  const hostContext = useMemo(
    () => ({ filePath, readOnly, resolveCodeBlockRange: resolveBlockRange }),
    [filePath, readOnly, resolveBlockRange],
  );
  const surfaceStyle = {
    "--markdown-preview-font-size": `${fontSize}px`,
    "--markdown-font-zoom": `${fontZoom}px`,
    "--markdown-zoom-scale": zoomScale,
  } as CSSProperties;

  return (
    <RichEditorHostContext.Provider value={hostContext}>
      <div className={styles.root} style={surfaceStyle} data-markdown-rich-editor="">
        {editor && <RichToolbar editor={editor} readOnly={readOnly} />}
        <div ref={editorPaneRef} className={styles.editorPane}>
          <div
            ref={scrollRef}
            className={clsx(styles.scroll, hideNativeScrollbar)}
            onClick={handleLinkClick}
            onFocus={() => setContext("markdownPreviewFocus", true)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("markdownPreviewFocus", false);
            }}
          >
            <div ref={proseHostRef} className={styles.canvas}>
              <EditorContent editor={editor} />
            </div>
          </div>
          <div ref={tableColHandleRef} {...tableColHandleProps} />
          <Scrollbar target={scrollRef} />
          <MarkdownFontZoomIndicator indicator={zoomIndicator} />
        </div>
      </div>
    </RichEditorHostContext.Provider>
  );
}
