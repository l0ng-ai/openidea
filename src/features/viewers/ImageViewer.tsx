/**
 * Image editor kind (IDEA's image viewer): zoom in / out / fit / actual size,
 * ⌘/Ctrl+wheel zoom, transparency chessboard, pixel grid, dimensions and file size.
 * Images are read by the backend as `data:` URLs (the CSP allows those). As the preview of an SVG
 * file it shows the source as typed instead (`source`), drawn as an image so its scripts never run.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import clsx from "clsx";
import { create } from "zustand";
import { executeAction, getAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { setContext } from "@/platform/context";
import { useCanPhoneDownload } from "@/platform/phoneDownload";
import { isVirtualUri } from "@/platform/virtualDocs";
import { editorService, type EditorInput } from "@/workbench/contributions";
import { IconButton, showContextMenu, T, type MenuItem } from "@/ui";
import { ColorPicker, rememberColor } from "@/ui/ColorPicker";
import type { Rgba } from "@/ui/colorPickerValues";
import { writeClipboardPng } from "@/platform/clipboard";
import { notifications } from "@/workbench/contributions";
import { formatSize, isSvgPath } from "./fileKinds";
import { clampZoom, fitZoom, initialZoom, stepZoom, wheelZoomFactor, zoomAt, zoomLabel, type View } from "./imageZoom";
import { useForwardFocus } from "./forwardFocus";
import { loadError } from "./loadError";
import { imagePng, pixelAt } from "./imagePixels";
import styles from "./Viewers.module.css";
import { tx } from "@/platform/i18n";

export interface ImageViewerHandle {
  zoom(dir: 1 | -1): void;
  actualSize(): void;
  fit(): void;
  copyImage(): void;
  /** Opens the colour picker on the pixel at `at` (client coordinates), else at the viewer's centre. */
  showColorPicker(at?: { x: number; y: number }): void;
}

const CONTEXT_MENU = (at: { x: number; y: number }): MenuItem[] => [
  { kind: "action", action: "image.copyImage" },
  { kind: "separator" },
  { kind: "action", action: "image.toggleChessboard" },
  { kind: "action", action: "image.toggleGrid" },
  { kind: "separator" },
  { kind: "action", action: "image.zoomIn" },
  { kind: "action", action: "image.zoomOut" },
  { kind: "action", action: "image.actualSize" },
  { kind: "action", action: "image.fitToWindow" },
  { kind: "action", action: "image.showColorPicker", arg: at },
];

const CHESSBOARD_KEY = "openidea.imageViewer.chessboard";
const GRID_KEY = "openidea.imageViewer.grid";

/** IDEA's default: grid lines show from 300% zoom on, where pixels are big enough to tell apart. */
export const GRID_MIN_ZOOM = 3;

function storedChessboard(): boolean {
  try {
    return localStorage.getItem(CHESSBOARD_KEY) !== "false";
  } catch {
    return true;
  }
}

function storedGrid(): boolean {
  try {
    return localStorage.getItem(GRID_KEY) === "true";
  } catch {
    return false;
  }
}

interface ImageViewerState {
  /** The focused (or last focused) viewer, target of the image.* actions. */
  active: ImageViewerHandle | null;
  chessboard: boolean;
  /** Lines between the image's pixels (IDEA's Show Grid), off by default as there. */
  grid: boolean;
}

export const useImageViewers = create<ImageViewerState>(() => ({
  active: null,
  chessboard: storedChessboard(),
  grid: storedGrid(),
}));

export function toggleChessboard() {
  const chessboard = !useImageViewers.getState().chessboard;
  useImageViewers.setState({ chessboard });
  try {
    localStorage.setItem(CHESSBOARD_KEY, String(chessboard));
  } catch {
    // Per-viewer convenience only.
  }
}

export function toggleGrid() {
  const grid = !useImageViewers.getState().grid;
  useImageViewers.setState({ grid });
  try {
    localStorage.setItem(GRID_KEY, String(grid));
  } catch {
    // Per-viewer convenience only.
  }
}

/**
 * Lines on the image's pixel edges, drawn unscaled so they stay 1px wide. It covers only the
 * pixels from the canvas's left/top edge to one cell past its right/bottom edge, so a zoomed-in
 * large image doesn't get a layer of its full scaled size.
 */
function PixelGrid({ view, width, height }: { view: View; width: number; height: number }) {
  const { z } = view;
  const col = Math.max(0, Math.floor(-view.x / z));
  const row = Math.max(0, Math.floor(-view.y / z));
  if (col >= width || row >= height) return null;
  const left = view.x + col * z;
  const top = view.y + row * z;
  // One more pixel closes the last column and row with a line.
  return (
    <div
      aria-hidden
      className={styles.grid}
      style={{
        width: `min(${(width - col) * z + 1}px, calc(100% - ${left}px + ${z}px))`,
        height: `min(${(height - row) * z + 1}px, calc(100% - ${top}px + ${z}px))`,
        transform: `translate(${left}px, ${top}px)`,
        ["--cell" as string]: `${z}px`,
      }}
    />
  );
}

const PADDING = 32;
const NO_FOCUS_TARGET = { current: null };
const INVALID_SVG = "invalid-svg";

/** An SVG source as an image URL. */
export const svgDataUrl = (source: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;

/**
 * `source`: the SVG text to show instead of the file on disk (the SVG editor's preview); null while
 * it isn't known yet.
 */
export function ImageViewer({ input, source }: { input: EditorInput; source?: string | null }) {
  const path = input.path!;
  const tabKey = input.key;
  const live = source !== undefined;
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [size, setSize] = useState<number | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const [reload, setReload] = useState(0);
  const canDownloadToPhone = useCanPhoneDownload();
  const chessboard = useImageViewers((s) => s.chessboard);
  const grid = useImageViewers((s) => s.grid);
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const viewRef = useRef<View | null>(null);
  useLayoutEffect(() => {
    viewRef.current = view;
  }, [view]);
  const [picker, setPicker] = useState<{
    anchor: { x: number; y: number };
    value: Rgba;
    id: number;
  } | null>(null);

  useEffect(() => {
    if (live) return;
    let current = true;
    Promise.all([call(commands.fsReadImage(path)), call(commands.fsProbe(path))])
      .then(([url, probe]) => {
        if (!current) return;
        setSrc(url);
        setSize(probe.size);
      })
      .catch((e: unknown) => current && setError(loadError(tabKey, e)));
    return () => {
      current = false;
    };
  }, [tabKey, path, reload, live]);

  // The typed source: each edit is drawn again, so an invalid SVG recovers once it's valid.
  const liveSrc = useMemo(() => (source ? svgDataUrl(source) : null), [source]);
  const liveSize = useMemo(() => (source ? new TextEncoder().encode(source).length : null), [source]);
  const [invalidSrc, setInvalidSrc] = useState<string | null>(null);
  const shownSrc = live ? liveSrc : src;
  const shownSize = live ? liveSize : size;
  const shownError = live ? (invalidSrc !== null && invalidSrc === liveSrc ? INVALID_SVG : null) : error;

  const available = useCallback(() => {
    const el = canvasRef.current;
    return el ? { w: el.clientWidth - PADDING, h: el.clientHeight - PADDING } : { w: 0, h: 0 };
  }, []);

  const centered = useCallback(
    (z: number): View => {
      const el = canvasRef.current;
      const w = (natural?.w ?? 0) * z;
      const h = (natural?.h ?? 0) * z;
      return {
        z,
        x: ((el?.clientWidth ?? 0) - w) / 2,
        y: ((el?.clientHeight ?? 0) - h) / 2,
      };
    },
    [natural],
  );

  const handle: ImageViewerHandle = useMemo(
    () => ({
      zoom: (dir) =>
        setView((v) => {
          const el = canvasRef.current;
          if (!v || !el) return v;
          return zoomAt(v, stepZoom(v.z, dir), el.clientWidth / 2, el.clientHeight / 2);
        }),
      actualSize: () => setView(centered(1)),
      fit: () => {
        if (!natural) return;
        const a = available();
        setView(centered(fitZoom(natural.w, natural.h, a.w, a.h)));
      },
      copyImage: () => {
        const img = imgRef.current;
        if (!img?.complete || !img.naturalWidth) return;
        writeClipboardPng(imagePng(img)).catch((error: unknown) =>
          notifications().notify({
            level: "error",
            title: "Couldn't copy the image",
            body: String(error),
          }),
        );
      },
      showColorPicker: (at) => {
        const el = canvasRef.current;
        const img = imgRef.current;
        const v = viewRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const anchor = at ?? {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
        const sampled =
          img && v ? pixelAt(img, (anchor.x - rect.left - v.x) / v.z, (anchor.y - rect.top - v.y) / v.z) : null;
        setPicker((p) => ({
          anchor,
          value: sampled ?? [255, 255, 255, 1],
          id: (p?.id ?? 0) + 1,
        }));
      },
    }),
    [natural, available, centered],
  );

  // The viewer of the active tab is the actions' target as soon as it is shown.
  useLayoutEffect(() => {
    useImageViewers.setState({ active: handle });
    setContext("imageViewerActive", true);
    return () => {
      if (useImageViewers.getState().active !== handle) return;
      useImageViewers.setState({ active: null });
      setContext("imageViewerActive", false);
      setContext("imageViewerFocus", false);
    };
  }, [handle]);

  // Beside the source editor, the preview leaves the editor's focus alone.
  useForwardFocus(live ? NO_FOCUS_TARGET : rootRef);

  const onLoad = (img: HTMLImageElement) => {
    if (!live) return applyNatural(img.naturalWidth, img.naturalHeight);
    // WebKit keeps the old natural size when a sized <img> gets a new SVG src; measure a detached copy.
    const loaded = img.src;
    const probe = new Image();
    probe.onload = () => img.src === loaded && applyNatural(probe.naturalWidth, probe.naturalHeight);
    probe.src = loaded;
  };

  const applyNatural = (naturalW: number, naturalH: number) => {
    // SVGs without intrinsic size report 0×0; show them at a usable size.
    const w = naturalW || 300;
    const h = naturalH || 150;
    setNatural({ w, h });
    const a = available();
    const el = canvasRef.current;
    const z = initialZoom(w, h, a.w, a.h);
    setView(
      (v) =>
        v ?? {
          z,
          x: ((el?.clientWidth ?? 0) - w * z) / 2,
          y: ((el?.clientHeight ?? 0) - h * z) / 2,
        },
    );
  };

  // Native listener: React's wheel handler is passive, so preventDefault would be ignored.
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e: globalThis.WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      if (e.metaKey || e.ctrlKey) {
        const factor = wheelZoomFactor(e.deltaY, e.deltaMode);
        setView((v) => v && zoomAt(v, clampZoom(v.z * factor), e.clientX - rect.left, e.clientY - rect.top));
      } else {
        setView((v) => v && { ...v, x: v.x - e.deltaX, y: v.y - e.deltaY });
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [shownError, shownSrc]);

  const onPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0 && e.button !== 1) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
    setDragging(true);
  };
  const onPointerMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    drag.current = { ...d, x: e.clientX, y: e.clientY };
    setView((v) => v && { ...v, x: v.x + dx, y: v.y + dy });
  };
  const endDrag = (e: ReactPointerEvent) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
  };

  const z = view?.z ?? 1;
  const showGrid = grid && z >= GRID_MIN_ZOOM;
  const svg = isSvgPath(path);

  return (
    <div
      ref={rootRef}
      className={styles.root}
      tabIndex={-1}
      onFocus={() => {
        useImageViewers.setState({ active: handle });
        setContext("imageViewerFocus", true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("imageViewerFocus", false);
      }}
    >
      <div className={clsx(styles.toolbar, styles.imageToolbar)} role="toolbar" aria-label={tx("Image viewer")}>
        <div className={styles.imageActions}>
          <div className={styles.imageActionGroup}>
            <IconButton icon="chessboard" size="small" action="image.toggleChessboard" pressed={chessboard} />
            <IconButton icon="grid" size="small" action="image.toggleGrid" pressed={grid} />
            {!live && (
              <IconButton
                icon="refresh"
                size="small"
                title="Reload from Disk"
                onClick={() => {
                  setError(null);
                  setReload((n) => n + 1);
                }}
              />
            )}
            {!live && canDownloadToPhone && !isVirtualUri(path) && getAction("file.downloadToPhone") && (
              <IconButton
                icon="download"
                size="small"
                title="Download"
                onClick={() => void executeAction("file.downloadToPhone", path)}
              />
            )}
          </div>
          <div className={styles.imageActionGroup}>
            <IconButton icon="zoom-in" size="small" action="image.zoomIn" />
            <IconButton icon="zoom-out" size="small" action="image.zoomOut" />
            <IconButton icon="actual-size" size="small" action="image.actualSize" />
            <IconButton icon="maximize" size="small" action="image.fitToWindow" />
          </div>
        </div>
        {svg && !live && (
          <button
            type="button"
            className={styles.textButton}
            onClick={() => void editorService().openFile(path, { asText: true })}
          >
            <T>Open as Text</T>
          </button>
        )}
        {(natural || shownSize !== null || view) && (
          <div className={styles.imageInfo}>
            {natural && <span>{`${natural.w} × ${natural.h}`}</span>}
            {shownSize !== null && <span>{formatSize(shownSize)}</span>}
            {view && <span>{zoomLabel(z)}</span>}
          </div>
        )}
      </div>
      {shownError ? (
        <div className={styles.message}>
          {shownError === INVALID_SVG ? tx("The SVG source is not valid.") : tx`Cannot show the image: ${shownError}`}
        </div>
      ) : (
        <div
          data-wheel-scroll
          ref={canvasRef}
          className={clsx(styles.canvas, dragging && styles.dragging)}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            useImageViewers.setState({ active: handle });
            showContextMenu(e, CONTEXT_MENU({ x: e.clientX, y: e.clientY }), {
              owner: rootRef.current,
            });
          }}
        >
          {shownSrc && (
            <img
              ref={imgRef}
              src={shownSrc}
              alt={path.slice(path.lastIndexOf("/") + 1)}
              draggable={false}
              className={clsx(styles.image, chessboard && styles.chessboard, (z >= 4 || showGrid) && styles.pixelated)}
              style={
                natural && view
                  ? {
                      width: natural.w,
                      height: natural.h,
                      transform: `translate(${view.x}px, ${view.y}px) scale(${z})`,
                    }
                  : { visibility: "hidden" }
              }
              onLoad={(e) => onLoad(e.currentTarget)}
              onError={() => (live ? setInvalidSrc(shownSrc) : setError("the file is not a valid image"))}
            />
          )}
          {shownSrc && showGrid && natural && view && <PixelGrid view={view} width={natural.w} height={natural.h} />}
        </div>
      )}
      {picker && (
        <ColorPicker
          key={picker.id}
          anchor={picker.anchor}
          initial={picker.value}
          onFinish={(commit, value) => {
            if (commit) rememberColor(value);
            setPicker(null);
          }}
        />
      )}
    </div>
  );
}
