/**
 * Android XML layout editor wrapper: text editor paired with a live layoutlib preview
 * (Editor Only / Editor and Preview / Preview Only).
 */
import { useEffect, useRef, type ReactNode } from "react";
import clsx from "clsx";
import { editorsFor } from "@/editor/api";
import { useTabErrors } from "@/editor/core/controller";
import { tx } from "@/platform/i18n";
import { FloatingToolbar, SplitGroup, SplitHandle, SplitPanel } from "@/ui";
import { usePaneShown } from "@/workbench/contributions";
import { AndroidPreviewLayoutActions } from "./LayoutActions";
import { AndroidPreviewPane } from "./AndroidPreviewPane";
import { modeOf, pinAndroidPreviewMode, useAndroidPreviewModes } from "./modes";
import styles from "./AndroidPreview.module.css";

const SPLIT_STORAGE_KEY = "openidea.androidPreview.split";
const DEFAULT_SPLIT_LAYOUT = { editor: 50, preview: 50 };

export function AndroidPreviewEditor({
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
  const mode = useAndroidPreviewModes((s) => modeOf(s, tabId));
  const tabError = useTabErrors((s) => s[tabId]);
  const shown = usePaneShown();
  useEffect(() => pinAndroidPreviewMode(tabId), [tabId]);

  const ref = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);

  // Re-measure CodeMirror when the split pane resizes or layout mode switches.
  useEffect(() => {
    const el = editorRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      const next = el.clientWidth;
      if (next === width) return;
      width = next;
      if (next <= 0) return;
      for (const ed of editorsFor(path)) {
        if (!ed.tabId || ed.tabId === tabId) ed.view.requestMeasure();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [path, tabId]);

  const splitBounds = mode === "split" ? { minSize: "15%", maxSize: "85%" } : {};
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
        orientation="horizontal"
        className={styles.group}
        storageKey={mode === "split" ? SPLIT_STORAGE_KEY : undefined}
        defaultLayout={mode === "split" ? DEFAULT_SPLIT_LAYOUT : undefined}
      >
        {/* Keep source editor mounted while hidden in Preview Only so document state stays alive. */}
        <SplitPanel id="editor" style={{ overflow: "hidden" }} disabled={mode === "preview"} {...splitBounds}>
          <div ref={editorRef} className={styles.editor}>
            {children}
          </div>
        </SplitPanel>
        {mode === "split" && <SplitHandle aria-label={tx("Resize Android layout preview")} />}
        {mode !== "editor" && (
          <SplitPanel id="preview" style={{ overflow: "hidden" }} {...splitBounds}>
            <AndroidPreviewPane path={path} tabId={tabId} active={shown} />
          </SplitPanel>
        )}
      </SplitGroup>
      {!actionsInTabs && (
        <FloatingToolbar targetRef={ref}>
          <AndroidPreviewLayoutActions path={path} tabId={tabId} />
        </FloatingToolbar>
      )}
    </div>
  );
}
