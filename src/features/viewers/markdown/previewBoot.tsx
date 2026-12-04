import { ChangeSet, Text } from "@codemirror/state";
import { Suspense } from "react";
import { createRoot } from "react-dom/client";
import editorStyles from "@/editor/core/view/EditorArea.module.css";
import { useProject } from "@/platform/project";
import { applyKeymapSettings } from "@/platform/keymap";
import { finishSplash } from "@/platform/splash";
import { MarkdownPreview } from "./MarkdownEditor";
import { useLiveMarkdown } from "./live";
import { finishPreviewImage, reportPreview, type PreviewUpdate } from "./isolatedPreview";
import styles from "./Markdown.module.css";

export function bootMarkdownPreview(): void {
  const root = createRoot(document.getElementById("root")!);
  document.body.dataset.markdownPreview = "";
  let path: string | undefined;
  let text = Text.empty;
  let revision = 0;
  let findRequest = 0;
  let sync = false;
  let needsContent = true;
  const dropHighlight = document.createElement("div");
  dropHighlight.className = editorStyles.dropZone ?? "";
  dropHighlight.setAttribute("aria-hidden", "true");

  const onContentReady = (rendered: Text) => {
    if (!needsContent || rendered !== text) return;
    needsContent = false;
    void reportPreview({ type: "contentReady", revision }).catch(() => {});
  };

  const onSettled = (rendered: Text, preview: HTMLElement) => {
    if (rendered !== text) return;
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

  globalThis.openideaReceiveMarkdownPreview = (update: PreviewUpdate) => {
    if (update.type === "find") {
      if (path) {
        findRequest++;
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
      const { settings } = update;
      useProject.setState({ settings });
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

    if (path !== update.path) needsContent = true;
    path = update.path;
    sync = update.sync;
    revision = update.revision;
    const before = text;
    const changes = update.changes ? ChangeSet.fromJSON(update.changes) : null;
    text = changes ? changes.apply(before) : Text.of((update.text ?? "").split("\n"));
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
    root.render(
      <Suspense>
        <div className={styles.isolatedSurface}>
          <MarkdownPreview
            key={path}
            path={path}
            tabId="isolated"
            sync={sync}
            findRequest={findRequest}
            onContentReady={onContentReady}
            onSettled={onSettled}
          />
        </div>
      </Suspense>,
    );
  }
}
