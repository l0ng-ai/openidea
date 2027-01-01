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
import { setContext, useContextKeys } from "@/platform/context";
import { tx } from "@/platform/i18n";
import {
  bindingsFor,
  keyboardDispatchSuspended,
  normalizeBinding,
  registerKeyClaim,
  strokeOf,
} from "@/platform/keymap";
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
import { patchSingleCodeBlock, type RenderedCodeBlock, resolveCodeBlockRange } from "../codeBlockRange";
import { trackMarkdownCopy } from "../markdownCopy";
import { MarkdownFontZoomIndicator, useMarkdownFontZoomIndicator } from "../MarkdownFontZoomIndicator";
import { MarkdownToc } from "../MarkdownToc";
import { PreviewFind } from "../PreviewFind";
import { headingLine, resolveLink } from "../render";
import { syncBalancedTableColumns } from "../tableAutoBalance";
import { useTableColumnResize } from "../tableColumnWidths";
import { headingScrollOffset, type TocHeading } from "../toc";
import { LinkPopover } from "./LinkPopover";
import {
  findAnchorElementAtPos,
  findPreviewLinkRange,
  getLinkRangeForAnchor,
  resolveLinkEditTarget,
  type ActiveLinkRange,
} from "./linkUtils";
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
  const focusEditorSurface = useCallback(() => {
    const editable = proseHostRef.current?.querySelector<HTMLElement>("[contenteditable='true'], .ProseMirror");
    (editable ?? scrollRef.current)?.focus({ preventScroll: true });
  }, []);
  const { stepZoom, indicator: zoomIndicator } = useMarkdownFontZoomIndicator(
    path,
    scrollRef,
    fontSize,
    fontZoom,
    focusEditorSurface,
  );
  const shortcutFocus = useRef(false);
  const setShortcutFocus = useCallback((focused: boolean) => {
    if (shortcutFocus.current === focused) return;
    shortcutFocus.current = focused;
    setContext("markdownPreviewShortcutFocus", focused);
  }, []);
  useLayoutEffect(() => () => setShortcutFocus(false), [shown, setShortcutFocus]);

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

  const [linkPopover, setLinkPopover] = useState<{
    mode: "preview" | "edit";
    target: ActiveLinkRange;
    anchorEl: HTMLAnchorElement | null;
  } | null>(null);
  const dismissedPreviewKeyRef = useRef<string | null>(null);
  const linkPopoverRef = useRef(linkPopover);
  useLayoutEffect(() => {
    linkPopoverRef.current = linkPopover;
  }, [linkPopover]);

  const openLinkTarget = useCallback(
    (rawHref: string) => {
      const target = resolveLink(filePath, rawHref);
      if (!target) return;

      if (target.kind === "external") {
        openExternalUrl(target.url);
        return;
      }
      if (target.kind === "anchor" || (target.path === filePath && target.anchor)) {
        const id = target.kind === "anchor" ? target.id : target.anchor!;
        const headings = scrollRef.current?.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6") ?? [];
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
    [filePath],
  );

  const openLinkEditor = useCallback(() => {
    if (!editor || readOnlyRef.current) return;
    const current = linkPopoverRef.current;
    if (current?.mode === "edit") {
      setLinkPopover(null);
      editor.commands.focus();
      return;
    }
    if (current?.mode === "preview") {
      setLinkPopover({ mode: "edit", target: current.target, anchorEl: current.anchorEl });
      return;
    }
    const target = resolveLinkEditTarget(editor.state);
    const anchorEl = target.isExistingLink ? findAnchorElementAtPos(editor.view, target.from) : null;
    setLinkPopover({ mode: "edit", target, anchorEl });
  }, [editor]);

  const closeLinkPopover = useCallback(
    (focusEditor: boolean) => {
      setLinkPopover(null);
      if (focusEditor && editor && !editor.isDestroyed) {
        editor.commands.focus();
      }
    },
    [editor],
  );

  const handleLinkClick = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      const anchor = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>("a[href]");
      if (!anchor) return;
      e.preventDefault();
      const rawHref = anchor.getAttribute("href") ?? "";
      if (e.metaKey || e.ctrlKey || readOnly) {
        e.stopPropagation();
        openLinkTarget(rawHref);
        return;
      }
      if (!editor) return;
      const clicked = getLinkRangeForAnchor(editor.view, anchor);
      if (!clicked) return;
      dismissedPreviewKeyRef.current = null;
      setLinkPopover({ mode: "preview", target: clicked, anchorEl: anchor });
    },
    [editor, openLinkTarget, readOnly],
  );

  useEffect(() => {
    if (!editor || readOnly) return;
    const linkKey = (range: ActiveLinkRange) => `${range.from}:${range.to}:${range.href}`;
    const syncPreview = () => {
      setLinkPopover((cur) => {
        if (cur?.mode === "edit") return cur;
        const preview = findPreviewLinkRange(editor.state);
        if (!preview) {
          dismissedPreviewKeyRef.current = null;
          return null;
        }
        const key = linkKey(preview);
        if (dismissedPreviewKeyRef.current === key) return null;
        if (
          cur?.mode === "preview" &&
          cur.anchorEl?.isConnected &&
          cur.target.from === preview.from &&
          cur.target.to === preview.to &&
          cur.target.href === preview.href &&
          cur.target.text === preview.text
        ) {
          return cur;
        }
        const anchorEl = findAnchorElementAtPos(editor.view, preview.from);
        return { mode: "preview", target: preview, anchorEl };
      });
    };
    editor.on("selectionUpdate", syncPreview);
    editor.on("transaction", syncPreview);
    return () => {
      editor.off("selectionUpdate", syncPreview);
      editor.off("transaction", syncPreview);
    };
  }, [editor, readOnly]);

  useEffect(() => {
    if (!shown || !editor || readOnly) return;
    // The source editor's Create Link: the same keys do the same thing in both views.
    const isLinkStroke = (stroke: string | null) =>
      bindingsFor("markdown.createLink").some((binding) => normalizeBinding(binding) === stroke);
    const isOwnEvent = (event: KeyboardEvent) => {
      if (editorPaneRef.current?.closest("[inert]") || useContextKeys.getState().popupOpen) return false;
      const target = event.target;
      return target instanceof Node && editor.view.dom.contains(target);
    };
    const releaseClaim = registerKeyClaim((event, stroke) => {
      if (isLinkStroke(stroke) && isOwnEvent(event)) return true;
      if (event.key === "Escape" && linkPopoverRef.current?.mode === "preview" && isOwnEvent(event)) return true;
      return false;
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (keyboardDispatchSuspended() || event.defaultPrevented || event.isComposing) return;
      if (!isOwnEvent(event)) return;
      if (isLinkStroke(strokeOf(event))) {
        event.preventDefault();
        event.stopPropagation();
        openLinkEditor();
      } else if (event.key === "Escape" && linkPopoverRef.current?.mode === "preview") {
        event.preventDefault();
        event.stopPropagation();
        const cur = linkPopoverRef.current.target;
        dismissedPreviewKeyRef.current = `${cur.from}:${cur.to}:${cur.href}`;
        setLinkPopover(null);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      releaseClaim();
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [editor, openLinkEditor, readOnly, shown]);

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
    (pos: number | undefined) => {
      if (!editor || pos === undefined) return null;
      const doc = findBackingEditor()?.view.state.doc ?? useLiveMarkdown.getState()[path]?.text;
      const rendered: RenderedCodeBlock[] = [];
      let index = -1;
      editor.state.doc.descendants((node, at) => {
        if (node.type.name !== "codeBlock") return;
        if (at === pos) index = rendered.length;
        rendered.push({ language: String(node.attrs.language ?? ""), text: node.textContent });
      });
      return resolveCodeBlockRange(doc, rendered, index);
    },
    [editor, findBackingEditor, path],
  );

  const handleTocSelect = useCallback(
    (heading: TocHeading) => {
      const root = scrollRef.current;
      if (!root) return;
      restoreAnchor.current = undefined;
      restoreRetry.current = null;
      root.scrollTop = headingScrollOffset(heading.element, root);
      scrolledTo.current = root.scrollTop;
      publishCurrentScroll();
    },
    [publishCurrentScroll],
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

  const activeLinkPopover = readOnly ? null : linkPopover;

  return (
    <RichEditorHostContext.Provider value={hostContext}>
      <div
        className={styles.root}
        style={surfaceStyle}
        data-markdown-rich-editor=""
        onFocus={() => setShortcutFocus(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setShortcutFocus(false);
        }}
      >
        {editor && (
          <RichToolbar
            editor={editor}
            readOnly={readOnly}
            linkEditorOpen={activeLinkPopover?.mode === "edit"}
            onOpenLinkEditor={openLinkEditor}
          />
        )}
        <PreviewFind root={scrollRef} shown={shown} previewOnly onCloseFocus={focusEditorSurface} />
        <div ref={editorPaneRef} className={styles.editorPane}>
          <div className={styles.viewport}>
            <div
              ref={scrollRef}
              className={clsx(styles.scroll, hideNativeScrollbar)}
              tabIndex={-1}
              onClick={handleLinkClick}
              onFocus={() => setContext("markdownPreviewFocus", true)}
              onBlur={(e) => {
                const related = e.relatedTarget as Element | null;
                if (!e.currentTarget.contains(related)) {
                  setContext("markdownPreviewFocus", false);
                  if (!related?.closest?.("[data-link-preview-pill]")) {
                    setLinkPopover((cur) => (cur?.mode === "preview" ? null : cur));
                  }
                }
              }}
            >
              <div ref={proseHostRef} className={styles.canvas}>
                <EditorContent editor={editor} />
              </div>
            </div>
            {editor && (
              <LinkPopover
                editor={editor}
                filePath={filePath}
                readOnly={readOnly}
                scrollRef={scrollRef}
                mode={activeLinkPopover?.mode ?? "closed"}
                target={activeLinkPopover?.target ?? null}
                anchorEl={activeLinkPopover?.anchorEl ?? null}
                onOpenEdit={openLinkEditor}
                onClose={closeLinkPopover}
                onOpenLink={openLinkTarget}
              />
            )}
            <Scrollbar target={scrollRef} />
            <MarkdownFontZoomIndicator indicator={zoomIndicator} />
          </div>
          <div ref={tableColHandleRef} {...tableColHandleProps} />
          <MarkdownToc
            tabId={tabId}
            filePath={filePath}
            paneRef={editorPaneRef}
            scrollRef={scrollRef}
            contentRef={proseHostRef}
            shown={shown}
            revision={liveText ?? editor}
            onSelectHeading={handleTocSelect}
          />
        </div>
      </div>
    </RichEditorHostContext.Provider>
  );
}
