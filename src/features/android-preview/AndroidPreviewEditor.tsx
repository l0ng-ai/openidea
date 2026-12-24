/**
 * Android XML layout and Jetpack Compose editor wrapper: text editor paired with a live
 * layoutlib preview (Editor Only / Editor and Preview / Preview Only).
 *
 * For `*.kt` files, availability is detected lazily inside the mounted component via in-memory
 * document text (and fallback read-only status IPC) so plain Kotlin files without `@Preview`
 * never display split panes or preview tab actions.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { editorsFor, onEditorEvent } from "@/editor/api";
import { useTabErrors } from "@/editor/core/controller";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { FloatingToolbar, SplitGroup, SplitHandle, SplitPanel } from "@/ui";
import { usePaneShown } from "@/workbench/contributions";
import { AndroidPreviewLayoutActions } from "./LayoutActions";
import { AndroidPreviewPane } from "./AndroidPreviewPane";
import {
  clearAndroidPreviewAvailability,
  modeOf,
  pinAndroidPreviewMode,
  setAndroidPreviewAvailable,
  useAndroidPreviewModes,
} from "./modes";
import { ImageVectorPreviewPane } from "./ImageVectorPreviewPane";
import { hasComposePreviewInKotlin, hasImageVectorInKotlin, isAndroidPreviewXmlPath } from "./paths";
import styles from "./AndroidPreview.module.css";

const SPLIT_STORAGE_KEY = "openidea.androidPreview.split";
const DEFAULT_SPLIT_LAYOUT = { editor: 50, preview: 50 };

function normalizePath(p: string): string {
  return p.replaceAll("\\", "/").toLowerCase();
}

function readEditorKotlinFlags(path: string, tabId: string): { compose: boolean; imageVector: boolean } | null {
  const eds = editorsFor(path);
  const matching = eds.find((e) => !e.tabId || e.tabId === tabId) ?? eds[0];
  if (!matching) return null;
  const text = matching.view.state.doc.toString();
  if (!text) return null;
  return {
    compose: hasComposePreviewInKotlin(text),
    imageVector: hasImageVectorInKotlin(text),
  };
}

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
  const isXml = isAndroidPreviewXmlPath(path);
  const initialFlags = isXml ? null : readEditorKotlinFlags(path, tabId);
  const [composeDetected, setComposeDetected] = useState<boolean>(() =>
    isXml ? true : (initialFlags?.compose ?? false),
  );
  const [imageVectorDetected, setImageVectorDetected] = useState<boolean>(() =>
    isXml ? false : (initialFlags?.imageVector ?? false),
  );
  const available = isXml || composeDetected || imageVectorDetected;

  const mode = useAndroidPreviewModes((s) => modeOf(s, tabId));
  const tabError = useTabErrors((s) => s[tabId]);
  const shown = usePaneShown();

  useEffect(() => pinAndroidPreviewMode(tabId), [tabId]);

  useEffect(() => {
    setAndroidPreviewAvailable(tabId, available);
  }, [tabId, available]);

  useEffect(() => {
    return () => clearAndroidPreviewAvailability(tabId);
  }, [tabId]);

  // Lightweight `@Preview` detection for Kotlin files without doing disk I/O in `matches()`.
  useEffect(() => {
    if (isXml) return;
    let live = true;
    const targetNorm = normalizePath(path);

    const probe = () => {
      const fromEditor = readEditorKotlinFlags(path, tabId);
      if (fromEditor !== null) {
        if (live) {
          setComposeDetected(fromEditor.compose);
          setImageVectorDetected(fromEditor.imageVector);
        }
        return;
      }
      if (!isTauri()) return;
      call(commands.androidPreviewStatus(path))
        .then((status) => {
          if (live) setComposeDetected(status.hasComposePreview);
        })
        .catch(() => {});
      call(commands.androidPreviewImageVectors(path))
        .then((icons) => {
          if (live) setImageVectorDetected(icons.length > 0);
        })
        .catch(() => {});
    };

    probe();
    // Re-check once after CodeMirror mounts document content on freshly opened tabs.
    const timer = setTimeout(probe, 150);
    const offEditor = onEditorEvent((ev) => {
      if (ev.type === "docSaved" && normalizePath(ev.path) === targetNorm) {
        probe();
      }
    });
    return () => {
      live = false;
      clearTimeout(timer);
      offEditor();
    };
  }, [isXml, path, tabId]);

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

  const effectiveMode = available ? mode : "editor";
  const splitBounds = effectiveMode === "split" ? { minSize: "15%", maxSize: "85%" } : {};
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
    <div ref={ref} className={clsx(styles.split, styles[`mode-${effectiveMode}`])}>
      <SplitGroup
        orientation="horizontal"
        className={styles.group}
        storageKey={effectiveMode === "split" ? SPLIT_STORAGE_KEY : undefined}
        defaultLayout={effectiveMode === "split" ? DEFAULT_SPLIT_LAYOUT : undefined}
      >
        {/* Keep source editor mounted while hidden in Preview Only so document state stays alive. */}
        <SplitPanel id="editor" style={{ overflow: "hidden" }} disabled={effectiveMode === "preview"} {...splitBounds}>
          <div ref={editorRef} className={styles.editor}>
            {children}
          </div>
        </SplitPanel>
        {effectiveMode === "split" && <SplitHandle aria-label={tx("Resize Android layout preview")} />}
        {effectiveMode !== "editor" && (
          <SplitPanel id="preview" style={{ overflow: "hidden" }} {...splitBounds}>
            {!isXml && !composeDetected && imageVectorDetected ? (
              <ImageVectorPreviewPane path={path} />
            ) : (
              <AndroidPreviewPane path={path} tabId={tabId} active={shown} kind={isXml ? "xml" : "compose"} />
            )}
          </SplitPanel>
        )}
      </SplitGroup>
      {available && !actionsInTabs && (
        <FloatingToolbar targetRef={ref}>
          <AndroidPreviewLayoutActions path={path} tabId={tabId} />
        </FloatingToolbar>
      )}
    </div>
  );
}
