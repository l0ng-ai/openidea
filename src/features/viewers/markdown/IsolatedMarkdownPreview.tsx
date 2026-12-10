import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getCurrentWindow, Window } from "@tauri-apps/api/window";
import { writeClipboardText } from "@/platform/clipboard";
import { useContextKeys } from "@/platform/context";
import { onIdeEvent } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { registerKeyClaim } from "@/platform/keymap";
import { dirname, useProject } from "@/platform/project";
import { isSameOrInside } from "@/platform/paths";
import { imageUrl } from "../previewImages";
import { invalidateMediaCache, previewRoots, resolveDocsRootAssetPath } from "../previewMedia";
import { subscribeTheme } from "@/platform/themeWatch";
import { setShownLine } from "@/editor/api";
import { useEditorDropHighlight } from "@/workbench/contributions";
import { Spinner } from "@/ui";
import { navigatePreviewLink } from "./previewLinks";
import { matchesFindBinding, ownsPreviewPane } from "./PreviewFind";
import { answerIsolatedMdx } from "./isolatedMdx";
import { publishPreviewTop, stepMarkdownPreviewFontZoom, useLiveMarkdown } from "./live";
import {
  hasPreview,
  openPreview,
  previewPosition,
  previewRequest,
  releasePreview,
  type PreviewUpdate,
} from "./isolatedPreview";
import { savePreviewDiagram } from "./mermaidTools";
import type { PreviewReport } from "./isolatedPreview";
import styles from "./Markdown.module.css";

const MERMAID_DELAY = 500;
const LOADING_INDICATOR_DELAY = 750;
const mermaidFence = /^ {0,3}(?:`{3,}|~{3,})[ \t]*mermaid(?=[ \t\n]|$)/im;

export function IsolatedMarkdownPreview({
  tabId,
  path,
  filePath = path,
  sync,
  shown,
  mdx,
  mdxTrusted,
  liveMdx,
  onMdxModeChange,
  onInlineMedia,
  onFailure,
}: {
  tabId: string;
  path: string;
  filePath?: string;
  sync: boolean;
  shown: boolean;
  mdx?: boolean;
  mdxTrusted?: boolean;
  liveMdx?: boolean;
  onMdxModeChange?: (live: boolean) => void;
  onInlineMedia?: () => void;
  onFailure: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const dropHighlight = useEditorDropHighlight();
  const highlighted = useRef(dropHighlight);
  const visibleTab = useRef(shown);
  const syncScroll = useRef(sync);
  const liveMode = useRef(liveMdx);
  const updateVisibility = useRef<(() => void) | null>(null);
  const previewKey = JSON.stringify([tabId, filePath, mdxTrusted]);
  const [started, setStarted] = useState(() => shown || hasPreview(previewKey));
  const [displayed, setDisplayed] = useState<string>();
  const [loading, setLoading] = useState<string>();
  // A background tab opens its WebView on its first visit and then keeps it until closed.
  if (shown && !started) setStarted(true);
  useLayoutEffect(() => {
    visibleTab.current = shown;
    syncScroll.current = sync;
    liveMode.current = liveMdx;
    highlighted.current = dropHighlight;
    updateVisibility.current?.();
  }, [shown, sync, liveMdx, dropHighlight]);

  useEffect(() => {
    if (!shown || displayed === previewKey) return;
    const timer = setTimeout(() => setLoading(previewKey), LOADING_INDICATOR_DELAY);
    return () => clearTimeout(timer);
  }, [displayed, previewKey, shown]);

  useEffect(() => {
    const element = host.current;
    if (!started || !element) return;
    const surface = openPreview(previewKey, element.getBoundingClientRect());
    const { id } = surface;
    let live = true;
    let nativeReady = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;
    let placeTimer: ReturnType<typeof setTimeout> | undefined;
    let previousBox = "";
    let previousHighlight = "null";
    const fail = () => {
      if (live) onFailure();
    };
    const post = (update: PreviewUpdate) => {
      void previewRequest(id, { type: "update", payload: JSON.stringify(update) }).catch(fail);
    };

    const place = () => {
      cancelAnimationFrame(frame);
      clearTimeout(placeTimer);
      frame = 0;
      if (!live || !nativeReady || !surface.ready || !surface.presented) return;
      const rect = element.getBoundingClientRect();
      const obscured = !visibleTab.current || useContextKeys.getState().popupOpen;
      const visible = !obscured && rect.width > 0 && rect.height > 0;
      const overlay =
        visible && highlighted.current
          ? element.closest('[role="tabpanel"]')?.querySelector("[data-editor-drop-highlight]")?.getBoundingClientRect()
          : null;
      const highlight =
        overlay &&
        overlay.right > rect.left &&
        overlay.left < rect.right &&
        overlay.bottom > rect.top &&
        overlay.top < rect.bottom
          ? {
              top: overlay.top - rect.top,
              left: overlay.left - rect.left,
              width: overlay.width,
              height: overlay.height,
            }
          : null;
      const highlightKey = JSON.stringify(highlight);
      if (previousHighlight !== highlightKey) {
        previousHighlight = highlightKey;
        post({ type: "dropHighlight", rect: highlight });
      }
      const request = visible
        ? ({
            type: "place",
            x: Math.max(0, rect.x),
            y: Math.max(0, rect.y),
            width: rect.width,
            height: rect.height,
          } as const)
        : ({ type: "hide" } as const);
      const box = JSON.stringify(request);
      if (box === previousBox) return;
      previousBox = box;
      void previewRequest(id, request).then(() => {
        if (live && visible) setDisplayed(previewKey);
      }, fail);
    };
    const schedulePlace = () => {
      if (frame) return;
      frame = requestAnimationFrame(place);
      placeTimer = setTimeout(place, 50);
    };
    const theme = () => {
      if (!surface.ready) return;
      const root = document.documentElement;
      post({
        type: "theme",
        dataset: { ...root.dataset },
        style: root.style.cssText,
        settings: useProject.getState().settings,
      });
    };
    const send = () => {
      clearTimeout(timer);
      if (!visibleTab.current || !surface.ready || !surface.latest) return;
      const sentMode = surface.sent?.liveMdx;
      if (surface.waiting && sentMode === liveMode.current) return;
      const liveState = useLiveMarkdown.getState()[path];
      if (!liveState) return;
      const sync = syncScroll.current;
      const position = previewPosition(liveState);
      const positionJson = JSON.stringify({ sync, position });
      if (surface.sent?.text === surface.latest.text && sentMode === liveMode.current) {
        if (positionJson !== surface.previousPosition) post({ type: "position", sync, position });
        surface.previousPosition = positionJson;
        return;
      }

      let changesMermaid = false;
      const { text } = surface.latest;
      const changes = sentMode === liveMode.current ? surface.latest.changes : null;
      if (surface.sent && changes) {
        changes.iterChangedRanges((from, to, start, end) => {
          if (changesMermaid) return;
          changesMermaid =
            surface.fences.some((fence) => from <= fence.to && to >= fence.from) ||
            mermaidFence.test(text.sliceString(text.lineAt(start).from, text.lineAt(end).to));
        });
      } else if (surface.sent) {
        changesMermaid = surface.fences.length > 0 || mermaidFence.test(text.toString());
      }
      const delay = MERMAID_DELAY - (Date.now() - surface.lastEdit);
      if (sentMode === liveMode.current && changesMermaid && delay > 0) {
        timer = setTimeout(send, delay);
        return;
      }

      surface.waiting = true;
      const revision = ++surface.nextRevision;
      surface.sent = { text, changes, revision, liveMdx: liveMode.current };
      surface.latest = { text, changes: null };
      surface.previousPosition = positionJson;
      post({
        type: "document",
        revision,
        path: filePath,
        sync,
        mdx,
        mdxTrusted,
        liveMdx: liveMode.current,
        position,
        ...(changes ? { changes: changes.toJSON() } : { text: text.toString() }),
      });
    };
    const follow = () => {
      const state = useLiveMarkdown.getState()[path];
      if (!state) return;
      if (surface.latest?.text !== state.text) {
        const edit = state.edit;
        const delta = edit && edit.before === surface.latest?.text && edit.after === state.text ? edit.changes : null;
        const changes =
          surface.latest?.text === surface.sent?.text
            ? delta
            : delta && surface.latest?.changes
              ? surface.latest.changes.compose(delta)
              : null;
        surface.latest = { text: state.text, changes };
        surface.lastEdit = state.editedAt ?? Date.now();
      } else if (state.editedAt) {
        surface.lastEdit = state.editedAt;
      }
      send();
    };
    const receive = (report: PreviewReport) => {
      if (!live) return;
      if ((report.type === "contentReady" || report.type === "settled") && report.revision !== surface.sent?.revision)
        return;
      switch (report.type) {
        case "ready":
          clearTimeout(startup);
          surface.presented = false;
          surface.sent = undefined;
          surface.waiting = false;
          surface.fences = [];
          previousBox = "";
          previousHighlight = "null";
          surface.previousPosition = "";
          if (surface.latest) surface.latest = { text: surface.latest.text, changes: null };
          theme();
          follow();
          break;
        case "contentReady":
          surface.presented = true;
          schedulePlace();
          break;
        case "inlineMedia":
          if (!liveMode.current) (onInlineMedia ?? fail)();
          break;
        case "mdxMode":
          if (
            mdxTrusted &&
            visibleTab.current &&
            typeof report.live === "boolean" &&
            report.live !== liveMode.current
          ) {
            onMdxModeChange?.(report.live);
          }
          break;
        case "mdxRequest":
          if (mdxTrusted && Number.isSafeInteger(report.request)) {
            const kind = report.operation?.kind;
            if (!kind || (!liveMode.current && kind !== "media")) break;
            const needsVisible = kind === "workspaceLink" || kind === "openExternal";
            void answerIsolatedMdx(
              report.operation,
              filePath,
              () => surface.sent?.text.toString(),
              () => live && (kind === "media" || !!liveMode.current) && (!needsVisible || visibleTab.current),
              (reply) =>
                previewRequest(id, {
                  type: "update",
                  payload: JSON.stringify({
                    type: "mdxResult",
                    request: report.request,
                    reply,
                  } satisfies PreviewUpdate),
                }),
            ).catch(fail);
          }
          break;
        case "settled":
          surface.fences = report.fences;
          surface.waiting = false;
          surface.presented = true;
          schedulePlace();
          send();
          break;
        case "navigate": {
          const docsLink =
            mdx && report.docsHref
              ? { filePath, href: report.docsHref, roots: previewRoots(useProject.getState().project, filePath) }
              : undefined;
          void navigatePreviewLink(report.target, () => live && visibleTab.current, docsLink);
          break;
        }
        case "scroll":
          publishPreviewTop(path, report.top);
          break;
        case "shownLine":
          if (visibleTab.current) setShownLine(path, report.line);
          break;
        case "zoom":
          stepMarkdownPreviewFontZoom(path, element, report.delta);
          break;
        case "copy":
          void writeClipboardText(report.text).catch(() => {});
          break;
        case "saveDiagram":
          void savePreviewDiagram(report.png);
          break;
        case "image": {
          const { project } = useProject.getState();
          const root = project?.root ?? dirname(filePath);
          const resolved =
            mdx && report.docsSrc?.trim().startsWith("/")
              ? resolveDocsRootAssetPath(filePath, report.docsSrc, previewRoots(project, filePath))
              : Promise.resolve(null);
          void resolved
            .then((path) => {
              if (path) return imageUrl(path);
              return isSameOrInside(report.path, root) ? imageUrl(report.path) : null;
            })
            .catch(() => null)
            .then((data) => {
              if (live) post({ type: "image", request: report.request, data });
            });
          break;
        }
      }
    };
    surface.receive = receive;
    updateVisibility.current = () => {
      if (visibleTab.current) {
        follow();
        schedulePlace();
      } else {
        place();
      }
    };
    const offText = useLiveMarkdown.subscribe(follow);
    const offTheme = subscribeTheme(theme);
    const offSettings = useProject.subscribe((next, previous) => {
      if (next.settings !== previous.settings) theme();
    });
    const offContext = useContextKeys.subscribe((next, previous) => {
      if (next.popupOpen !== previous.popupOpen) schedulePlace();
    });
    const offFind = registerKeyClaim((event, stroke) => {
      if (
        syncScroll.current ||
        liveMode.current ||
        !visibleTab.current ||
        !surface.presented ||
        useContextKeys.getState().popupOpen
      )
        return false;
      if (!matchesFindBinding("find.inFile", stroke)) return false;
      if (!(event.target instanceof Node) || !ownsPreviewPane(element, event.target)) return false;
      event.preventDefault();
      post({ type: "find" });
      void Window.getByLabel(`markdown-preview-${getCurrentWindow().label}-${id}`)
        .then((preview) => preview?.setFocus())
        .catch(() => {});
      return true;
    });
    const offFiles =
      mdxTrusted &&
      onIdeEvent("fsChanged", () => {
        invalidateMediaCache();
        if (liveMode.current) post({ type: "mdxRefresh" });
      });
    const offDocs =
      mdxTrusted &&
      onIdeEvent("docPatched", () => {
        if (liveMode.current) post({ type: "mdxRefresh" });
      });
    const resize = new ResizeObserver(schedulePlace);
    resize.observe(element);
    window.addEventListener("resize", schedulePlace);
    window.addEventListener("scroll", schedulePlace, true);
    void surface.opened.then(() => {
      if (!live) return;
      nativeReady = true;
      schedulePlace();
    }, fail);
    const startup = setTimeout(fail, 8000);
    if (surface.ready) {
      clearTimeout(startup);
      theme();
      follow();
      schedulePlace();
    }
    return () => {
      live = false;
      updateVisibility.current = null;
      offText();
      offTheme();
      offSettings();
      offContext();
      offFind();
      if (offFiles) offFiles();
      if (offDocs) offDocs();
      resize.disconnect();
      window.removeEventListener("resize", schedulePlace);
      window.removeEventListener("scroll", schedulePlace, true);
      setShownLine(path, null);
      clearTimeout(startup);
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      clearTimeout(placeTimer);
      if (previousHighlight !== "null") post({ type: "dropHighlight", rect: null });
      releasePreview(previewKey, surface);
    };
  }, [started, path, filePath, mdx, mdxTrusted, onMdxModeChange, onInlineMedia, previewKey, onFailure]);
  return (
    <div
      ref={host}
      className={styles.previewPane}
      data-native-preview={shown && displayed === previewKey ? "" : undefined}
    >
      {shown && loading === previewKey && displayed !== previewKey && (
        <div className={styles.preview}>
          <Spinner label={tx("Loading")} />
        </div>
      )}
    </div>
  );
}
