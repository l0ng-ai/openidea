import { ChangeSet, Text } from "@codemirror/state";
import { lazy, Suspense } from "react";
import clsx from "clsx";
import { createRoot } from "react-dom/client";
import editorStyles from "@/editor/core/view/EditorArea.module.css";
import { useProject } from "@/platform/project";
import { useMarkdownPreviewFontSize } from "@/platform/languageSettings";
import { applyKeymapSettings } from "@/platform/keymap";
import { Button, T } from "@/ui";
import { finishSplash } from "@/platform/splash";
import { MarkdownPreview } from "./MarkdownEditor";
import { analyzeAndPreprocessMdx } from "./mdxStatic";
import { receiveIsolatedMdx } from "./isolatedMdx";
import { useLiveMarkdown } from "./live";
import { finishPreviewImage, reportPreview, type PreviewUpdate } from "./isolatedPreview";
import styles from "./Markdown.module.css";

const NativeMdx = lazy(() => import("./MdxLivePreview").then((mod) => ({ default: mod.MdxLivePreview })));

function NativeMdxPreview({
  path,
  text,
  refresh,
  ready,
}: {
  path: string;
  text: Text;
  refresh: number;
  ready: () => void;
}) {
  const fontZoom = useLiveMarkdown((state) => state[path]?.fontZoom ?? 0);
  const fontSize = useMarkdownPreviewFontSize();
  return (
    <NativeMdx
      path={path}
      text={text.toString()}
      fontSize={Math.max(4, fontSize + fontZoom)}
      nativeRevision={refresh}
      onReady={ready}
      onExitLive={exitNativeMdx}
    />
  );
}

function exitNativeMdx() {
  void reportPreview({ type: "mdxMode", live: false }).catch(() => {});
}

export function bootMarkdownPreview(): void {
  const element = document.getElementById("root")!;
  const root = createRoot(element);
  document.body.dataset.markdownPreview = "";
  let path: string | undefined;
  let text = Text.empty;
  let staticMdx: Text | undefined;
  let mdxTrusted = false;
  let hasExecutableMdx = false;
  let liveMdx = false;
  let shownMode: "markup" | "jsx" | undefined;
  let liveText = Text.empty;
  let mdxRefresh = 0;
  let revision = 0;
  let findRequest = 0;
  let sync = false;
  let needsContent = true;
  let inlineMedia = false;

  function requiresInlineMedia() {
    if (mdxTrusted) return false;
    if (!inlineMedia && element.querySelector("video[data-src], video[data-poster], audio[data-src]")) {
      inlineMedia = true;
      void reportPreview({ type: "inlineMedia" }).catch(() => {});
    }
    return inlineMedia;
  }
  const dropHighlight = document.createElement("div");
  dropHighlight.className = editorStyles.dropZone ?? "";
  dropHighlight.setAttribute("aria-hidden", "true");

  const onContentReady = (rendered: Text) => {
    if (liveMdx || !needsContent || rendered !== (staticMdx ?? text) || requiresInlineMedia()) return;
    needsContent = false;
    if (shownMode !== "markup") {
      shownMode = "markup";
      if (path) renderPreview(path);
    }
    void reportPreview({ type: "contentReady", revision }).catch(() => {});
  };

  const onSettled = (rendered: Text, preview: HTMLElement) => {
    if (liveMdx || rendered !== (staticMdx ?? text) || requiresInlineMedia()) return;
    const fences = Array.from(preview.querySelectorAll("[data-mermaid]")).flatMap((diagram) => {
      const block = diagram.closest<HTMLElement>("[data-line]");
      const start = Number(block?.dataset.line) + 1;
      const end = Number(block?.dataset.endLine);
      return start >= 1 && end >= start && end <= text.lines
        ? [{ from: text.line(start).from, to: text.line(end).to }]
        : [];
    });
    void reportPreview({ type: "settled", revision, fences }).catch(() => {});
  };

  const onMdxReady = () => {
    if (!liveMdx) return;
    if (shownMode !== "jsx") {
      shownMode = "jsx";
      if (path) renderPreview(path);
    }
    void reportPreview({ type: "settled", revision, fences: [] }).catch(() => {});
  };

  globalThis.openideaReceiveMarkdownPreview = (update: PreviewUpdate) => {
    if (update.type === "find") {
      if (path && !liveMdx) {
        findRequest++;
        renderPreview(path);
      }
      return;
    }
    if (update.type === "mdxResult") {
      receiveIsolatedMdx(update.request, update.reply);
      return;
    }
    if (update.type === "mdxRefresh") {
      if (path && liveMdx) {
        mdxRefresh++;
        renderPreview(path);
      }
      return;
    }
    if (update.type === "dropHighlight") {
      if (!update.rect) {
        dropHighlight.remove();
        return;
      }
      const { top, left, width, height } = update.rect;
      Object.assign(dropHighlight.style, {
        position: "fixed",
        inset: `${top}px auto auto ${left}px`,
        width: `${width}px`,
        height: `${height}px`,
      });
      if (!dropHighlight.isConnected) document.body.append(dropHighlight);
      return;
    }
    if (update.type === "image") {
      finishPreviewImage(update.request, update.data);
      return;
    }
    if (update.type === "theme") {
      const html = document.documentElement;
      for (const key of Object.keys(html.dataset)) if (!(key in update.dataset)) delete html.dataset[key];
      Object.assign(html.dataset, update.dataset);
      html.style.cssText = update.style;
      useProject.setState({ settings: update.settings });
      const settings = update.settings;
      applyKeymapSettings(settings?.keymap, settings?.keymapOverrides, settings?.customKeymaps);
      return;
    }
    if (update.type === "position") {
      if (path) {
        const previous = useLiveMarkdown.getState()[path];
        if (previous) useLiveMarkdown.setState({ [path]: { ...previous, ...update.position } }, true);
        if (sync !== update.sync) {
          sync = update.sync;
          renderPreview(path);
        }
      }
      return;
    }

    if (path !== update.path) shownMode = undefined;
    if (path !== update.path || liveMdx !== (update.liveMdx === true)) needsContent = true;
    path = update.path;
    sync = update.sync;
    revision = update.revision;
    const before = text;
    const changes = update.changes ? ChangeSet.fromJSON(update.changes) : null;
    text = changes ? changes.apply(before) : Text.of((update.text ?? "").split("\n"));
    liveMdx = update.liveMdx === true;
    mdxTrusted = update.mdxTrusted === true;
    if (liveMdx) liveText = text;
    else {
      const analysis = update.mdx ? analyzeAndPreprocessMdx(text.toString()) : undefined;
      staticMdx = analysis && Text.of(analysis.markdownText.split("\n"));
      hasExecutableMdx = analysis?.hasExecutableCode ?? false;
      inlineMedia = false;
    }
    useLiveMarkdown.setState(
      {
        [path]: { ...update.position, text, edit: changes ? { before, after: text, changes } : null },
      },
      true,
    );
    renderPreview(path);
  };
  finishSplash();
  void reportPreview({ type: "ready" }).catch(() => {});

  function renderPreview(path: string) {
    const visibleMode = shownMode ?? (liveMdx ? "jsx" : "markup");
    root.render(
      <div className={styles.isolatedSurface}>
        {(!liveMdx || shownMode === "markup") && (
          <div
            className={clsx(styles.isolatedLayer, visibleMode !== "markup" && styles.pendingLayer)}
            inert={visibleMode !== "markup"}
          >
            <div className={styles.mdxPreviewStack}>
              {mdxTrusted && (
                <div className={styles.mdxBanner} role="status">
                  <span className={styles.mdxBannerText}>
                    {hasExecutableMdx ? <T>This MDX file contains JSX components or imports.</T> : <T>Safe Mode</T>}
                  </span>
                  <Button
                    size="small"
                    variant={hasExecutableMdx ? "primary" : "secondary"}
                    disabled={liveMdx}
                    onClick={() => void reportPreview({ type: "mdxMode", live: true }).catch(() => {})}
                  >
                    <T>Run JSX</T>
                  </Button>
                </div>
              )}
              <Suspense>
                <MarkdownPreview
                  key={path}
                  path={path}
                  tabId="isolated"
                  sync={sync}
                  mdx={staticMdx !== undefined}
                  nativeMdxMedia={mdxTrusted}
                  findRequest={findRequest}
                  overrideSource={staticMdx}
                  onContentReady={onContentReady}
                  onSettled={onSettled}
                />
              </Suspense>
            </div>
          </div>
        )}
        {(liveMdx || shownMode === "jsx") && (
          <div
            className={clsx(styles.isolatedLayer, visibleMode !== "jsx" && styles.pendingLayer)}
            inert={visibleMode !== "jsx"}
          >
            <Suspense>
              <NativeMdxPreview key={path} path={path} text={liveText} refresh={mdxRefresh} ready={onMdxReady} />
            </Suspense>
          </div>
        )}
      </div>,
    );
  }
}
