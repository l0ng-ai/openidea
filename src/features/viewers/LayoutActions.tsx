import { IconButton } from "@/ui";
import type { LayoutMode } from "@/workbench/layoutModes";
import type { MarkdownLayoutMode } from "./markdown/modes";
import styles from "./markdown/Markdown.module.css";

/** Editor Only / Editor and Preview / (Live Preview) / Preview Only buttons of a text editor with a preview. */
export function LayoutActions({
  tabId,
  mode,
  label,
  livePreview = false,
}: {
  tabId: string;
  mode: LayoutMode | MarkdownLayoutMode;
  label: string;
  livePreview?: boolean;
}) {
  return (
    <div className={styles.layoutActions} role="toolbar" aria-label={label}>
      <IconButton
        icon="editor-only"
        iconSize={16}
        size="small"
        title="Editor Only"
        action="markdown.editorOnly"
        actionArg={tabId}
        pressed={mode === "editor"}
      />
      <IconButton
        icon="editor-preview"
        iconSize={16}
        size="small"
        title="Editor and Preview"
        action="markdown.editorAndPreview"
        actionArg={tabId}
        pressed={mode === "split"}
      />
      {livePreview && (
        <IconButton
          icon="live-preview"
          iconSize={16}
          size="small"
          title="Live Preview"
          action="markdown.livePreview"
          actionArg={tabId}
          pressed={mode === "live"}
        />
      )}
      <IconButton
        icon="preview-only"
        iconSize={16}
        size="small"
        title="Preview Only"
        action="markdown.previewOnly"
        actionArg={tabId}
        pressed={mode === "preview"}
      />
    </div>
  );
}
