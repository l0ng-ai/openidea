import { useRef, useState, type RefObject } from "react";
import { tx } from "@/platform/i18n";
import styles from "./MarkdownRichEditor.module.css";

interface ImageResizeHandleProps {
  image: RefObject<HTMLImageElement | null>;
  width: number;
  preview: (width: number | null) => void;
  commit: (width: number | null) => void;
  focusEditor: () => void;
}

interface Drag {
  id: number;
  x: number;
  y: number;
  aspect: number;
  scale: number;
  limit: number;
  start: number;
  next: number;
}

const MIN_WIDTH = 16;

function columnWidth(handle: HTMLInputElement) {
  return handle.closest<HTMLElement>('p, [role="textbox"]')?.clientWidth;
}

export function ImageResizeHandle({ image, width, preview, commit, focusEditor }: ImageResizeHandleProps) {
  const drag = useRef<Drag | null>(null);
  const [limit, setLimit] = useState<number>();

  const cancel = (event?: { pointerId: number }) => {
    if (!drag.current || (event && event.pointerId !== drag.current.id)) return;
    drag.current = null;
    preview(null);
  };

  const reset = () => {
    cancel();
    commit(null);
    focusEditor();
  };

  return (
    <input
      type="range"
      className={styles.imageResize}
      aria-label={tx("Image width (px)")}
      title={tx("Drag or use the arrow keys to resize. Double-click or press Enter to reset.")}
      min={Math.min(MIN_WIDTH, Math.round(width))}
      max={limit ?? Math.round(width)}
      value={Math.round(width)}
      onFocus={(e) => setLimit(columnWidth(e.currentTarget))}
      onBlur={() => {
        cancel();
        setLimit(undefined);
      }}
      onChange={(e) => {
        if (!drag.current) commit(e.currentTarget.valueAsNumber);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || drag.current || !image.current) return;
        e.preventDefault();
        e.stopPropagation();
        const handle = e.currentTarget;
        const rect = image.current.getBoundingClientRect();
        const max = columnWidth(handle);
        if (!max || !rect.width || !rect.height) return;
        // Start at the visible size (which may be fitted to the pane), but store
        // unzoomed pixels so changing the preview font doesn't change the file.
        const scale = Number(getComputedStyle(handle).getPropertyValue("--markdown-zoom-scale")) || 1;
        const start = Math.max(1, Math.round(rect.width / scale));
        handle.focus({ preventScroll: true });
        handle.setPointerCapture(e.pointerId);
        drag.current = {
          id: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          aspect: rect.width / rect.height,
          scale,
          limit: max,
          start,
          next: start,
        };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        const dx = e.clientX - d.x;
        const dy = (e.clientY - d.y) * d.aspect;
        const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
        const next = d.start + Math.round(delta / d.scale);
        d.next = Math.min(d.limit, Math.max(Math.min(MIN_WIDTH, d.start), next));
        preview(d.next);
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        cancel();
        if (d.next !== d.start) {
          commit(d.next);
          // Return undo/redo to ProseMirror instead of the native range input.
          focusEditor();
        }
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onDoubleClick={reset}
      onKeyDown={(e) => {
        if (e.key !== "Escape" && e.key !== "Enter") return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Enter") reset();
        else {
          cancel();
          focusEditor();
        }
      }}
    />
  );
}
