/**
 * A plugin's web view (`web = "web/index.html"` on a view or custom editor):
 * a page shipped in the plugin package, loaded from the `openidea-plugin`
 * scheme into an `<iframe sandbox="allow-scripts">`. The frame is an opaque
 * origin with no network and no IDE API; the desktop serves only the files
 * under the page's directory, with a CSP of their own, and injects the bridge
 * (`frame-bridge.js`). Through it, and only it, the page:
 *
 * - follows the IDE theme;
 * - exchanges messages with the plugin's code, when it has any;
 * - reads and edits the document of the custom editor it is (versioned edits
 *   that join the document's undo history, Save and dirty state);
 * - as an editor panel, follows and scrolls its group's text editor (`openidea.editor`);
 * - asks the user to save or open a file (the IDE's dialogs: the user picks
 *   the path, the page never names one);
 * - uses the clipboard, when the plugin was granted `clipboard`;
 * - passes on IDE shortcuts it doesn't handle itself (Save, Close…).
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { tx } from "@/platform/i18n";
import { isTauri } from "@/platform/ipc";
import { dispatchForwardedKey } from "@/platform/keymap";
import { guessOs } from "@/platform/osInfo";
import { useProject } from "@/platform/project";
import { bindFrameMessages, postToFrame } from "@/platform/popupFrame";
import { isWebMode } from "@/platform/webBridge";
import { EmptyState, Spinner } from "@/ui";
import { PopupDocument } from "@/ui/popupDocument";
import {
  editorService,
  registerFontZoomSurface,
  setEditorOutline,
  type EditorOutlineNode,
  usePaneShown,
} from "@/workbench/contributions";
import { notifyFocusElement } from "@/workbench/focus";
import { ToolWindowCornerActions, useOwnToolWindowHeader } from "@/workbench/toolwindows/ToolWindows";
import { pluginsBackend, type FileFilter } from "../backend";
import { errorText, usePlugins } from "../store";
import { FRAME_TAG, HEADERLESS_CORNER_INSET, frameTheme, frameThemeMessage, useFrameThemeUpdates } from "./frame";
import { syncContentTabSession } from "./contentSession";
import {
  PLUGIN_CONTENT_EDITOR_KIND,
  contentTabData,
  contentTabKey,
  handleContentTabReplyText,
  openPluginDiffRequest,
  registerContentTabSender,
} from "./contentTab";
import { PLUGIN_LOG_EDITOR_KIND } from "./logEditorKind";
import { logTabData } from "./logTab";
import { webPtyBackend } from "./ptyBackend";
import { onViewMessage } from "./viewStore";
import { ptyBridge } from "./ptyBridge";
import { installWebViewFileDrop } from "./webviewFileDrop";
import styles from "./PluginView.module.css";

/** One change of a document, in UTF-16 offsets of the text it applies to. */
export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

export interface DocumentState {
  version: number;
  text: string;
}

/** The document a web custom editor shows, as its frame sees it. */
export interface FrameDocument {
  /** `name` is the file's name, without its directory. */
  read(): DocumentState & { readOnly: boolean; name: string };
  /** The bytes of the file on disk, for binary documents (read-only, so the disk is current). */
  bytes(): Promise<Uint8Array>;
  size?(): Promise<number>;
  readRange?(offset: number, length: number): Promise<Uint8Array>;
  /** The language id the text editor would use for a binary document's file. */
  resolveLanguage?(): Promise<string>;
  /** Applies the frame's edits as one change; throws `stale` when not at `version`. Returns the new version. */
  edit(version: number, changes: readonly TextChange[]): number;
  /** Changes made other than through `edit` (the text editor, Undo, other windows). */
  subscribe(listener: (state: DocumentState) => void): () => void;
}

/** What `openidea.editor.get()` returns. */
export interface EditorTarget {
  path: string;
  language: string;
  version: number;
  lineCount: number;
  /** The columns a tab takes, as the editor expands it. */
  tabSize: number;
}

/** What `openidea.editor.viewport()` returns: 0-based lines, fractional within a line. */
export interface EditorViewport {
  firstLine: number;
  lastLine: number;
  lineCount: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface HighlightSpan {
  from: number;
  to: number;
  color: string;
}

/** One problem of the marker bar, as `openidea.editor.problems()` returns it: 0-based lines. */
export interface EditorProblem {
  line: number;
  /** The last line the problem covers (`line` for most). */
  lastLine: number;
  severity: "error" | "warning" | "weakWarning";
}

/** A fold, as `openidea.editor.folded()` returns it: 0-based lines. */
export interface EditorFold {
  /** The line that stays visible, showing the placeholder. */
  fromLine: number;
  /** The last line the fold hides. */
  toLine: number;
}

/** A VCS change of the change-marker lane, as `openidea.editor.changes()` returns it: 0-based lines. */
export interface EditorChange {
  line: number;
  /** The last changed line; `line` for a deletion, marked on the line the deleted text was above. */
  lastLine: number;
  kind: "added" | "modified" | "deleted";
}

/** A position in the document: 0-based line, UTF-16 column. */
export interface EditorPosition {
  line: number;
  column: number;
}

/** A selection, as `openidea.editor.selections()` returns it; the caret is one whose `anchor` equals `head`. */
export interface EditorSelection {
  anchor: EditorPosition;
  head: EditorPosition;
}

/** What `openidea.editor.onLayout` hears: the folds, and whether long lines wrap. */
export interface EditorLayout {
  folded: EditorFold[];
  softWrap: boolean;
}

export type FrameEditorEvent =
  | { editor: "target"; value: EditorTarget | null }
  | { editor: "viewport"; value: EditorViewport }
  | { editor: "highlights"; value: { fromLine: number; toLine: number } }
  | { editor: "problems"; value: EditorProblem[] }
  | { editor: "layout"; value: EditorLayout }
  | { editor: "selections"; value: EditorSelection[] }
  | { editor: "changes"; value: EditorChange[] };

/** The text editor an editor panel's frame follows (`openidea.editor`). */
export interface FrameEditor {
  get(): EditorTarget | null;
  viewport(): EditorViewport | null;
  scrollTo(line: number): void;
  scrollBy(pixels: number): void;
  /** Lines `fromLine` up to `toLine` (exclusive); throws over {@link MAX_HIGHLIGHT_LINES}. */
  highlights(fromLine: number, toLine: number): HighlightSpan[][];
  problems(): EditorProblem[];
  folded(): EditorFold[];
  /** Visual rows of lines `fromLine` up to `toLine` (0 for lines folds hide), or null without soft wrap. */
  wrapped(fromLine: number, toLine: number): number[] | null;
  /** The main selection first, then the others in file order. */
  selections(): EditorSelection[];
  changes(): EditorChange[];
  subscribe(listener: (event: FrameEditorEvent) => void): () => void;
}

export const MAX_HIGHLIGHT_LINES = 2000;

/** The query that gives an editor panel's page `openidea.editor` (frame-bridge.js). */
export const EDITOR_PANEL_QUERY = "openidea=editor-panel";
/** The query that gives an overlay's page `openidea.overlay` (frame-bridge.js). */
export const OVERLAY_QUERY = "openidea=overlay";
/** The query that gives a plugin dialog's page `openidea.dialog` (frame-bridge.js). */
export const DIALOG_QUERY = "openidea=dialog";
/** The query that gives a custom run-config form's page `openidea.runConfig` (frame-bridge.js). */
export const RUN_CONFIG_QUERY = "openidea=run-config";
/** The query that gives a keyed web tab's page `openidea.tab` (frame-bridge.js). */
export const WEB_TAB_QUERY = "openidea=web-tab";

/** A plugin dialog's frame: its page can close or resize the dialog (`openidea.dialog`). */
export interface FrameDialog {
  close(): void;
  resize?(args: Record<string, unknown>): { width: number; height: number };
  takesFocus?: boolean;
}

/** Snapshot exposed via `openidea.tab.get()` and `openidea.tab.onChange(fn)` (API 1.23). */
export interface WebTabSnapshot {
  tabId: string;
  key: string;
  title: string;
  params: string | null;
  visible: boolean;
}

/** A keyed plugin web editor tab's frame (`[[contributes.webTabs]]`, API 1.23). */
export interface FrameWebTab {
  key: string;
  review?: (slot: ReviewSlot | null) => void;
  get(): WebTabSnapshot;
  close(): void;
  subscribe(listener: (state: WebTabSnapshot) => void): () => void;
  onMessage(listener: (text: string) => void): () => void;
  sendMessage(text: string): void;
}

export interface ReviewSlot {
  revealFile?: { comparisonKey: string };
  revision: number;
  top: number;
  left: number;
  width: number;
  height: number;
}

/** A custom run configuration form's frame (`openidea.runConfig`). */
export interface FrameRunConfig {
  get(): unknown;
  patch(patch: unknown): unknown;
  setErrors(errors: unknown): void;
  setHeight(height: number): void;
  subscribe(listener: (state: unknown) => void): () => void;
}

/** The plugin view's rectangle in the IDE window content area and the IDE window's screen rectangle, in CSS pixels. */
export interface ViewGeometry {
  view: { x: number; y: number; width: number; height: number };
  window: { x: number; y: number; width: number; height: number };
  devicePixelRatio: number;
}

/** Where an overlay floats: one of nine anchors of the window, or custom window coordinates, and its size in pixels. */
export interface OverlayPlacement {
  anchor: string;
  width: number;
  height: number;
  /** Top-left window coordinates when `anchor` is `custom`. */
  x?: number;
  y?: number;
}

/** An overlay frame's placement, which its page reads and changes (`openidea.overlay`). */
export interface FrameOverlay {
  get(): OverlayPlacement;
  /** Applies what `args` names (anchor, x, y, width, height) and returns the placement; throws on invalid values. */
  place(args: Record<string, unknown>): OverlayPlacement;
}

const finite = (v: unknown, what: string) => {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${what} must be a number`);
  return v;
};

/** Largest text a frame may write in one edit. */
const MAX_EDIT = 64 << 20;

/** The smallest change turning `from` into `to`: their common prefix and suffix stay. */
export function minimalChange(from: string, to: string): TextChange | null {
  if (from === to) return null;
  let start = 0;
  const max = Math.min(from.length, to.length);
  while (start < max && from.charCodeAt(start) === to.charCodeAt(start)) start++;
  let end = 0;
  while (end < max - start && from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end)) end++;
  return { from: start, to: from.length - end, insert: to.slice(start, to.length - end) };
}

/** Checks a frame's edits against the text they apply to: in range, sorted, not overlapping. */
export function validChanges(value: unknown, length: number): TextChange[] {
  if (!Array.isArray(value) || value.length > 100_000) throw new Error("edits must be an array");
  let at = 0;
  let size = 0;
  return value.map((c: unknown) => {
    const { from, to, insert } = (c ?? {}) as Partial<TextChange>;
    if (!Number.isInteger(from) || !Number.isInteger(to) || typeof insert !== "string")
      throw new Error("an edit is { from, to, insert }");
    if (from! < at || to! < from! || to! > length) throw new Error("edits must be sorted, in range and not overlap");
    size += insert.length;
    if (size > MAX_EDIT) throw new Error("the edit is too large");
    at = to!;
    return { from: from!, to: to!, insert };
  });
}

function validOutline(value: unknown): EditorOutlineNode[] {
  const ids = new Set<string>();
  const read = (nodes: unknown, depth: number): EditorOutlineNode[] => {
    if (!Array.isArray(nodes) || depth > 32 || nodes.length > 10_000) throw new Error("invalid document outline");
    return Array.from(nodes, (value: unknown) => {
      const { id, label, detail, children } = (value ?? {}) as Partial<EditorOutlineNode>;
      if (
        typeof id !== "string" ||
        !id ||
        id.length > 128 ||
        ids.has(id) ||
        ids.size >= 10_000 ||
        typeof label !== "string" ||
        !label ||
        label.length > 4096 ||
        (detail !== undefined && (typeof detail !== "string" || detail.length > 256))
      )
        throw new Error("invalid document outline node");
      ids.add(id);
      return { id, label, ...(detail === undefined ? {} : { detail }), children: read(children, depth + 1) };
    });
  };
  return read(value, 0);
}

function validFilters(value: unknown): FileFilter[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .slice(0, 10)
    .filter(
      (f): f is FileFilter =>
        !!f &&
        typeof f.name === "string" &&
        Array.isArray(f.extensions) &&
        f.extensions.every((e: unknown) => typeof e === "string" && /^[\w.+-]{1,32}$/.test(e)),
    )
    .map((f) => ({ name: f.name.slice(0, 64), extensions: f.extensions.slice(0, 20) }));
}

type PageState = { url: string } | { error: string };

let detachedFrames = 0;

/**
 * The `openidea-plugin` URL of the page, or why there is none. Asked again
 * whenever the plugin changes (`plugin`: its info, a new object then): the URL
 * names the installed package's revision, so an update, a reinstall or
 * disabling it reach the frame, and the frame only reloads when the URL is new.
 */
function usePageUrl(pluginId: string, view: string, plugin: unknown, detached: boolean) {
  const page = `${pluginId}/${view}`;
  const detachedFrame = useMemo(() => (detached ? String(++detachedFrames) : undefined), [detached]);
  const [state, setState] = useState<{ page: string; detachedFrame?: string; value: PageState } | null>(null);
  useEffect(() => {
    let live = true;
    const set = (value: PageState) =>
      live &&
      setState((s) =>
        s?.page === page &&
        s.detachedFrame === detachedFrame &&
        "url" in s.value &&
        "url" in value &&
        s.value.url === value.url
          ? s
          : { page, detachedFrame, value },
      );
    pluginsBackend()
      .webPageUrl(pluginId, view, detachedFrame)
      .then(
        (url) => set({ url }),
        (e: unknown) => set({ error: errorText(e) }),
      );
    return () => {
      live = false;
    };
  }, [pluginId, view, page, plugin, detachedFrame]);
  // Only when the frame is docked or closed: a changed plugin list must not reload its page.
  useEffect(() => {
    if (!detachedFrame) return;
    return () =>
      void pluginsBackend()
        .releaseWebPage(detachedFrame)
        .catch(() => {});
  }, [detachedFrame]);
  // A detached frame's URL is of no use to the docked one, and the other way round.
  return state?.page === page && state.detachedFrame === detachedFrame ? state.value : null;
}

export interface WebViewProps {
  pluginId: string;
  view: string;
  label: string;
  /** `none` hides the tool window's header row once the frame is ready and overlays corner actions. */
  header?: "default" | "none";
  /** The custom editor's document; none in a tool window. */
  document?: FrameDocument | null;
  /** The backend document, for messages to the plugin's code. */
  doc?: number | null;
  binaryPath?: string;
  outlineTabId?: string | null;
  /** The text editor an editor panel follows; none elsewhere. */
  editor?: FrameEditor | null;
  /** An overlay's placement: the frame shows nothing until its page loads and never takes the focus. */
  overlay?: FrameOverlay | null;
  /** A plugin dialog's page: it can close the dialog, and Escape there closes it. */
  pluginDialog?: FrameDialog | null;
  /** A custom run-configuration form (`[[contributes.runConfigTypes]]`). */
  runConfig?: FrameRunConfig | null;
  /** A keyed plugin web editor tab (`[[contributes.webTabs]]`, API 1.23). */
  webTab?: FrameWebTab | null;
  /**
   * Text the page posted. Returning true means it was handled here and does not
   * reach the plugin's code (the Clone dialog's sources use it for `clone-url`).
   */
  onText?: (text: string) => boolean;
}

export function WebView({
  pluginId,
  view,
  label,
  header = "default",
  document = null,
  doc = null,
  binaryPath,
  outlineTabId,
  editor = null,
  overlay = null,
  pluginDialog = null,
  runConfig = null,
  webTab = null,
  onText,
}: WebViewProps) {
  const plugin = usePlugins((s) => s.plugins.find((p) => p.id === pluginId));
  const popupDocument = useContext(PopupDocument);
  const detached = popupDocument !== null && popupDocument !== globalThis.document;
  const page = usePageUrl(pluginId, view, plugin, detached);
  const shown = usePaneShown();
  const [loadedPage, setLoadedPage] = useState<PageState | null>(null);
  const [fileDropPage, setFileDropPage] = useState<PageState | null>(null);
  const pageRef = useRef<PageState | null>(page);
  useLayoutEffect(() => {
    pageRef.current = page;
  }, [page]);
  const loadedPageRef = useRef<PageState | null>(null);
  const ownHeader = !document && header === "none";
  const headless = ownHeader && page !== null && "url" in page && loadedPage === page;
  const fileDropEnabled = !overlay && page !== null && "url" in page && fileDropPage === page;
  useOwnToolWindowHeader(headless);
  const hasCode = plugin?.hasCode ?? false;
  const eventEditor = useMemo(
    () => (binaryPath ? { path: binaryPath, language: "binary", selections: [] } : undefined),
    [binaryPath],
  );
  const clipboard = plugin?.capabilities.some((c) => c.id === "clipboard" && c.granted) ?? false;
  const anyAction = plugin?.capabilities.some((c) => c.id === "ide.commands" && c.granted) ?? false;
  const anyActionRef = useRef(anyAction);
  useEffect(() => {
    anyActionRef.current = anyAction;
  }, [anyAction]);
  const wrap = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const onTextRef = useRef(onText);
  useEffect(() => {
    onTextRef.current = onText;
  }, [onText]);

  const post = useCallback((message: object, transfer: Transferable[] = []) => {
    postToFrame(frame.current, { tag: FRAME_TAG, ...message }, transfer);
  }, []);
  const geometry = useCallback((): ViewGeometry | null => {
    const iframe = frame.current;
    if (!iframe) return null;
    const rect = iframe.getBoundingClientRect();
    const host = iframe.ownerDocument.defaultView ?? window;
    return {
      view: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      window: { x: host.screenX, y: host.screenY, width: host.outerWidth, height: host.outerHeight },
      devicePixelRatio: host.devicePixelRatio,
    };
  }, []);
  useEffect(() => {
    const host = frame.current;
    if (host) return registerFontZoomSurface(host, (delta) => post({ fontZoomDelta: delta }));
  }, [page, post]);
  const postTheme = useCallback(() => {
    const t = frameTheme();
    if (ownHeader) {
      t.vars["--openidea-corner-inset-width"] = `${HEADERLESS_CORNER_INSET.width}px`;
      t.vars["--openidea-corner-inset-height"] = `${HEADERLESS_CORNER_INSET.height}px`;
    }
    post(frameThemeMessage(t));
  }, [ownHeader, post]);
  useFrameThemeUpdates(postTheme);

  // The document's changes made elsewhere.
  useEffect(() => document?.subscribe((state) => post({ document: state })), [document, post]);
  useEffect(() => editor?.subscribe((event) => post(event)), [editor, post]);
  useEffect(() => runConfig?.subscribe((state) => post({ runConfig: state })), [runConfig, post]);
  useEffect(() => webTab?.subscribe((state) => post({ webTab: state })), [webTab, post]);

  // The frame moves when docks, tabs, splits or the window change: tell listeners its new rectangle.
  useEffect(() => {
    const iframe = frame.current;
    if (!iframe) return;
    const ownerDoc = iframe.ownerDocument;
    const ownerWindow = ownerDoc.defaultView ?? window;
    let request = 0;
    const send = () => {
      request = 0;
      const value = geometry();
      if (value) post({ viewGeometry: value });
    };
    const schedule = () => {
      if (!request) request = ownerWindow.requestAnimationFrame(send);
    };
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    for (let node: HTMLElement | null = wrap.current; node; node = node.parentElement) resize?.observe(node);
    ownerWindow.addEventListener("resize", schedule);
    ownerDoc.addEventListener("scroll", schedule, true);
    schedule();
    return () => {
      ownerWindow.cancelAnimationFrame(request);
      resize?.disconnect();
      ownerWindow.removeEventListener("resize", schedule);
      ownerDoc.removeEventListener("scroll", schedule, true);
    };
  }, [geometry, post, page]);

  useEffect(() => {
    let dialog = false;
    const handleLogTabMessage = (rawText: string): boolean => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return false;
      }
      if (!parsed || typeof parsed !== "object" || !("op" in parsed) || parsed.op !== "open-log-tab") return false;
      try {
        const data = logTabData(pluginId, view, parsed, rawText.length);
        void editorService().openInput({
          kind: PLUGIN_LOG_EDITOR_KIND,
          key: `pluginLog:${JSON.stringify([pluginId, view, data.key ?? data.title])}`,
          data,
        });
      } catch (err) {
        post({ text: JSON.stringify({ op: "log-error", error: errorText(err) }) });
      }
      return true;
    };
    const handleDiffMessage = (rawText: string): boolean => {
      if (!rawText.includes('"open-diff"')) return false;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return false;
      }
      if (!parsed || typeof parsed !== "object" || !("op" in parsed) || parsed.op !== "open-diff") return false;
      try {
        openPluginDiffRequest(parsed, rawText.length);
      } catch (err) {
        post({ text: JSON.stringify({ op: "diff-error", error: errorText(err) }) });
      }
      return true;
    };
    const handleContentTabMessage = (rawText: string): boolean => {
      if (handleContentTabReplyText(pluginId, rawText)) return true;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return false;
      }
      if (!parsed || typeof parsed !== "object" || !("op" in parsed) || parsed.op !== "open-content-tab") return false;
      try {
        const data = contentTabData(pluginId, view, parsed, rawText.length);
        const key = contentTabKey(pluginId, view, data.key);
        syncContentTabSession(key, data);
        void editorService().openInput({
          kind: PLUGIN_CONTENT_EDITOR_KIND,
          ...(data.session ? { skipReopen: true } : {}),
          key,
          data,
        });
      } catch (err) {
        post({ text: JSON.stringify({ op: "content-tab-error", error: errorText(err) }) });
      }
      return true;
    };
    const offContentSender = registerContentTabSender(pluginId, view, (message) => post(message));
    const createPtys = () =>
      ptyBridge(pluginId, webPtyBackend(pluginId, view), (message) => post({ text: JSON.stringify(message) }));
    let ptys = createPtys();
    const resetPtys = () => {
      ptys.close();
      ptys = createPtys();
    };
    const offProject = useProject.subscribe((state, previous) => {
      if (state.project !== previous.project) resetPtys();
    });
    const pluginKey = (plugins: ReturnType<typeof usePlugins.getState>["plugins"]) => {
      const p = plugins.find((p) => p.id === pluginId);
      return p && JSON.stringify([p.path, p.version, p.enabled, p.status, p.capabilities]);
    };
    const offPlugins = usePlugins.subscribe((state, previous) => {
      if (pluginKey(state.plugins) !== pluginKey(previous.plugins)) resetPtys();
    });
    const onUnload = () => ptys.close();
    window.addEventListener("pagehide", onUnload);
    const currentFrame = frame.current;
    // A navigation keeps the iframe's WindowProxy, but must drop its old sessions.
    let loaded = page !== null && "url" in page && loadedPageRef.current === page;
    const pendingTexts: string[] = [];
    const deliverText = (text: string) => {
      if (loaded) {
        post({ text });
      } else {
        if (pendingTexts.length >= 16) pendingTexts.shift();
        pendingTexts.push(text);
      }
    };
    const onLoad = () => {
      if (loaded) {
        resetPtys();
        webTab?.review?.(null);
        if (outlineTabId) setEditorOutline(outlineTabId, null);
      }
      loaded = true;
      loadedPageRef.current = page;
      for (const text of pendingTexts.splice(0)) post({ text });
    };
    currentFrame?.addEventListener("load", onLoad);

    const run = async (op: string, args: Record<string, unknown>): Promise<[unknown, Transferable[]?]> => {
      switch (op) {
        case "tab.review": {
          if (!webTab?.review) throw new Error("this tab does not declare a review");
          const { revision, initialComparisonKey, left, top, width, height } = args;
          if (revision === null) webTab.review(null);
          else {
            if (
              typeof revision !== "number" ||
              !Number.isInteger(revision) ||
              revision < 0 ||
              revision > 0xffffffff ||
              (initialComparisonKey !== undefined &&
                (typeof initialComparisonKey !== "string" ||
                  !initialComparisonKey ||
                  new TextEncoder().encode(initialComparisonKey).length > 1024 ||
                  /[\0\r\n]/.test(initialComparisonKey))) ||
              typeof left !== "number" ||
              typeof top !== "number" ||
              typeof width !== "number" ||
              typeof height !== "number" ||
              ![left, top, width, height].every((n) => Number.isFinite(n) && n >= 0 && n <= 65536)
            )
              throw new Error("invalid review slot");
            webTab.review({
              revision,
              revealFile: initialComparisonKey ? { comparisonKey: initialComparisonKey } : undefined,
              left,
              top,
              width,
              height,
            });
          }
          return [null];
        }
        case "document.setOutline": {
          if (!document || !outlineTabId) throw new Error("this view is not a custom editor tab");
          const nodes = validOutline(args.nodes);
          setEditorOutline(outlineTabId, { nodes, navigate: (id) => post({ outlineNavigate: id }) });
          return [null];
        }
        case "document.get": {
          if (!document) throw new Error("this view shows no document");
          return [document.read()];
        }
        case "document.bytes": {
          if (!document) throw new Error("this view shows no document");
          const bytes = await document.bytes();
          return [bytes, [bytes.buffer]];
        }
        case "document.size": {
          if (!document?.size) throw new Error("this view shows no binary document");
          return [await document.size()];
        }
        case "document.readRange": {
          if (!document?.readRange) throw new Error("this view shows no binary document");
          const { offset, length } = args;
          if (
            typeof offset !== "number" ||
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            typeof length !== "number" ||
            !Number.isSafeInteger(length) ||
            length < 0 ||
            length > 1024 * 1024 ||
            !Number.isSafeInteger(offset + length)
          )
            throw new Error("invalid byte range (at most 1 MiB per read)");
          const bytes = await document.readRange(offset, length);
          return [bytes, [bytes.buffer]];
        }
        case "document.resolveLanguage": {
          if (!document?.resolveLanguage) throw new Error("this view shows no binary document");
          return [await document.resolveLanguage()];
        }
        case "document.edit":
        case "document.replace": {
          if (!document) throw new Error("this view shows no document");
          const current = document.read();
          if (current.readOnly) throw new Error("the document is read-only");
          if (args.version !== current.version) throw new Error("stale");
          let changes: TextChange[];
          if (op === "document.replace") {
            if (typeof args.text !== "string" || args.text.length > MAX_EDIT) throw new Error("text must be a string");
            const change = minimalChange(current.text, args.text);
            changes = change ? [change] : [];
          } else changes = validChanges(args.edits, current.text.length);
          return [{ version: changes.length ? document.edit(current.version, changes) : current.version }];
        }
        case "editor.get":
        case "editor.viewport":
        case "editor.scrollTo":
        case "editor.scrollBy":
        case "editor.highlights":
        case "editor.problems":
        case "editor.folded":
        case "editor.selections":
        case "editor.changes":
        case "editor.wrapped": {
          if (!editor) throw new Error("this view is not an editor panel");
          if (op === "editor.get") return [editor.get()];
          if (op === "editor.problems") return [editor.problems()];
          if (op === "editor.folded") return [editor.folded()];
          if (op === "editor.selections") return [editor.selections()];
          if (op === "editor.changes") return [editor.changes()];
          if (op === "editor.viewport") return [editor.viewport()];
          if (op === "editor.scrollTo") return [editor.scrollTo(finite(args.line, "line"))];
          if (op === "editor.scrollBy") return [editor.scrollBy(finite(args.pixels, "pixels"))];
          const from = finite(args.fromLine, "fromLine");
          const to = finite(args.toLine, "toLine");
          if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from)
            throw new Error("lines are 0 ≤ fromLine ≤ toLine, whole numbers");
          if (to - from > MAX_HIGHLIGHT_LINES) throw new Error(`at most ${MAX_HIGHLIGHT_LINES} lines at a time`);
          return [op === "editor.wrapped" ? editor.wrapped(from, to) : editor.highlights(from, to)];
        }
        case "dialog.close": {
          if (!pluginDialog) throw new Error("this view is not a dialog");
          pluginDialog.close();
          return [null];
        }
        case "dialog.resize": {
          if (!pluginDialog?.resize) throw new Error("this view is not a dialog");
          return [pluginDialog.resize(args)];
        }
        case "overlay.get":
        case "overlay.place": {
          if (!overlay) throw new Error("this view is not an overlay");
          return [op === "overlay.get" ? overlay.get() : overlay.place(args)];
        }
        case "runConfig.get": {
          if (!runConfig) throw new Error("this view is not a run configuration form");
          return [runConfig.get()];
        }
        case "runConfig.patch": {
          if (!runConfig) throw new Error("this view is not a run configuration form");
          return [runConfig.patch(args.patch)];
        }
        case "runConfig.setErrors": {
          if (!runConfig) throw new Error("this view is not a run configuration form");
          runConfig.setErrors(args.errors);
          return [null];
        }
        case "runConfig.setHeight": {
          if (!runConfig) throw new Error("this view is not a run configuration form");
          runConfig.setHeight(finite(args.height, "height"));
          return [null];
        }
        case "tab.get": {
          if (!webTab) throw new Error("this view is not a web tab");
          return [webTab.get()];
        }
        case "tab.close": {
          if (!webTab) throw new Error("this view is not a web tab");
          webTab.close();
          return [null];
        }
        case "view.showPopup": {
          const source = frame.current;
          if (!source || overlay || pluginDialog) throw new Error("expected a source view");
          const { showViewPopup } = await import("./dialog");
          if (frame.current !== source) throw new Error("view closed");
          showViewPopup(pluginId, source, args);
          return [null];
        }
        case "view.geometry": {
          const value = geometry();
          if (!value) throw new Error("this view is not ready");
          return [value];
        }
        case "saveFile":
        case "openFile": {
          // One dialog at a time per frame.
          if (dialog) throw new Error("a file dialog is already open");
          dialog = true;
          try {
            const filters = validFilters(args.filters);
            if (op === "openFile") {
              const file = await pluginsBackend().openWebFile(filters);
              return file ? [file, [file.data.buffer]] : [null];
            }
            if (!(args.bytes instanceof Uint8Array)) throw new Error("data must be bytes");
            const name = typeof args.name === "string" ? args.name.slice(0, 255) : "untitled";
            return [await pluginsBackend().saveWebFile(name, filters, args.bytes)];
          } finally {
            dialog = false;
          }
        }
        default:
          throw new Error(`unknown request ${op}`);
      }
    };
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const m = e.data as {
        tag?: unknown;
        text?: unknown;
        call?: unknown;
        op?: unknown;
        args?: unknown;
        key?: unknown;
        focus?: unknown;
        fileDrop?: unknown;
      } | null;
      if (m?.tag !== FRAME_TAG) return;
      if (typeof m.fileDrop === "boolean") {
        if (!overlay) setFileDropPage(m.fileDrop ? pageRef.current : null);
      } else if (m.focus === true) {
        const tryNotify = (): boolean => {
          const f = frame.current;
          if (!f) return true;
          const host = f.ownerDocument;
          if (host.activeElement === f && host.hasFocus()) {
            notifyFocusElement(f);
            return true;
          }
          return false;
        };
        // WebKit can fire iframe `pointerdown` slightly before updating `host.activeElement`;
        // retry on the microtask and next frame while keeping the `activeElement` guard intact.
        if (!tryNotify()) {
          queueMicrotask(() => {
            if (!tryNotify()) requestAnimationFrame(() => void tryNotify());
          });
        }
      } else if (m.key && typeof m.key === "object") {
        // A shortcut the page didn't handle: as if pressed on the frame, for the IDE's keymap. The
        // page can post one at any time and can take the focus, but it cannot fake the user's own
        // input, so it counts only right after the user pressed a key or clicked in the frame.
        const host = frame.current.ownerDocument;
        const activation = host.defaultView?.navigator.userActivation;
        if (host.activeElement !== frame.current || !host.hasFocus() || (activation && !activation.isActive)) return;
        notifyFocusElement(frame.current);
        const k = m.key as KeyboardEventInit;
        const init: KeyboardEventInit = {};
        for (const f of ["key", "code"] as const) if (typeof k[f] === "string") init[f] = k[f];
        for (const f of ["metaKey", "ctrlKey", "altKey", "shiftKey", "repeat"] as const) init[f] = k[f] === true;
        dispatchForwardedKey(frame.current, init, anyActionRef.current);
      } else if (typeof m.call === "number" && typeof m.op === "string") {
        const id = m.call;
        run(m.op, (m.args ?? {}) as Record<string, unknown>).then(
          ([value, transfer]) => post({ reply: id, value }, transfer),
          (err: unknown) => post({ reply: id, error: errorText(err) }),
        );
      } else if (typeof m.text === "string") {
        if (onTextRef.current?.(m.text)) return;
        if (handleLogTabMessage(m.text)) return;
        if (handleContentTabMessage(m.text)) return;
        if (handleDiffMessage(m.text)) return;
        if (ptys.handle(m.text)) return;
        if (webTab) {
          webTab.sendMessage(m.text);
        } else if (hasCode) {
          pluginsBackend()
            .viewEvent(pluginId, view, { kind: "message", text: m.text }, doc, eventEditor)
            .catch((err: unknown) => console.warn(`plugin ${pluginId}: ${errorText(err)}`));
        }
      }
    };
    const stopMessages = bindFrameMessages(() => frame.current, onMessage);
    const off = currentFrame
      ? webTab
        ? webTab.onMessage(deliverText)
        : onViewMessage(pluginId, view, deliverText, { frame: true })
      : () => {};
    return () => {
      stopMessages();
      off();
      offContentSender();
      ptys.close();
      offPlugins();
      offProject();
      window.removeEventListener("pagehide", onUnload);
      currentFrame?.removeEventListener("load", onLoad);
      webTab?.review?.(null);
      if (outlineTabId) setEditorOutline(outlineTabId, null);
    };
  }, [
    pluginId,
    view,
    document,
    outlineTabId,
    doc,
    eventEditor,
    editor,
    overlay,
    pluginDialog,
    runConfig,
    webTab,
    hasCode,
    post,
    page,
    geometry,
  ]);

  useEffect(() => {
    if (!fileDropEnabled || !shown || overlay) return;
    const wrapEl = wrap.current;
    const frameEl = frame.current;
    if (!wrapEl || !frameEl) return;
    return installWebViewFileDrop(wrapEl, frameEl, post);
  }, [fileDropEnabled, shown, overlay, page, post]);

  // A dialog's page is all its content: the frame takes the focus the dialog gave its buttons while
  // the page loaded, so typing reaches the page (and the field it focuses) without a click. It
  // takes it again once the page is loaded: WebView2 can drop a focus given before the navigation
  // finished, leaving the keyboard on the workbench body until the user clicks.
  const framed = page !== null && "url" in page;
  const focusDialogFrame = useCallback(
    (f: HTMLIFrameElement | null) => {
      if (!pluginDialog || pluginDialog.takesFocus === false || !f) return;
      const body = f.closest<HTMLElement>("[data-dialog-body]");
      if (body && !body.contains(f.ownerDocument.activeElement)) f.focus({ preventScroll: true });
    },
    [pluginDialog],
  );
  useEffect(() => {
    if (framed) focusDialogFrame(frame.current);
  }, [focusDialogFrame, framed]);

  // An overlay floats over the workbench: no spinner or error card in its place.
  if (overlay && (!page || "error" in page)) return null;
  if (!page)
    return (
      <div className={styles.empty}>
        <Spinner label={tx("Loading")} />
      </div>
    );
  if ("error" in page)
    return (
      <EmptyState className={styles.empty} title={tx`Cannot show ${label}`}>
        {page.error}
      </EmptyState>
    );
  const frameQuery = editor
    ? EDITOR_PANEL_QUERY
    : overlay
      ? OVERLAY_QUERY
      : pluginDialog
        ? DIALOG_QUERY
        : runConfig
          ? RUN_CONFIG_QUERY
          : webTab
            ? webTab.review
              ? `${WEB_TAB_QUERY}&review=1`
              : WEB_TAB_QUERY
            : null;
  // No `allow-same-origin`: an opaque origin without access to the IDE. `onLoad` sends the theme.
  const iframe = (
    <iframe
      // A fresh element after a move: WebView2 keeps the old popup routing on an iframe
      // adopted back into the main document, so the docked scheme would lose its files.
      key={detached ? "detached" : "docked"}
      ref={frame}
      className={styles.frame}
      data-plugin-webview={pluginId}
      title={label}
      sandbox="allow-scripts"
      allow={clipboard ? "clipboard-read; clipboard-write" : undefined}
      tabIndex={overlay ? -1 : undefined}
      // A tool window or dialog page is that surface's content: activating it focuses the page.
      data-autofocus={pluginDialog || !(document || editor || overlay || runConfig || binaryPath) ? "" : undefined}
      src={frameQuery ? `${page.url}${page.url.includes("?") ? "&" : "?"}${frameQuery}` : page.url}
      onLoad={() => {
        loadedPageRef.current = page;
        postTheme();
        const value = geometry();
        if (value) post({ viewGeometry: value });
        setLoadedPage(page);
        focusDialogFrame(frame.current);
        // On Windows the WebView2 control may hold no system focus when a dialog opens, and then
        // focusing the frame alone lets no typing reach the page (#15305).
        if (
          shown &&
          pluginDialog &&
          pluginDialog.takesFocus !== false &&
          isTauri() &&
          !isWebMode() &&
          guessOs() === "windows"
        )
          void getCurrentWebview()
            .setFocus()
            .catch(() => {});
      }}
    />
  );
  return (
    <div ref={wrap} className={styles.webWrap}>
      {headless && <ToolWindowCornerActions className={styles.cornerActions} />}
      {iframe}
    </div>
  );
}
