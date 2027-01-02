import { tx } from "@/platform/i18n";
import { IconButton } from "@/ui";
import { isTabPreviewAvailable, modeOf, useAndroidPreviewModes } from "./modes";
import styles from "./AndroidPreview.module.css";

/** Editor Only / Editor and Preview / Preview Only buttons for Android XML and Compose preview editors. */
export function AndroidPreviewLayoutActions({ path, tabId }: { path: string; tabId: string }) {
  const available = useAndroidPreviewModes((s) => isTabPreviewAvailable(s, tabId, path));
  const mode = useAndroidPreviewModes((s) => modeOf(s, tabId));
  if (!available) return null;

  return (
    <div className={styles.layoutActions} role="toolbar" aria-label={tx("Android layout editor view")}>
      <IconButton
        icon="editor-only"
        iconSize={16}
        size="small"
        title="Editor Only"
        action="android.preview.editorOnly"
        actionArg={tabId}
        pressed={mode === "editor"}
      />
      <IconButton
        icon="editor-preview"
        iconSize={16}
        size="small"
        title="Editor and Preview"
        action="android.preview.editorAndPreview"
        actionArg={tabId}
        pressed={mode === "split"}
      />
      <IconButton
        icon="preview-only"
        iconSize={16}
        size="small"
        title="Preview Only"
        action="android.preview.previewOnly"
        actionArg={tabId}
        pressed={mode === "preview"}
      />
    </div>
  );
}
