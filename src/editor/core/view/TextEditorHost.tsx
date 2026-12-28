import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { EmptyState, FontZoomIndicator } from "@/ui";
import { executeAction } from "@/platform/actions";
import { observeEditorFontZoom } from "../cm/prefs";
import { editorController, useTabErrors } from "../controller";
import type { EditorSlot } from "../model/slot";
import styles from "./EditorArea.module.css";
import { DelayedLoading } from "./FileLoading";
import { useTx } from "@/platform/i18n";

interface FontZoom {
  view: EditorView;
  size: number;
  offset: number;
}

/** Mounts the CodeMirror view of one tab while it is visible. */
export function TextEditorHost({ tabId }: { tabId: string }) {
  const ctrl = editorController();
  const ref = useRef<HTMLDivElement>(null);
  const [slot, setSlot] = useState<EditorSlot | null>(() => ctrl.slotFor(tabId));
  const [zoom, setZoom] = useState<FontZoom | null>(null);
  const dismiss = useCallback(() => setZoom(null), []);
  const error = useTabErrors((s) => s[tabId]);
  const tx = useTx();

  useEffect(() => {
    if (slot && !slot.disposed) return;
    let live = true;
    void ctrl.ensureSlot(tabId).then((s) => {
      if (live && s) setSlot(s);
    });
    return () => {
      live = false;
    };
  }, [ctrl, tabId, slot]);

  useLayoutEffect(() => {
    if (!slot || slot.disposed || !ref.current) return;
    const view = slot.mount(ref.current);
    ctrl.onMounted(slot);
    const unsubscribe = observeEditorFontZoom(view, (offset) => {
      if (offset === null) return dismiss();
      const size = parseFloat(getComputedStyle(view.contentDOM).fontSize);
      if (Number.isFinite(size)) setZoom({ view, size, offset });
    });
    return () => {
      unsubscribe();
      slot.unmount();
    };
  }, [ctrl, slot, dismiss]);

  if (error)
    return (
      <div className={styles.host}>
        <EmptyState icon="warning" title="Cannot open file">
          {error}
        </EmptyState>
      </div>
    );
  return (
    <div className={styles.host}>
      <div ref={ref} className={styles.editorMount} data-editor-host="" aria-busy={!slot || undefined} />
      {!slot && !error && <DelayedLoading text={tx("Loading…")} />}
      {zoom && zoom.view === slot?.view && (
        <FontZoomIndicator
          label="Editor font size"
          size={zoom.size}
          offset={zoom.offset}
          settingsPage="editor.font#fontSize"
          settingsTitle="Open Editor Settings"
          onReset={() => {
            zoom.view.focus();
            void executeAction("editor.resetFontSize");
          }}
          onEscape={() => zoom.view.focus()}
          onDismiss={dismiss}
        />
      )}
    </div>
  );
}
