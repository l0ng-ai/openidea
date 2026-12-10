/**
 * Text editor wrapper of Markdown files: the editor, a live preview, or both,
 * switched from the tab strip or a floating toolbar. The
 * preview follows the editor's scroll position in the split layout; Preview
 * only, it follows navigation in the hidden editor and reports the line on
 * screen (Structure's Autoscroll from Source).
 */
import {
  Suspense,
  use,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { EditorSelection, Text } from "@codemirror/state";
import { editorController, useTabErrors, useTabs } from "@/editor/core/controller";
import { Direction, EditorView } from "@codemirror/view";
import { call, commands, onIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { editorPrefs, useEditorPrefs } from "@/platform/editorSettings";
import { executeAction } from "@/platform/actions";
import {
  useMarkdownPreviewFontSize,
  useMarkdownPreviewLayout,
  useMarkdownSoftLineBreaks,
  useMdxExecutionPolicy,
} from "@/platform/languageSettings";
import { useProject } from "@/platform/project";
import { notifications, registerFontZoomSurface, usePaneShown } from "@/workbench/contributions";
import { useToolWindowLayout, viewModeOf } from "@/workbench/toolwindows/store";
import { editorsFor, setShownLine } from "@/editor/api";
import { POINTER_DRAG_SLOP } from "@/editor/core/cm/prefs";
import { highlightInto } from "@/editor/lsp/markdown";
import {
  Button,
  FloatingToolbar,
  Scrollbar,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  hideNativeScrollbar,
  lazyComponent,
  selectableText,
} from "@/ui";
import {
  FIND_CURRENT_HIGHLIGHT,
  FIND_HIGHLIGHT,
  SELECTION_MATCH_HIGHLIGHT,
  findPreviewMatches,
  invalidatePreviewIndex,
  openDetailsContaining,
  previewSelectionOf,
  revealPreviewRange,
  selectionMatchesInNode,
  usePreviewHighlights,
} from "./highlight";
import { followMarkdownSource } from "./splitScroll";
import {
  installMarkdownSourceScroll,
  previewClickNavigation,
  publishPreviewSelection,
  publishPreviewTop,
  stepMarkdownPreviewFontZoom,
  useLiveMarkdown,
} from "./live";
import { navigatePreviewLink } from "./previewLinks";
import { previewLineAtClick, pulsePreviewLine } from "./previewNavigation";
import { subscribeTheme, themeKey } from "@/platform/themeWatch";
import { hasMermaid, MERMAID_SELECTOR, renderMermaidIn } from "./mermaid";
import { declaresMathMacros } from "@/editor/lsp/markdownMath";
import { renderMath } from "@/editor/lsp/renderMarkdownMath";
import type { renderMathSvg } from "./mathSvg";
import { renderParallelMath } from "./parallelMathSvg";
import { modeOf, pinMarkdownMode, useMarkdownModes } from "./modes";
import { MarkdownLayoutActions } from "./MarkdownLayoutActions";
import {
  ANCHOR_PREFIX,
  createMarkdownMarkupRenderer,
  markdownMarkupHtml,
  type MarkdownMarkup,
  headingLine,
  isRenderedFence,
  previewLineAtOffset,
  previewOffsetForLine,
  resolveLink,
  slugify,
} from "./render";
import { applyImageZoomWidth, svgDataUrlSize } from "@/ui/svgSize";
import styles from "./Markdown.module.css";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { isVirtualUri } from "@/platform/virtualDocs";
import { wheelZoomStep } from "@/platform/wheelZoom";
import { setContext } from "@/platform/context";
import { iconNode } from "@/ui/iconNode";
import { create } from "zustand";
import { isMdxPath } from "../fileKinds";
import { attachPanZoom } from "../panZoom";
import { createPreviewImageLoader, imageUrl } from "../previewImages";
import { mediaBlobUrl, previewRoots, resolveDocsRootAssetPath } from "../previewMedia";
import { usePreviewSourcePath } from "../usePreviewSourcePath";
import { patchPreviewBlocks, hasPreviewBlocks } from "./previewBlocks";
import { createPreviewWorker } from "./previewWorker";
import { markTableMath } from "./tableMath";
import { IsolatedMarkdownPreview } from "./IsolatedMarkdownPreview";
import { reportPreview, requestPreviewImage, supportsIsolatedMarkdownPreview } from "./isolatedPreview";
import { analyzeAndPreprocessMdx } from "./mdxStatic";
import { isolatedMdx } from "./isolatedMdx";
import { PreviewFind } from "./PreviewFind";
import { previewFontZoomStep } from "./previewFontActions";

const LazyMdxLivePreview = lazyComponent(() => import("./MdxLivePreview").then((m) => m.MdxLivePreview));

type MdxTabChoice = "run" | "safe";

export const useMdxTabExecution = create<{ byTab: Record<string, MdxTabChoice> }>(() => ({
  byTab: {},
}));

export function setMdxTabExecution(tabId: string, choice: MdxTabChoice): void {
  useMdxTabExecution.setState((s) => ({ byTab: { ...s.byTab, [tabId]: choice } }));
}

/** Wrapper that gives each preview image its own ⌘/Ctrl+wheel pan/zoom, like a Mermaid diagram. */
const IMAGE_ZOOM = "image-zoom";

function attachImagePanZoom(img: HTMLImageElement): void {
  if (img.closest(`.${IMAGE_ZOOM}`)) return;
  const box = document.createElement("span");
  box.className = IMAGE_ZOOM;
  img.replaceWith(box);
  box.append(img);
  attachPanZoom(box);
}

const SPLIT_STORAGE_KEY = "openidea.markdown.split";
const DEFAULT_SPLIT_LAYOUT = { editor: 50, preview: 50 };

function sideDockChanged(next: ReturnType<typeof useToolWindowLayout.getState>, prev: typeof next) {
  const docked = (state: typeof next, side: "left" | "right") =>
    [state.visible[side], state.visible[`${side}-split`]].some(
      (id) => id && viewModeOf(id, state.viewModes) !== "undock",
    );
  return (["left", "right"] as const).some((side) => docked(next, side) !== docked(prev, side));
}

export function MarkdownEditor({
  path,
  tabId,
  children,
  actionsInTabs = false,
}: {
  path: string;
  tabId: string;
  children: ReactNode;
  actionsInTabs?: boolean;
}) {
  const mode = useMarkdownModes((s) => modeOf(s, tabId));
  const tabError = useTabErrors((s) => s[tabId]);
  const shown = usePaneShown();
  const [inline, setInline] = useState(false);
  const separate = !inline && actionsInTabs && supportsIsolatedMarkdownPreview() && !isVirtualUri(path);
  const fallback = useMemo(() => () => setInline(true), []);
  const stacked = useMarkdownPreviewLayout() === "stacked";
  const sourcePath = usePreviewSourcePath(path, tabId, shown && mode !== "editor");
  useEffect(() => pinMarkdownMode(tabId), [tabId]);
  const ref = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);

  const active = useTabs((s) => s.panes[s.activePane]?.active === tabId);
  const previewOnly = mode === "preview" && !tabError;

  useLayoutEffect(() => {
    if (!shown || !active || !previewOnly) return;
    setContext("markdownPreviewOnly", true);
    return () => setContext("markdownPreviewOnly", false);
  }, [shown, active, previewOnly]);

  useEffect(() => {
    if (mode === "split" && editorRef.current) return installMarkdownSourceScroll(editorRef.current);
  }, [mode]);

  useEffect(() => {
    const el = editorRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const viewOf = () => editorsFor(sourcePath).find((ed) => ed.tabId === tabId || el.contains(ed.view.dom))?.view;
    let width = el.clientWidth;
    let anchor: ReturnType<typeof sourceResizeAnchor>;
    let pending = false;
    const unsubscribe = useToolWindowLayout.subscribe((next, prev) => {
      if (!sideDockChanged(next, prev)) return;
      const view = viewOf();
      if (!width || !view?.lineWrapping || !view.inView) return;
      if (anchor?.view !== view || anchor.doc !== view.state.doc || anchor.top !== view.scrollDOM.scrollTop) {
        anchor = sourceResizeAnchor(view);
      }
      pending = true;
    });
    const ro = new ResizeObserver(() => {
      const next = el.clientWidth;
      if (next === width) return;
      width = next;
      const restore = pending ? anchor : undefined;
      pending = false;
      anchor = undefined;
      if (next <= 0) return;
      const view = viewOf();
      if (!view) return;
      if (restore?.view === view && restore.doc === view.state.doc) {
        const topMargin = Math.max(
          0,
          ...view.state.facet(EditorView.scrollMargins).map((margin) => margin(view)?.top ?? 0),
        );
        view.dispatch({
          effects: EditorView.scrollIntoView(restore.pos, { y: "start", yMargin: restore.inset - topMargin }),
        });
        // Read the position after CodeMirror has applied the anchor in this resize frame.
        view.lineBlockAtHeight(0);
        anchor = { ...restore, top: view.scrollDOM.scrollTop };
      } else {
        view.requestMeasure();
      }
    });
    ro.observe(el);
    return () => {
      unsubscribe();
      ro.disconnect();
    };
  }, [sourcePath, tabId]);

  const splitBounds = mode === "split" ? { minSize: "10%", maxSize: "90%" } : {};
  const storageKey = stacked ? `${SPLIT_STORAGE_KEY}.stacked` : SPLIT_STORAGE_KEY;
  if (tabError) {
    return (
      <div ref={ref} className={styles.split}>
        <div ref={editorRef} className={styles.editor}>
          {children}
        </div>
      </div>
    );
  }
  return (
    <div ref={ref} className={clsx(styles.split, styles[`mode-${mode}`])}>
      <SplitGroup
        orientation={stacked ? "vertical" : "horizontal"}
        className={styles.group}
        storageKey={mode === "split" ? storageKey : undefined}
        defaultLayout={mode === "split" ? DEFAULT_SPLIT_LAYOUT : undefined}
      >
        {/* Hidden but mounted in Preview only (its caret drives the preview). Disabled, it leaves the group a
            single resizable panel: two enabled panels without a separator get an implicit resize region between
            them, which for a hidden panel spans everything left of the preview. */}
        <SplitPanel id="editor" style={{ overflow: "hidden" }} disabled={mode === "preview"} {...splitBounds}>
          <div ref={editorRef} className={styles.editor}>
            {children}
          </div>
        </SplitPanel>
        {mode === "split" && <SplitHandle aria-label={tx("Resize Markdown preview")} />}
        {mode !== "editor" && (
          <SplitPanel id="preview" style={{ overflow: "hidden" }} {...splitBounds}>
            <Suspense
              fallback={
                <div className={styles.preview}>
                  <Spinner label={tx("Loading")} />
                </div>
              }
            >
              {isMdxPath(path) ? (
                <MdxPreviewPane
                  path={sourcePath}
                  filePath={path}
                  tabId={tabId}
                  sync={mode === "split"}
                  separate={separate}
                  onFailure={fallback}
                />
              ) : separate ? (
                <IsolatedMarkdownPreview
                  tabId={tabId}
                  path={sourcePath}
                  filePath={path}
                  sync={mode === "split"}
                  shown={shown}
                  onFailure={fallback}
                />
              ) : (
                <MarkdownPreview path={sourcePath} filePath={path} tabId={tabId} sync={mode === "split"} />
              )}
            </Suspense>
          </SplitPanel>
        )}
      </SplitGroup>
      {!actionsInTabs && (
        <FloatingToolbar targetRef={ref}>
          <MarkdownLayoutActions path={path} tabId={tabId} />
        </FloatingToolbar>
      )}
    </div>
  );
}

function sourceResizeAnchor(view: EditorView) {
  const scroller = view.scrollDOM;
  const top = scroller.scrollTop;
  if (top <= 0 || scroller.scrollHeight - scroller.clientHeight - top <= 1) return;
  const viewport = scroller.getBoundingClientRect();
  const content = view.contentDOM.getBoundingClientRect();
  const pos = view.posAtCoords({
    x: view.textDirection === Direction.LTR ? content.left + 1 : content.right - 1,
    y: viewport.top + 2,
  });
  const coords = pos !== null ? view.coordsAtPos(pos) : null;
  if (pos !== null && coords) return { view, doc: view.state.doc, pos, inset: coords.top - viewport.top, top };
}

function blocksOf(root: HTMLElement, source: Text) {
  const blocks = [];
  const topOf = (element: HTMLElement) =>
    element.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
  for (const el of root.querySelectorAll<HTMLElement>(":scope > [data-preview-blocks] > [data-line]")) {
    const line = Number(el.dataset.line);
    const endLine = Number(el.dataset.endLine);
    const table = el.firstElementChild;
    if (
      table instanceof HTMLTableElement &&
      table.hasAttribute("data-markdown-table") &&
      table.rows.length + 1 === endLine - line
    ) {
      for (const [i, row] of Array.from(table.rows).entries()) {
        const start = i === 0 ? line : line + i + 1;
        blocks.push({
          line: start,
          endLine: i === 0 ? line + 2 : start + 1,
          get top() {
            return topOf(row);
          },
          get bottom() {
            return row.getBoundingClientRect().bottom - root.getBoundingClientRect().top + root.scrollTop;
          },
        });
      }
    } else {
      const listItems = listItemPositions(el, line, endLine, topOf);
      const offsetForLine = listItems.length
        ? (target: number) => previewOffsetForLine(listItems, target, el.offsetTop + el.offsetHeight)
        : paragraphPosition(root, el, source, line, endLine);
      blocks.push({
        line,
        endLine,
        offsetForLine,
        get top() {
          return el.offsetTop;
        },
        get bottom() {
          return el.offsetTop + el.offsetHeight;
        },
      });
    }
  }
  return blocks;
}

function listItemPositions(block: HTMLElement, start: number, end: number, topOf: (element: HTMLElement) => number) {
  if (!block.firstElementChild?.matches("ol, ul")) return [];
  const positions = [];
  let previous = start - 1;
  for (const item of block.querySelectorAll<HTMLElement>("li[data-markdown-line-offset]")) {
    const line = start + Number(item.dataset.markdownLineOffset);
    if (!Number.isInteger(line) || line <= previous || line >= end) continue;
    previous = line;
    positions.push({
      line,
      get top() {
        return topOf(item);
      },
    });
  }
  return positions;
}

function paragraphPosition(root: HTMLElement, block: HTMLElement, source: Text, start: number, end: number) {
  const paragraph = block.firstElementChild;
  const text = paragraph?.firstChild;
  if (
    paragraph?.tagName !== "P" ||
    paragraph.childNodes.length !== 1 ||
    !(text instanceof globalThis.Text) ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start ||
    start >= source.lines
  )
    return;
  const from = source.line(start + 1).from;
  const to = end < source.lines ? source.line(end + 1).from : source.length;
  if (source.sliceString(from, to).trimEnd() !== text.data) return;
  return (target: number) => {
    const line = source.line(Math.floor(target) + 1);
    const progress = target - Math.floor(target);
    const offset = Math.min(text.length - 1, Math.floor(line.from - from + progress * (line.length + 1)));
    if (offset < 0) return;
    const range = root.ownerDocument.createRange();
    range.setStart(text, offset);
    range.setEnd(text, offset + 1);
    const bounds = range.getBoundingClientRect();
    if (bounds.height) return bounds.top - root.getBoundingClientRect().top + root.scrollTop;
  };
}

let svgRenderer: Promise<typeof renderMathSvg | null> | undefined;

function loadSvgRenderer() {
  return (svgRenderer ??= import("./mathSvg").then(
    (module) => module.renderMathSvg,
    () => null,
  ));
}

const previewMarkupCache = {
  standard: new WeakMap<Text, MarkdownMarkup>(),
  break: new WeakMap<Text, MarkdownMarkup>(),
};
const parkedPreviews = new WeakMap<
  EditorView,
  { source: Text; root: HTMLElement; markup: MarkdownMarkup; breaks: boolean }
>();
const previewGraphics = new WeakMap<HTMLElement, Map<string, HTMLElement[]>>();
const highlightedCode = new WeakSet<HTMLElement>();
const MATH_ATTRIBUTE = ' data-math="';

function hasMathMarkup(html: string): boolean {
  return html.includes(MATH_ATTRIBUTE) || (/<table[\s>]/i.test(html) && /[$\\]/.test(html));
}

function previewMarkup(
  source: Text,
  render: (text: string) => MarkdownMarkup,
  view: EditorView | null | undefined,
  breaks: boolean,
) {
  const parked = view && parkedPreviews.get(view);
  if (parked?.source === source && parked.breaks === breaks) return parked.markup;
  const cache = breaks ? previewMarkupCache.break : previewMarkupCache.standard;
  let markup = cache.get(source);
  if (markup === undefined) {
    markup = render(source.toString());
    cache.set(source, markup);
  }
  return markup;
}

function reusePreviewGraphics(content: HTMLElement, previous: HTMLElement) {
  const inputs = [...content.querySelectorAll<HTMLElement>("[data-math], [data-mermaid]")];
  // A declaration can change the meaning of a later formula with identical source.
  const declaresMacros = inputs.some((el) => el.hasAttribute("data-math") && declaresMathMacros(el.textContent ?? ""));
  const available = new Map<string, HTMLElement[]>();
  const rendered = new Map<string, HTMLElement[]>();
  const retained = new Set<HTMLElement>();
  for (const [key, copies] of previewGraphics.get(previous) ?? []) {
    const kept = [];
    const detached = [];
    for (const copy of copies) {
      if (content.contains(copy)) {
        kept.push(copy);
        retained.add(copy);
      } else detached.push(copy);
    }
    if (kept.length) rendered.set(key, kept);
    if (detached.length) available.set(key, detached);
  }
  for (const input of inputs) {
    if (retained.has(input)) continue;
    if (input.hasAttribute("data-math") && (declaresMacros || input.childElementCount)) continue;
    const key = input.outerHTML;
    const found = available.get(key)?.pop();
    if (found) input.replaceWith(found);
    const copies = rendered.get(key);
    if (copies) copies.push(found ?? input);
    else rendered.set(key, [found ?? input]);
  }
  for (const copies of rendered.values()) copies.reverse();
  return rendered;
}

function attachCodeCopy(pre: HTMLElement, source: string) {
  const parent = pre.parentElement;
  if (parent?.querySelector(`:scope > .${styles.codeCopy}`)) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = styles.codeCopy!;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const setCopied = (copied: boolean) => {
    const label = copied ? tx("Copied") + "!" : tx("Copy Code");
    button.title = label;
    button.setAttribute("aria-label", label);
    button.replaceChildren(iconNode(copied ? "check" : "copy", 14));
    button.toggleAttribute("data-copied", copied);
  };
  setCopied(false);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    // Drop the blank lines around the code, but keep the first line's indentation.
    const text = source.replace(/^\s*\n/, "").trimEnd();
    const copied = globalThis.openideaMarkdownPreviewId
      ? reportPreview({ type: "copy", text })
      : writeClipboardText(text);
    void copied.then(
      () => {
        clearTimeout(timer);
        setCopied(true);
        timer = setTimeout(() => setCopied(false), 1500);
      },
      (error: unknown) => {
        notifications().notify({
          level: "error",
          title: tx("Cannot access the clipboard"),
          body: error instanceof Error ? error.message : String(error),
        });
      },
    );
  });

  if (parent?.matches(MERMAID_SELECTOR)) {
    parent.append(button);
    return;
  }

  // A control inside <pre> interferes with WebKit's selection of the block
  const block = document.createElement("div");
  block.className = styles.codeBlock!;
  pre.replaceWith(block);
  block.append(pre, button);
}

function normalizeRootPath(p: string): string {
  const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return norm || "/";
}

function isPathInsideRoot(path: string, root: string): boolean {
  const normPath = normalizeRootPath(path);
  const normRoot = normalizeRootPath(root);
  if (normRoot === "/") return normPath.startsWith("/");
  return normPath === normRoot || normPath.startsWith(`${normRoot}/`);
}

function owningProjectRoot(project: ProjectInfo | null, path: string): string | null {
  if (!project || isVirtualUri(path)) return null;
  if (project.workspace) {
    const member = project.workspace.projects
      .filter((r) => isPathInsideRoot(path, r))
      .sort((a, b) => b.length - a.length)[0];
    if (member) return member;
  }
  return isPathInsideRoot(path, project.root) ? project.root : null;
}

function MdxPreviewPane({
  path,
  filePath,
  tabId,
  sync,
  separate,
  onFailure,
}: {
  path: string;
  tabId: string;
  sync: boolean;
  filePath: string;
  separate: boolean;
  onFailure: () => void;
}) {
  const shown = usePaneShown();
  const rawText = useLiveMarkdown((s) => s[path]?.text) ?? Text.empty;
  const fontZoom = useLiveMarkdown((s) => s[path]?.fontZoom ?? 0);
  const fontSize = useMarkdownPreviewFontSize();
  const policy = useMdxExecutionPolicy();
  const project = useProject((s) => s.project);
  const tabChoice = useMdxTabExecution((s) => s.byTab[tabId]);
  const changeMdxMode = useMemo(() => (live: boolean) => setMdxTabExecution(tabId, live ? "run" : "safe"), [tabId]);
  const [inlineMedia, setInlineMedia] = useState(false);
  const showInlineMedia = useMemo(() => () => setInlineMedia(true), []);

  const rawString = useMemo(() => rawText.toString(), [rawText]);
  const analysis = useMemo(() => analyzeAndPreprocessMdx(rawString), [rawString]);
  const staticText = useMemo(() => Text.of(analysis.markdownText.split("\n")), [analysis.markdownText]);

  const virtualDoc = isVirtualUri(filePath);
  const ownerRoot = useMemo(() => owningProjectRoot(project, filePath), [filePath, project]);
  const needsOwnerTrustCheck =
    project?.trusted === true && ownerRoot !== null && (Boolean(project.workspace) || ownerRoot !== project.root);
  const [ownerTrust, setOwnerTrust] = useState<{ root: string; trusted: boolean | null } | null>(null);
  const trustCheckRef = useRef<{ seq: number; ownerRoot: string | null; mounted: boolean }>({
    seq: 0,
    ownerRoot: null,
    mounted: true,
  });

  useEffect(() => {
    const tracker = trustCheckRef.current;
    tracker.mounted = true;
    return () => {
      tracker.mounted = false;
      tracker.seq++;
    };
  }, []);

  const fetchOwnerTrust = useMemo(
    () => (targetRoot: string) => {
      const tracker = trustCheckRef.current;
      const mySeq = ++tracker.seq;
      void call(commands.projectTrustStatus(targetRoot)).then(
        (status) => {
          if (tracker.mounted && mySeq === tracker.seq && tracker.ownerRoot === targetRoot) {
            setOwnerTrust({ root: targetRoot, trusted: status.trusted });
          }
        },
        () => {
          if (tracker.mounted && mySeq === tracker.seq && tracker.ownerRoot === targetRoot) {
            setOwnerTrust({ root: targetRoot, trusted: false });
          }
        },
      );
    },
    [],
  );

  useEffect(() => {
    const tracker = trustCheckRef.current;
    tracker.ownerRoot = ownerRoot;
    if (!needsOwnerTrustCheck || !ownerRoot) return;
    fetchOwnerTrust(ownerRoot);
    const off = onIdeEvent("projectTrustChanged", () => {
      setOwnerTrust({ root: ownerRoot, trusted: null });
      fetchOwnerTrust(ownerRoot);
    });
    return () => {
      tracker.seq++;
      off();
    };
  }, [needsOwnerTrustCheck, ownerRoot, fetchOwnerTrust]);

  const resolvedOwnerTrust = ownerTrust && ownerTrust.root === ownerRoot ? ownerTrust.trusted : null;
  const ownerTrustChecking = needsOwnerTrustCheck && resolvedOwnerTrust === null;
  // Require a current, affirmative trust result for the file's owning project on BOTH auto and manual Run JSX.
  const ownerTrusted =
    project?.trusted === true && ownerRoot !== null && (needsOwnerTrustCheck ? resolvedOwnerTrust === true : true);
  const restricted = !ownerTrusted && !ownerTrustChecking;
  const canTrustProject = project !== null && (project.trusted === false || ownerRoot !== null);
  const liveActive =
    !virtualDoc &&
    ownerTrusted &&
    policy !== "off" &&
    (tabChoice === "run" || (tabChoice === undefined && policy === "trusted" && analysis.hasExecutableCode));
  const mdxTrusted = ownerTrusted && policy !== "off";
  const nativePreview = separate && (mdxTrusted || !inlineMedia);

  if (liveActive && !separate) {
    return (
      <LazyMdxLivePreview
        key={filePath}
        path={filePath}
        text={rawString}
        fontSize={Math.max(4, fontSize + fontZoom)}
        onExitLive={() => changeMdxMode(false)}
      />
    );
  }

  const trustOwner = () => {
    if (project?.trusted !== false && ownerRoot && ownerRoot !== project?.root) {
      const tracker = trustCheckRef.current;
      const mySeq = ++tracker.seq;
      setOwnerTrust({ root: ownerRoot, trusted: null });
      void call(commands.projectTrustSet(ownerRoot, true, false)).then(
        () => {
          if (tracker.mounted && mySeq === tracker.seq && tracker.ownerRoot === ownerRoot) {
            fetchOwnerTrust(ownerRoot);
          }
        },
        () => {
          if (tracker.mounted && mySeq === tracker.seq && tracker.ownerRoot === ownerRoot) {
            setOwnerTrust({ root: ownerRoot, trusted: false });
          }
        },
      );
      return;
    }
    void executeAction("project.trust");
  };

  const showBanner =
    !virtualDoc && policy !== "off" && (ownerTrusted || analysis.hasExecutableCode) && !(nativePreview && ownerTrusted);

  return (
    <div className={styles.mdxPreviewStack}>
      {showBanner && (
        <div className={styles.mdxBanner} role="status">
          <span className={styles.mdxBannerText}>
            {restricted ? (
              <T>Restricted Mode: trust the project to run JSX components in MDX preview.</T>
            ) : analysis.hasExecutableCode ? (
              <T>This MDX file contains JSX components or imports.</T>
            ) : (
              <T>Safe Mode</T>
            )}
          </span>
          <div className={styles.mdxBannerActions}>
            {restricted ? (
              canTrustProject ? (
                <Button size="small" onClick={trustOwner}>
                  <T>Trust Project</T>
                </Button>
              ) : null
            ) : ownerTrusted && !liveActive ? (
              <Button
                variant={analysis.hasExecutableCode ? "primary" : "secondary"}
                size="small"
                onClick={() => changeMdxMode(true)}
              >
                <T>Run JSX</T>
              </Button>
            ) : null}
          </div>
        </div>
      )}
      {!nativePreview && (
        <MarkdownPreview path={path} filePath={filePath} tabId={tabId} sync={sync} overrideSource={staticText} />
      )}
      {nativePreview && (
        <IsolatedMarkdownPreview
          path={path}
          filePath={filePath}
          tabId={tabId}
          sync={sync && !liveActive}
          shown={shown}
          mdx
          mdxTrusted={mdxTrusted}
          liveMdx={liveActive}
          onMdxModeChange={changeMdxMode}
          onInlineMedia={showInlineMedia}
          onFailure={onFailure}
        />
      )}
    </div>
  );
}

export function MarkdownPreview({
  path,
  filePath = path,
  tabId,
  sync,
  overrideSource,
  mdx = isMdxPath(filePath),
  nativeMdxMedia = false,
  findRequest,
  onContentReady,
  onSettled,
}: {
  path: string;
  filePath?: string;
  tabId: string;
  sync: boolean;
  overrideSource?: Text;
  mdx?: boolean;
  nativeMdxMedia?: boolean;
  findRequest?: number;
  onContentReady?: (text: Text) => void;
  onSettled?: (text: Text, preview: HTMLElement) => void;
}) {
  const shown = usePaneShown();
  const setPreviewHighlight = usePreviewHighlights();
  const project = useProject((s) => s.project);
  const allowedRoots = useMemo(() => previewRoots(project, path), [path, project]);
  const liveText = useLiveMarkdown((s) => s[path]?.text);
  const edit = useLiveMarkdown((s) => s[path]?.edit ?? null);
  const text = overrideSource ?? liveText;
  const fontZoom = useLiveMarkdown((s) => s[path]?.fontZoom ?? 0);
  const fontSize = useMarkdownPreviewFontSize();
  const zoomScale = Number((Math.max(4, fontSize + fontZoom) / fontSize).toFixed(4));
  const follower = useRef<ReturnType<typeof followMarkdownSource> | null>(null);
  const caretLine = useLiveMarkdown((s) => s[path]?.caretLine ?? 0);
  const caretSeq = useLiveMarkdown((s) => s[path]?.caretSeq ?? 0);
  const navSeq = useLiveMarkdown((s) => s[path]?.navSeq ?? 0);
  const find = useLiveMarkdown((s) => (sync ? (s[path]?.find ?? null) : null));
  const editorSelection = useLiveMarkdown((s) => s[path]?.editorSelection ?? "");
  const highlightSelection = useEditorPrefs().codeEditing.highlightSelection;
  const breaks = useMarkdownSoftLineBreaks() === "break";
  const nextSource = text ?? Text.empty;
  const render = useMemo(() => createMarkdownMarkupRenderer({ breaks }), [breaks]);
  const slot = editorController().slotFor(tabId);
  const [rendered, setRendered] = useState(() => ({
    source: nextSource,
    breaks,
    markup: previewMarkup(nextSource, render, slot?.live, breaks),
  }));
  const { source: renderedSource, breaks: renderedBreaks, markup } = rendered;
  const worker = useRef<ReturnType<typeof createPreviewWorker> | null>(null);
  useEffect(
    () => () => {
      worker.current?.dispose();
      worker.current = null;
    },
    [path, shown, breaks],
  );
  useEffect(() => {
    const modeChanged = renderedBreaks !== breaks;
    if (!shown || (!worker.current && nextSource === renderedSource && !modeChanged)) return;
    const parser = (worker.current ??= createPreviewWorker(
      render,
      (preview) => {
        (breaks ? previewMarkupCache.break : previewMarkupCache.standard).set(preview.source, preview.markup);
        setRendered({ ...preview, breaks });
      },
      rendered,
      breaks,
    ));
    parser.queue(
      nextSource,
      !modeChanged && edit?.after === nextSource ? edit : null,
      (source, block) => sync && sourceEditingBlock(slot?.live, source, block.line, block.endLine),
      modeChanged,
    );
  }, [nextSource, edit, rendered, renderedSource, renderedBreaks, render, breaks, shown, slot, sync]);

  const sourceOffsets = useMemo(() => {
    if (!sync) return undefined;
    const offsets = [0];
    for (let n = 2; n <= renderedSource.lines; n++) offsets.push(renderedSource.line(n).from);
    offsets.push(renderedSource.length);
    return offsets;
  }, [renderedSource, sync]);
  const hasMath =
    typeof markup === "string" ? hasMathMarkup(markup) : markup.some((block) => hasMathMarkup(block.html));
  const renderSvg = hasMath ? use(loadSvgRenderer()) : null;
  const ref = useRef<HTMLDivElement>(null);
  const linkRequest = useRef(0);
  /** Where the pointer went down, the selection before the browser started a new one, and whether it dragged since. */
  const pointerDown = useRef<{ x: number; y: number; selection: SelectionEnds | null; dragged: boolean } | null>(null);
  const mathFlight = useRef<ReturnType<typeof renderParallelMath>>(undefined);
  const blocks = useRef<ReturnType<typeof blocksOf>>([]);
  const theme = useSyncExternalStore(subscribeTheme, themeKey, () => "");
  const diagrams = useRef<Node[]>([]);
  const [graphicsDrawn, setGraphicsDrawn] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const seenCaret = useRef(caretSeq);
  const seenNav = useRef(navSeq);
  const cancelPulse = useRef<(() => void) | null>(null);
  const seenFindMatch = useRef<number | null>(null);
  /** scrollTop set by navigation, whose scroll event isn't the user's. */
  const scrolledTo = useRef<number | null>(null);
  /** The offset a mount restore clamped short of (content not drawn yet), retried on the next settle. */
  const restoreRetry = useRef<number | null>(null);
  const scrollFrame = useRef(0);
  /** `<details>` the reader opened or closed, by position: each edit re-renders them as written. */
  const toggled = useRef(new Map<number, boolean>());

  useLayoutEffect(() => {
    toggled.current.clear();
  }, [path]);
  useLayoutEffect(
    () => () => {
      linkRequest.current++;
    },
    [path, shown],
  );
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const view = slot?.live;
    const parked = view && parkedPreviews.get(view);
    if (view) parkedPreviews.delete(view);
    const cached = parked?.markup === markup && parked.breaks === renderedBreaks ? parked.root : null;
    if (cached !== root) {
      if (cached) {
        root.replaceChildren(...cached.children);
        const graphics = previewGraphics.get(cached);
        if (graphics) previewGraphics.set(root, graphics);
      } else {
        const previous = parked?.root ?? root;
        const previousContent = previous.firstElementChild;
        const patch =
          typeof markup !== "string" &&
          !markup.some((block) => hasMathMarkup(block.html) && declaresMathMacros(block.html));
        const content =
          patch && previousContent instanceof HTMLElement && hasPreviewBlocks(previousContent)
            ? previousContent
            : newPreviewContent(patch ? "" : markdownMarkupHtml(markup));
        if (patch) patchPreviewBlocks(content, markup);
        if (hasMath && content.querySelector("table")) markTableMath(content);
        previewGraphics.set(root, reusePreviewGraphics(content, previous));
        if (content.parentElement !== root) root.replaceChildren(content);
      }
    }
    const content = root.firstElementChild;
    if (hasMath && content instanceof HTMLElement) {
      const renderRemaining = () => {
        renderSvg?.(content);
        renderMath(content);
      };
      if (renderSvg) {
        const line = useLiveMarkdown.getState()[path]?.topLine ?? 0;
        const math = renderParallelMath(content, root, line, () => {
          renderRemaining();
          setGraphicsDrawn((n) => n + 1);
        });
        mathFlight.current = math;
        if (math && onContentReady) {
          content.setAttribute("data-equations-pending", "");
          void math.done.then(() => {
            if (mathFlight.current === math) content.removeAttribute("data-equations-pending");
          });
        }
      }
      if (!mathFlight.current) renderRemaining();
    }
    root.querySelectorAll("details").forEach((d, i) => {
      const open = toggled.current.get(i);
      if (open !== undefined) d.open = open;
    });
    blocks.current = blocksOf(root, renderedSource);
    invalidatePreviewIndex(root);
    return () => {
      mathFlight.current?.stop();
      mathFlight.current = undefined;
      content?.removeAttribute("data-equations-pending");
      if (view) parkedPreviews.set(view, { source: renderedSource, markup, root, breaks: renderedBreaks });
    };
  }, [markup, renderedSource, renderedBreaks, slot, renderSvg, hasMath, onContentReady, path]);

  const editingMarkdown = edit !== null;
  // Reuse cached diagrams before paint and keep their SVGs visible during source edits
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !shown) return;
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    const cancelSettling = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
    const settle = () => {
      if (!onSettled) return;
      cancelSettling();
      const ready = () => {
        cancelSettling();
        onSettled(renderedSource, root);
      };
      const afterMath = () => {
        if (!live) return;
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(ready);
        });
        timer = setTimeout(ready, 1000);
      };
      if (mathFlight.current) void mathFlight.current.done.then(afterMath);
      else afterMath();
    };
    if (!hasMermaid(root)) {
      settle();
      return () => {
        live = false;
        cancelSettling();
      };
    }
    const editor = slot?.live;
    let waiting = false;
    let pass: ReturnType<typeof renderMermaidIn> | undefined;
    const shouldDefer = (hasPrevious: boolean) => {
      if (!hasPrevious || !editor || !editingMarkdown || !sync) {
        return false;
      }
      return (
        nextSource !== renderedSource ||
        (!overrideSource && editor.state.doc !== renderedSource) ||
        editor.contentDOM.ownerDocument.activeElement === editor.contentDOM
      );
    };
    const draw = () => {
      pass?.cancel();
      waiting = false;
      const next = renderMermaidIn(root, diagrams.current, (hasPrevious) => {
        if (!shouldDefer(hasPrevious)) return false;
        waiting = true;
        return true;
      });
      pass = next;
      if (next.async) {
        void next.done.then(
          () => {
            if (!live || pass !== next) return;
            setGraphicsDrawn((n) => n + 1);
            settle();
          },
          () => {
            if (live && pass === next) settle();
          },
        );
      } else {
        settle();
      }
    };
    const resume = () => {
      if (!live) return;
      worker.current?.flush();
      if (waiting && !shouldDefer(true)) draw();
    };
    const afterBlur = () => queueMicrotask(resume);
    const off = useLiveMarkdown.subscribe((next, previous) => {
      if (next[path]?.caretSeq !== previous[path]?.caretSeq) queueMicrotask(resume);
    });
    editor?.dom.addEventListener("focusout", afterBlur);
    draw();
    return () => {
      live = false;
      pass?.cancel();
      cancelSettling();
      off();
      editor?.dom.removeEventListener("focusout", afterBlur);
    };
  }, [editingMarkdown, markup, nextSource, onSettled, overrideSource, path, renderedSource, shown, slot, sync, theme]);

  // Images and code highlighting after each render.
  useEffect(() => {
    const root = ref.current;
    if (!root || !shown) return;
    let live = true;
    const size = (img: HTMLImageElement, intrinsic?: { w: number; h: number } | null) =>
      applyImageZoomWidth(img, intrinsic, img.closest<HTMLElement>(`.${IMAGE_ZOOM}`) ?? img);
    const resetImageSize = (img: HTMLImageElement) => {
      const box = img.closest<HTMLElement>(`.${IMAGE_ZOOM}`) ?? img;
      delete img.dataset.naturalWidth;
      delete box.dataset.naturalWidth;
      box.style.removeProperty("--image-width");
    };
    const bindImageUrl = (img: HTMLImageElement, url: string, asyncLoad: boolean) => {
      const changed = img.getAttribute("src") !== url;
      if (changed && img.hasAttribute("src")) {
        resetImageSize(img);
        size(img);
      }
      const svgSize = svgDataUrlSize(url);
      if (svgSize && size(img, svgSize) && asyncLoad) {
        setGraphicsDrawn((n) => n + 1);
      }
      img.onload = () => {
        if (!live) return;
        if (!img.hasAttribute("data-natural-width") && img.naturalWidth > 0 && img.naturalHeight > 0) {
          if (size(img, { w: img.naturalWidth, h: img.naturalHeight })) {
            setGraphicsDrawn((n) => n + 1);
          }
        } else if (asyncLoad) {
          setGraphicsDrawn((n) => n + 1);
        }
      };
      if (changed) img.src = url;
      // Only trust synchronous naturalWidth when `src` did not change: right after assigning a new `src`,
      // browsers still report the previous image's `complete` / `naturalWidth` until the new decode finishes.
      if (
        !changed &&
        !img.hasAttribute("data-natural-width") &&
        img.complete &&
        img.naturalWidth > 0 &&
        img.naturalHeight > 0
      ) {
        size(img, { w: img.naturalWidth, h: img.naturalHeight });
      }
    };
    const images = createPreviewImageLoader(
      (img, url) => {
        img.classList.remove(styles.blocked!);
        bindImageUrl(img, url, true);
      },
      (img) => {
        resetImageSize(img);
        img.removeAttribute("src");
        img.classList.add(styles.blocked!);
        setGraphicsDrawn((n) => n + 1);
      },
    );
    const imgs = [...root.querySelectorAll<HTMLImageElement>("img[data-src]")];
    imgs.forEach((img) => {
      attachImagePanZoom(img);
      size(img);
      const src = img.dataset.src ?? "";
      if (/^data:image\//i.test(src)) {
        bindImageUrl(img, src, false);
        return;
      }
      if (mdx && !onSettled && src.trim().startsWith("/")) {
        void resolveDocsRootAssetPath(filePath, src, allowedRoots).then((resolved) => {
          if (!live) return;
          if (resolved) {
            images.load(img, resolved);
            return;
          }
          const target = resolveLink(filePath, src);
          if (target?.kind === "file") images.load(img, target.path);
          else img.classList.add(styles.blocked!);
        });
        return;
      }
      const target = resolveLink(filePath, src);
      if (target?.kind !== "file") {
        img.classList.add(styles.blocked!);
        img.title = "Remote images are not loaded";
        return;
      }
      if (onSettled) {
        void requestPreviewImage(target.path, mdx && src.trim().startsWith("/") ? src : undefined).then(
          (url) => {
            if (live) bindImageUrl(img, url, true);
          },
          () => {
            if (live) img.classList.add(styles.blocked!);
          },
        );
      } else {
        images.load(img, target.path);
      }
    });
    const mediaUrls = new Map<string, Promise<string | null>>();
    const mediaEls = [...root.querySelectorAll<HTMLMediaElement>("video[data-src], audio[data-src]")];
    mediaEls.forEach((media) => {
      const src = media.dataset.src ?? "";
      if (/^data:(?:video|audio)\//i.test(src)) {
        if (!media.getAttribute("preload")) media.preload = "metadata";
        if (media.getAttribute("src") !== src) media.src = src;
        return;
      }
      if (nativeMdxMedia) {
        let pending = mediaUrls.get(src);
        if (!pending) {
          pending = isolatedMdx
            .media(src)
            .then((data) => {
              if (!live || !data) return null;
              return URL.createObjectURL(new Blob([data.bytes], { type: data.mime }));
            })
            .catch(() => null);
          mediaUrls.set(src, pending);
        }
        void pending.then((url) => {
          if (!live) return;
          if (url) {
            if (!media.getAttribute("preload")) media.preload = "metadata";
            media.src = url;
            setGraphicsDrawn((n) => n + 1);
          } else media.classList.add(styles.blocked!);
        });
        return;
      }
      const loadMediaPath = (targetPath: string) => {
        mediaBlobUrl(targetPath).then(
          (blobUrl) => {
            if (!live) return;
            if (!media.getAttribute("preload")) media.preload = "metadata";
            if (media.getAttribute("src") !== blobUrl) {
              media.src = blobUrl;
              setGraphicsDrawn((n) => n + 1);
            }
          },
          () => live && media.classList.add(styles.blocked!),
        );
      };
      if (mdx && src.trim().startsWith("/")) {
        void resolveDocsRootAssetPath(filePath, src, allowedRoots).then((resolved) => {
          if (!live) return;
          if (resolved) {
            loadMediaPath(resolved);
            return;
          }
          const target = resolveLink(filePath, src);
          if (target?.kind === "file") loadMediaPath(target.path);
          else media.classList.add(styles.blocked!);
        });
        return;
      }
      const target = resolveLink(filePath, src);
      if (target?.kind !== "file") {
        media.classList.add(styles.blocked!);
        media.title = "Remote media is not loaded";
        return;
      }
      loadMediaPath(target.path);
    });
    root.querySelectorAll<HTMLVideoElement>("video[data-poster]").forEach((video) => {
      const poster = video.dataset.poster ?? "";
      if (/^data:image\//i.test(poster)) {
        video.poster = poster;
        return;
      }
      if (nativeMdxMedia) {
        const target = resolveLink(filePath, poster);
        if (target?.kind === "file") {
          void requestPreviewImage(target.path, poster.trim().startsWith("/") ? poster : undefined)
            .then((url) => {
              if (live) video.poster = url;
            })
            .catch(() => {});
        }
        return;
      }
      if (mdx && poster.trim().startsWith("/")) {
        void resolveDocsRootAssetPath(filePath, poster, allowedRoots).then((resolved) => {
          if (live && resolved) {
            void imageUrl(resolved).then((url) => {
              if (live) video.poster = url;
            });
          }
        });
        return;
      }
      const target = resolveLink(filePath, poster);
      if (target?.kind === "file") {
        void imageUrl(target.path).then((url) => {
          if (live) video.poster = url;
        });
      }
    });
    root.querySelectorAll<HTMLElement>("pre > code").forEach((code) => {
      const pre = code.parentElement!;
      const src = (code.textContent ?? "").replace(/\n+$/, "");
      if (isRenderedFence(pre)) attachCodeCopy(pre, src);
      if (code.closest(MERMAID_SELECTOR) || highlightedCode.has(code)) return;
      highlightedCode.add(code);
      const lang = [...code.classList].find((c) => c.startsWith("language-"))?.slice("language-".length) ?? null;
      code.textContent = src;
      void highlightInto(code, src, lang);
    });
    return () => {
      live = false;
      images.dispose();
      for (const pending of mediaUrls.values())
        void pending.then((url) => {
          if (url) URL.revokeObjectURL(url);
        });
      for (const img of imgs) img.onload = null;
    };
  }, [allowedRoots, filePath, markup, mdx, nativeMdxMedia, onSettled, shown]);

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !sync || !shown) return;
    const follow = followMarkdownSource(path, root, (line) =>
      line <= 0 ? 0 : previewOffsetForLine(blocks.current, line, root.scrollHeight, sourceOffsets),
    );
    follower.current = follow;
    return () => {
      follow.dispose();
      follower.current = null;
    };
  }, [path, shown, sync, sourceOffsets]);

  useLayoutEffect(() => {
    follower.current?.align();
  }, [path, sync, markup, sourceOffsets, graphicsDrawn, fontZoom, fontSize]);

  useEffect(() => {
    const root = ref.current;
    if (!root || !window.IntersectionObserver || !window.ResizeObserver) return;
    let width = 0;
    let settled = 0;
    let viewportWidth = root.clientWidth;
    let visibilityPaused = false;
    const visibility = new IntersectionObserver(
      (entries) => {
        // Changing which blocks use the live width can move the anchor between resize passes.
        if (width !== settled || root.clientWidth !== viewportWidth) {
          visibilityPaused = true;
          return;
        }
        for (const entry of entries) entry.target.toggleAttribute("data-in-viewport", entry.isIntersecting);
      },
      { root, rootMargin: "100% 0px" },
    );
    const containerSelector = ":scope > [data-preview-blocks]";
    let container: Element | null = null;
    const observeBlocks = () => {
      const next = root.querySelector(containerSelector);
      if (next !== container) {
        container = next;
        replaced.disconnect();
        replaced.observe(root, { childList: true });
        if (container) replaced.observe(container, { childList: true });
      }
      visibility.disconnect();
      for (const block of container?.children ?? []) {
        if (block.hasAttribute("data-line")) visibility.observe(block);
      }
    };
    const replaced = new MutationObserver((records) => {
      if (records.some((record) => record.target === root)) {
        observeBlocks();
        return;
      }
      for (const record of records) {
        for (const block of record.removedNodes) {
          if (block instanceof Element) visibility.unobserve(block);
        }
        for (const block of record.addedNodes) {
          if (block instanceof Element && block.hasAttribute("data-line")) visibility.observe(block);
        }
      }
    });
    replaced.observe(root, { childList: true });
    observeBlocks();

    let timer: number | undefined;
    let restoredTop: number | undefined;
    let anchor: { line: number; within: number; atBottom: boolean } | undefined;
    const rememberPosition = () => {
      const top = root.scrollTop;
      if (root.clientWidth !== viewportWidth || top === restoredTop) return;
      restoredTop = undefined;
      const end = root.scrollHeight;
      const line = previewLineAtOffset(blocks.current, top);
      anchor =
        top > 0
          ? {
              line,
              within: top - previewOffsetForLine(blocks.current, line, end),
              atBottom: top + root.clientHeight >= end - 1,
            }
          : undefined;
    };
    const restorePosition = () => {
      if (anchor) {
        root.scrollTop = anchor.atBottom
          ? root.scrollHeight
          : previewOffsetForLine(blocks.current, anchor.line, root.scrollHeight) + anchor.within;
        restoredTop = root.scrollTop;
      }
      viewportWidth = root.clientWidth;
      if (width === settled) {
        follower.current?.resume();
        if (visibilityPaused) {
          visibilityPaused = false;
          observeBlocks();
        }
      }
    };
    const apply = () => {
      if (!width || width === settled) return;
      const initial = !settled;
      settled = width;
      root.removeAttribute("data-constrain-blocks");
      root.style.setProperty("--markdown-block-width", `${width}px`);
      const follow = follower.current;
      if (initial && follow) follow.align();
      else restorePosition();
    };
    const schedule = () => {
      if (width === settled) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!document.querySelector('[data-drag-cursor-surface$="resize"], [data-separator="active"]')) apply();
      }, 150);
    };
    // When a resize starts, the blocks in and near the viewport by their position: they reflow
    // live even where the observer has not reported them (yet).
    const markVisible = () => {
      const top = root.scrollTop - root.clientHeight;
      const bottom = root.scrollTop + 2 * root.clientHeight;
      for (const block of root.querySelectorAll<HTMLElement>(":scope > [data-preview-blocks] > [data-line]")) {
        if (block.offsetTop > bottom) break;
        if (block.offsetTop + block.offsetHeight >= top) block.toggleAttribute("data-in-viewport", true);
      }
    };
    const sizes = new ResizeObserver(([entry]) => {
      if (!entry || width === entry.contentRect.width) return;
      width = entry.contentRect.width;
      if (settled && width !== settled) markVisible();
      root.toggleAttribute("data-constrain-blocks", width < settled);
      if (!settled) apply();
      else {
        // Visible blocks reflow at the new width before ResizeObserver runs.
        follower.current?.pause();
        restorePosition();
        schedule();
      }
    });
    rememberPosition();
    root.addEventListener("scroll", rememberPosition, { passive: true });
    sizes.observe(root);
    document.addEventListener("pointerup", schedule, true);
    document.addEventListener("pointercancel", schedule, true);
    window.addEventListener("blur", schedule);
    return () => {
      visibility.disconnect();
      replaced.disconnect();
      sizes.disconnect();
      window.clearTimeout(timer);
      root.removeEventListener("scroll", rememberPosition);
      document.removeEventListener("pointerup", schedule, true);
      document.removeEventListener("pointercancel", schedule, true);
      window.removeEventListener("blur", schedule);
      root.style.removeProperty("--markdown-block-width");
      root.removeAttribute("data-constrain-blocks");
      follower.current?.resume();
    };
  }, []);

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const measure = () => setContentHeight(root.scrollHeight);
    measure();
    root.addEventListener("toggle", measure, true);
    return () => root.removeEventListener("toggle", measure, true);
  }, [markup, graphicsDrawn, fontZoom, fontSize]);

  // Restore Preview Only after a mode change or eviction from the kept tabs.
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const onScroll = () => {
      // A clamped restore keeps the saved offset until it is applied in full.
      if (restoreRetry.current !== null && Math.abs(root.scrollTop - (scrolledTo.current ?? -1)) < 1) return;
      publishPreviewTop(path, root.scrollTop);
      if (onSettled) reportPreview({ type: "scroll", top: root.scrollTop }).catch(() => {});
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => root.removeEventListener("scroll", onScroll);
  }, [path, onSettled]);

  // Restore it on mount; in split mode the sync effect positions the preview.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || sync) return;
    const saved = useLiveMarkdown.getState()[path]?.previewTop ?? 0;
    if (saved <= 0) return;
    root.scrollTop = saved;
    scrolledTo.current = root.scrollTop;
    // Images and diagrams draw after this first paint; a clamped offset is
    // applied again by the settle effect below.
    restoreRetry.current = root.scrollTop < saved ? saved : null;
  }, [path, sync]);

  // A restore that clamped to the not-yet-drawn document is applied again on
  // each settle, until it fits or a scroll hands the position back to the reader.
  useLayoutEffect(() => {
    const root = ref.current;
    const saved = restoreRetry.current;
    if (!root || sync || saved === null) return;
    if (scrolledTo.current === null) {
      restoreRetry.current = null;
      return;
    }
    root.scrollTop = saved;
    scrolledTo.current = root.scrollTop;
    if (root.scrollTop >= saved) restoreRetry.current = null;
  }, [markup, graphicsDrawn, fontZoom, fontSize, path, sync]);

  // Preview only: go where the hidden editor's caret was sent (Structure, Go to Symbol, Back/Forward…).
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !shown || caretSeq === seenCaret.current) return;
    // First-open navigation can arrive before the destination’s Markdown is rendered.
    if (!sync && renderedSource !== text) return;
    seenCaret.current = caretSeq;
    const navigated = navSeq !== seenNav.current;
    seenNav.current = navSeq;
    if (sync) return;
    if (find && find.currentMatchIndex >= 0) {
      const { current } = findPreviewMatches(root, find);
      if (current) {
        openDetailsContaining(current, root, toggled.current);
        if (revealPreviewRange(current, root)) {
          scrolledTo.current = root.scrollTop;
          restoreRetry.current = null;
          setShownLine(path, caretLine);
          return;
        }
      }
    }
    // Back / Forward return to the line on screen: keep the restored offset within it.
    if (previewLineAtOffset(blocks.current, root.scrollTop) !== caretLine) {
      root.scrollTop = previewOffsetForLine(blocks.current, caretLine, root.scrollHeight);
      scrolledTo.current = root.scrollTop;
      restoreRetry.current = null;
    }
    setShownLine(path, caretLine);
    if (navigated) cancelPulse.current = pulsePreviewLine(root, caretLine, styles.navPulse ?? "");
  }, [caretSeq, caretLine, navSeq, shown, sync, path, find, renderedSource, text]);

  // Search (⌘F) and selection occurrence highlights in the preview.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !shown) return;
    const applyFind = () => {
      if (!find) {
        seenFindMatch.current = null;
        setPreviewHighlight(FIND_HIGHLIGHT, root, []);
        setPreviewHighlight(FIND_CURRENT_HIGHLIGHT, root, []);
        return;
      }
      const { ranges, current } = findPreviewMatches(root, find);
      if (current) {
        openDetailsContaining(current, root, toggled.current);
        if (seenFindMatch.current !== find.currentMatchIndex) {
          seenFindMatch.current = find.currentMatchIndex;
          if (revealPreviewRange(current, root) && !sync) {
            scrolledTo.current = root.scrollTop;
            restoreRetry.current = null;
          }
        }
      } else {
        seenFindMatch.current = find.currentMatchIndex;
      }
      setPreviewHighlight(FIND_HIGHLIGHT, root, current ? ranges.filter((r) => r !== current) : ranges);
      setPreviewHighlight(FIND_CURRENT_HIGHLIGHT, root, current ? [current] : []);
    };
    const applySelection = () => {
      if (!highlightSelection) {
        publishPreviewSelection(path, "");
        setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, []);
        return;
      }
      const domSel = previewSelectionOf(root);
      if (domSel) {
        publishPreviewSelection(path, domSel.text);
        setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, selectionMatchesInNode(root, domSel.text, domSel.range));
        return;
      }
      publishPreviewSelection(path, "");
      if (editorSelection) {
        setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, selectionMatchesInNode(root, editorSelection, null));
        return;
      }
      setPreviewHighlight(SELECTION_MATCH_HIGHLIGHT, root, []);
    };
    const applyAll = () => {
      applySelection();
      applyFind();
    };
    applyAll();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      invalidatePreviewIndex(root);
      clearTimeout(timer);
      timer = setTimeout(applyAll, 120);
    });
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    document.addEventListener("selectionchange", applySelection);
    root.addEventListener("toggle", applyAll, true);
    return () => {
      if (observer.takeRecords().length) invalidatePreviewIndex(root);
      observer.disconnect();
      clearTimeout(timer);
      document.removeEventListener("selectionchange", applySelection);
      root.removeEventListener("toggle", applyAll, true);
    };
  }, [markup, path, shown, sync, find, editorSelection, highlightSelection, setPreviewHighlight]);

  useEffect(() => {
    const root = ref.current;
    return () => {
      cancelPulse.current?.();
      cancelPulse.current = null;
      if (root) invalidatePreviewIndex(root);
      publishPreviewSelection(path, "");
    };
  }, [path]);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const zoomPreview = (delta: number) => {
      if (onSettled) reportPreview({ type: "zoom", delta }).catch(() => {});
      else stepMarkdownPreviewFontZoom(path, root, delta);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const delta = previewFontZoomStep(event);
      if (!delta) return;
      event.preventDefault();
      event.stopPropagation();
      zoomPreview(delta);
    };
    const onWheel = (e: WheelEvent) => {
      if (!editorPrefs().general.wheelZoom) return;
      const zoom = wheelZoomStep(e);
      if (zoom === null) return;
      // a zoomed-in diagram or image keeps the wheel for its own zoom
      if ((e.target as Element | null)?.closest?.('[data-zoomed="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      if (zoom) zoomPreview(zoom);
    };
    const onPreviewWheel = (e: WheelEvent) => {
      if (
        e.defaultPrevented ||
        !e.cancelable ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.shiftKey ||
        e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ||
        !e.deltaY ||
        Math.abs(e.deltaY) < Math.abs(e.deltaX)
      )
        return;
      const max = root.scrollHeight - root.clientHeight;
      if (max <= root.clientHeight || (e.deltaY > 0 ? root.scrollTop >= max : root.scrollTop <= 0)) return;
      for (let el = e.target instanceof Element ? e.target : null; el && el !== root; el = el.parentElement) {
        // A code block's last line can overflow it by a pixel; that doesn't make it a vertical scroller.
        const vertical =
          el.scrollHeight - el.clientHeight > 1 &&
          (e.deltaY > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0);
        if (!vertical && (!e.deltaX || el.scrollWidth <= el.clientWidth)) continue;
        const style = getComputedStyle(el);
        if (
          (vertical && /^(auto|scroll)$/.test(style.overflowY)) ||
          (e.deltaX && el.scrollWidth > el.clientWidth && /^(auto|scroll)$/.test(style.overflowX))
        )
          return;
      }
      // WebKit decides on the first wheel event whether it can scroll ahead of paint for the entire gesture.
      e.preventDefault();
      // Set the offsets rather than scrollBy: WebKit's compositor can fall behind a run of
      // scrollBy calls and show a stale offset whose content was never painted.
      root.scrollLeft += e.deltaX;
      root.scrollTop += e.deltaY;
    };
    root.addEventListener("wheel", onPreviewWheel, { passive: false });
    root.addEventListener("wheel", onWheel, { capture: true, passive: false });
    if (onSettled) root.addEventListener("keydown", onKeyDown);
    const release = registerFontZoomSurface(root, (delta) => stepMarkdownPreviewFontZoom(path, root, delta));
    return () => {
      root.removeEventListener("wheel", onWheel, { capture: true });
      root.removeEventListener("wheel", onPreviewWheel);
      if (onSettled) root.removeEventListener("keydown", onKeyDown);
      release();
      const focused = document.activeElement;
      if (!focused || focused === document.body || root.contains(focused)) setContext("markdownPreviewFocus", false);
    };
  }, [path, onSettled]);

  // Preview only: the line on screen when shown, then as the user scrolls;
  // cleared when the editor is back or the preview goes away.
  useEffect(() => {
    const root = ref.current;
    if (!root || sync || !shown) return;
    const line = previewLineAtOffset(blocks.current, root.scrollTop);
    setShownLine(path, line);
    if (onSettled) reportPreview({ type: "shownLine", line }).catch(() => {});
    return () => setShownLine(path, null);
  }, [onSettled, sync, path, shown]);
  useEffect(() => () => cancelAnimationFrame(scrollFrame.current), []);

  const onScroll = () => {
    const root = ref.current;
    if (!root || sync || scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      const own = scrolledTo.current !== null && Math.abs(root.scrollTop - scrolledTo.current) < 1;
      if (own) return;
      scrolledTo.current = null;
      restoreRetry.current = null;
      const line = previewLineAtOffset(blocks.current, root.scrollTop);
      setShownLine(path, line);
      if (onSettled) reportPreview({ type: "shownLine", line }).catch(() => {});
    });
  };

  const recordPreviewLine = (line: number, userEvent: "select.pointer" | "select.reveal", revealEditor: boolean) => {
    const view =
      slot?.live ?? editorsFor(path).find((ed) => ed.tabId === tabId)?.view ?? editorsFor(path)[0]?.view ?? null;
    if (!view) return false;
    const targetLine = Math.max(0, Math.min(view.state.doc.lines - 1, Math.floor(line)));
    const pos = view.state.doc.line(targetLine + 1).from;
    if (!sync) setShownLine(path, targetLine);
    view.dispatch({
      selection: EditorSelection.cursor(pos),
      ...(sync && revealEditor ? { effects: EditorView.scrollIntoView(pos, { y: "center" }) } : {}),
      userEvent,
      annotations: previewClickNavigation.of(true),
    });
    return true;
  };

  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const root = ref.current;
    const el = e.target instanceof Element ? e.target : e.target instanceof Node ? e.target.parentElement : null;
    const a = el?.closest<HTMLAnchorElement>("a[href]") ?? null;
    if (!a) {
      const details = el?.closest("summary")?.parentElement;
      if (details instanceof HTMLDetailsElement && root) {
        toggled.current.set([...root.querySelectorAll("details")].indexOf(details), !details.open);
        return;
      }
      if (!root || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      // In Split mode the source editor keeps its own caret: a click in the preview is reading, not navigating.
      if (sync) return;
      // The click ending a drag or double-click selection is reading too, and recording it would let
      // CodeMirror move the DOM selection into the hidden editor, dropping the selected text. A plain
      // click on an older selection still records: the browser collapses that one only after the click.
      const selection = document.getSelection();
      const down = pointerDown.current;
      if (
        selection &&
        !selection.isCollapsed &&
        root.contains(selection.anchorNode) &&
        (e.detail > 1 || down?.dragged || !sameSelectionEnds(selectionEnds(selection), down?.selection ?? null))
      )
        return;
      const clickedLine = previewLineAtClick(root, blocks.current, el, e.clientY, renderedSource.lines);
      if (clickedLine !== null) recordPreviewLine(clickedLine, "select.pointer", true);
      return;
    }
    e.preventDefault();
    const rawHref = a.getAttribute("href") ?? "";
    const target = resolveLink(filePath, rawHref);
    if (!target) return;
    const request = ++linkRequest.current;
    const originLine = root ? previewLineAtClick(root, blocks.current, a, e.clientY, renderedSource.lines) : null;
    const scrollTo = (id: string) => {
      if (!root) return;
      const anchor =
        root.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`) ??
        root.querySelector<HTMLElement>(`[id="${CSS.escape(ANCHOR_PREFIX + slugify(id))}"]`);
      if (originLine !== null) recordPreviewLine(originLine, "select.pointer", false);
      anchor?.scrollIntoView();
      if (!sync) {
        scrolledTo.current = root.scrollTop;
        restoreRetry.current = null;
      }
      const destLine =
        (anchor
          ? previewLineAtClick(root, blocks.current, anchor, anchor.getBoundingClientRect().top, renderedSource.lines)
          : null) ?? headingLine(renderedSource.toString(), id);
      if (destLine !== null) {
        recordPreviewLine(destLine, "select.reveal", true);
        if (!sync) cancelPulse.current = pulsePreviewLine(root, destLine, styles.navPulse ?? "");
      }
    };
    if (target.kind === "anchor") scrollTo(target.id);
    else if (target.kind === "file" && target.path === filePath && target.anchor) scrollTo(target.anchor);
    else if (onSettled) {
      const docsHref = mdx && rawHref.trim().startsWith("/") ? rawHref : undefined;
      void reportPreview({ type: "navigate", target, docsHref }).catch(() => {});
    } else {
      if (target.kind === "file" && originLine !== null) {
        if (sync && slot) editorController().recordClickedLine(slot, originLine);
        else recordPreviewLine(originLine, "select.pointer", false);
      }
      const docsLink =
        mdx && rawHref.trim().startsWith("/") ? { filePath, href: rawHref, roots: allowedRoots } : undefined;
      void navigatePreviewLink(target, () => request === linkRequest.current, docsLink);
    }
  };

  useEffect(() => {
    if (!shown || !onContentReady) return;
    const math = mathFlight.current;
    if (!math) {
      onContentReady(renderedSource);
      return;
    }
    let live = true;
    void math.first.then(() => {
      if (live) onContentReady(renderedSource);
    });
    return () => {
      live = false;
    };
  }, [onContentReady, renderedSource, shown]);

  return (
    <div className={styles.previewStack}>
      <PreviewFind root={ref} shown={shown} native={!!onSettled} previewOnly={!sync} request={findRequest} />
      <div className={styles.previewPane}>
        <div
          ref={ref}
          className={clsx(styles.preview, hideNativeScrollbar, selectableText)}
          style={
            {
              "--markdown-preview-font-size": `${fontSize}px`,
              "--markdown-font-zoom": `${fontZoom}px`,
              "--markdown-zoom-scale": String(zoomScale),
            } as CSSProperties
          }
          tabIndex={-1}
          role="document"
          aria-label={tx("Markdown preview")}
          onFocus={() => setContext("markdownPreviewFocus", true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("markdownPreviewFocus", false);
          }}
          onMouseDown={(e) => {
            pointerDown.current = {
              x: e.clientX,
              y: e.clientY,
              selection: selectionEnds(document.getSelection()),
              dragged: false,
            };
          }}
          onMouseMove={(e) => {
            // Same threshold as the editor's own drag detection (caretGlide in prefs.ts).
            const down = pointerDown.current;
            if (down && e.buttons & 1 && Math.hypot(e.clientX - down.x, e.clientY - down.y) > POINTER_DRAG_SLOP)
              down.dragged = true;
          }}
          onClick={onClick}
          onScroll={onScroll}
        />
        <Scrollbar target={ref} contentHeight={contentHeight} />
      </div>
    </div>
  );
}

type SelectionEnds = Pick<Selection, "anchorNode" | "anchorOffset" | "focusNode" | "focusOffset">;

const selectionEnds = (s: Selection | null): SelectionEnds | null =>
  s && { anchorNode: s.anchorNode, anchorOffset: s.anchorOffset, focusNode: s.focusNode, focusOffset: s.focusOffset };

const sameSelectionEnds = (a: SelectionEnds | null, b: SelectionEnds | null) =>
  a?.anchorNode === b?.anchorNode &&
  a?.anchorOffset === b?.anchorOffset &&
  a?.focusNode === b?.focusNode &&
  a?.focusOffset === b?.focusOffset;

function newPreviewContent(html: string): HTMLElement {
  const content = document.createElement("div");
  content.dataset.previewBlocks = "";
  if (html) content.innerHTML = html;
  return content;
}

function sourceEditingBlock(
  editor: EditorView | null | undefined,
  rendered: Text,
  line: number,
  endLine: number,
): boolean {
  if (!editor) return false;
  if (editor.state.doc !== rendered) return true;
  if (editor.contentDOM.ownerDocument.activeElement !== editor.contentDOM) return false;
  const caret = editor.state.doc.lineAt(editor.state.selection.main.head).number - 1;
  return caret >= line && caret < endLine;
}
