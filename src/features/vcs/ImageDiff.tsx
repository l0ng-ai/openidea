import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import { useStore } from "zustand";
import { onEditorEvent } from "@/editor/api";
import { isSvgPath } from "@/features/viewers/fileKinds";
import { useForwardFocus } from "@/features/viewers/forwardFocus";
import { useT, useTx } from "@/platform/i18n";
import { Button, IconButton, SegmentedControl, Select, Slider, T } from "@/ui";
import { useEditorDocuments } from "@/workbench/contributions";
import { emptyStagedStatus, stagedDiffPath, stagedDocumentAtPath } from "./stagedDocument";
import { sideFile, sideLabel, type DiffData } from "./diffInput";
import { IMAGE_DIFF_MODES, loadDiffOptions, saveDiffOptions } from "./diffOptions";
import { loadImageFrames, type ImageFrame } from "./imageDiffFrames";
import { INITIAL_SWIPE_POSITION, swipePositionAfterKey, swipePositionAt } from "./imageSwipe";
import { canComparePixels, imageBounds, paintPixelDifference, type ImageSize } from "./imagePixels";
import { useVcs } from "./store";
import styles from "./ImageDiff.module.css";

/**
 * The after revision's opacity in Onion skin when a diff opens, in percent.
 */
const INITIAL_ONION_OPACITY = 50;

function frameSize(frame: ImageFrame) {
  return frame.kind === "ready" ? [frame.size] : [];
}

function Pane({ label, detail, children }: { label: string; detail?: ReactNode; children: ReactNode }) {
  return (
    <section className={styles.pane} aria-label={label}>
      <div className={styles.heading}>
        <strong title={label}>{label}</strong>
        {detail && <span>{detail}</span>}
      </div>
      <div className={styles.surface} data-wheel-scroll>
        {children}
      </div>
    </section>
  );
}

function imageStyle(size: ImageSize, bounds: ImageSize): CSSProperties {
  return { width: (100 * size.width) / bounds.width + "%", height: (100 * size.height) / bounds.height + "%" };
}

function PixelDifference({ before, after, bounds }: { before: ImageFrame; after: ImageFrame; bounds: ImageSize }) {
  const tx = useTx();
  const t = useT();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [result, setResult] = useState<number | "error" | null>(null);
  const extent = imageBounds([...frameSize(before), ...frameSize(after)]);
  const empty = before.kind === "absent" && after.kind === "absent";
  const comparable = before.kind !== "error" && after.kind !== "error" && canComparePixels(extent);
  useEffect(() => {
    const mask = canvas.current;
    if (!mask || !comparable) return;
    try {
      mask.width = extent.width;
      mask.height = extent.height;
      const ctx = mask.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("Canvas unavailable");
      const pixels = (frame: ImageFrame) => {
        if (frame.kind !== "ready") return null;
        const { width, height } = frame.size;
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(frame.image, 0, 0);
        return ctx.getImageData(0, 0, width, height);
      };
      const left = pixels(before);
      const right = pixels(after);
      const out = ctx.createImageData(extent.width, extent.height);
      const count = paintPixelDifference(left, right, out);
      ctx.putImageData(out, 0, 0);
      setResult(count);
    } catch {
      setResult("error");
    }
    return () => {
      mask.width = mask.height = 0;
    };
  }, [before, after, comparable, extent.width, extent.height]);
  const message =
    before.kind === "error" || after.kind === "error" || result === "error"
      ? tx("Pixel differences unavailable")
      : empty
        ? tx("No images to compare")
        : !comparable
          ? tx("Image dimensions exceed the pixel comparison limit")
          : null;
  const count = empty ? 0 : result;
  return (
    <Pane
      label={tx("Changed pixels")}
      detail={<span role="status">{typeof count === "number" && t("vcs.imageDiff.changedPixels", { count })}</span>}
    >
      {message ? (
        <span className={styles.message}>{message}</span>
      ) : (
        <div className={styles.plane}>
          <canvas
            ref={canvas}
            role="img"
            aria-label={tx("Pixel difference mask")}
            className={styles.art}
            style={imageStyle(extent, bounds)}
          />
        </div>
      )}
    </Pane>
  );
}

/**
 * Why a revision shows no image: still loading, absent on this side, or unreadable.
 */
function FrameMessage({ frame }: { frame: ImageFrame | undefined }) {
  const tx = useTx();
  return (
    <span className={styles.message}>
      {!frame ? (
        <T>Loading…</T>
      ) : frame.kind === "absent" ? (
        <T>No image on this side</T>
      ) : frame.kind === "error" ? (
        tx`Cannot show the image: ${frame.error}`
      ) : null}
    </span>
  );
}

/**
 * One revision of a stacked comparison; a revision without an image leaves its layer empty.
 */
function StackedLayer({ frame, label, bounds }: { frame: ImageFrame; label: string; bounds: ImageSize }) {
  if (frame.kind !== "ready") {
    return null;
  }
  return (
    <img
      src={frame.image.src}
      alt={label}
      draggable={false}
      className={styles.art}
      style={imageStyle(frame.size, bounds)}
    />
  );
}

/**
 * The two revisions a stacked comparison (Swipe, Onion skin) lays over each other.
 */
interface StackedComparisonProps {
  /**
   * The before revision; undefined while loading.
   */
  before: ImageFrame | undefined;
  /**
   * The after revision; undefined while loading.
   */
  after: ImageFrame | undefined;
  beforeLabel: string;
  afterLabel: string;
  /**
   * The extent of both images, which each is placed in from the top left.
   */
  bounds: ImageSize;
}

/**
 * Whether both revisions can be stacked, and otherwise the frame whose message to show
 * instead: undefined while one is still loading, or the unreadable one.
 */
function stackState(before: ImageFrame | undefined, after: ImageFrame | undefined) {
  if (!before || !after) {
    return { ready: false, blocking: undefined };
  }
  const unreadable = [before, after].find((frame) => frame.kind === "error");
  return { ready: !unreadable, blocking: unreadable };
}

/**
 * Names the revision a stacked comparison has no image for (an added or deleted image),
 * so its empty layer isn't mistaken for a rendering problem.
 */
function MissingRevisionNote({ before, after, beforeLabel, afterLabel }: Omit<StackedComparisonProps, "bounds">) {
  const tx = useTx();
  const missingLabel = before?.kind === "absent" ? beforeLabel : after?.kind === "absent" ? afterLabel : null;
  if (missingLabel === null) {
    return null;
  }
  return <span className={styles.missing}>{missingLabel + ": " + tx("No image on this side")}</span>;
}

/**
 * Both revisions stacked in one pane with a vertical divider: left of it shows the
 * before revision, right of it the after one. Drag the divider, or focus it and use the
 * arrow keys, Page Up/Down, Home and End.
 */
function SwipeComparison({ before, after, beforeLabel, afterLabel, bounds }: StackedComparisonProps) {
  const tx = useTx();
  const divider = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(INITIAL_SWIPE_POSITION);
  const stack = stackState(before, after);
  const moveToPointer = (event: PointerEvent<HTMLDivElement>) => {
    const plane = event.currentTarget.getBoundingClientRect();
    setPosition(swipePositionAt(event.clientX, plane.left, plane.width));
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    divider.current?.focus();
    moveToPointer(event);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      moveToPointer(event);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = swipePositionAfterKey(event.key, event.shiftKey, position);
    if (next === null) {
      return;
    }
    event.preventDefault();
    setPosition(next);
  };
  const rounded = Math.round(position);
  return (
    <Pane
      label={beforeLabel + " ↔ " + afterLabel}
      detail={<MissingRevisionNote before={before} after={after} beforeLabel={beforeLabel} afterLabel={afterLabel} />}
    >
      {stack.ready && before && after ? (
        <div
          className={clsx(styles.plane, styles.swipe)}
          style={{ "--swipe": position + "%" } as CSSProperties}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
        >
          <StackedLayer frame={before} label={beforeLabel} bounds={bounds} />
          <div className={styles.swipeAfter}>
            <StackedLayer frame={after} label={afterLabel} bounds={bounds} />
          </div>
          <div
            ref={divider}
            role="slider"
            tabIndex={0}
            aria-label={tx("Swipe divider")}
            aria-orientation="horizontal"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={rounded}
            aria-valuetext={rounded + "%"}
            className={styles.divider}
            onKeyDown={onKeyDown}
          />
        </div>
      ) : (
        <FrameMessage frame={stack.blocking} />
      )}
    </Pane>
  );
}

/**
 * Both revisions stacked in one pane, the after one over the before one; a slider in the
 * pane's heading fades the after revision in and out.
 */
function OnionComparison({ before, after, beforeLabel, afterLabel, bounds }: StackedComparisonProps) {
  const [opacity, setOpacity] = useState(INITIAL_ONION_OPACITY);
  const stack = stackState(before, after);
  return (
    <Pane
      label={beforeLabel + " ↔ " + afterLabel}
      detail={
        <span className={styles.headingTools}>
          <MissingRevisionNote before={before} after={after} beforeLabel={beforeLabel} afterLabel={afterLabel} />
          <Slider
            className={styles.opacity}
            aria-label="After opacity"
            value={opacity}
            min={0}
            max={100}
            unit="%"
            disabled={!stack.ready}
            onChange={setOpacity}
          />
        </span>
      }
    >
      {stack.ready && before && after ? (
        <div className={styles.plane} style={{ "--onion": opacity / 100 } as CSSProperties}>
          <StackedLayer frame={before} label={beforeLabel} bounds={bounds} />
          <div className={styles.onionAfter}>
            <StackedLayer frame={after} label={afterLabel} bounds={bounds} />
          </div>
        </div>
      ) : (
        <FrameMessage frame={stack.blocking} />
      )}
    </Pane>
  );
}

export function ImageDiff({
  data,
  onSource,
  toolbarActions,
  forwardFocus = false,
}: {
  data: DiffData;
  onSource?: () => void;
  toolbarActions?: ReactNode;
  forwardFocus?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  useForwardFocus(root);
  const tx = useTx();
  const { left, middle, right, path } = data;
  const sides = useMemo(() => (middle ? [left, middle, right] : [left, right]), [left, middle, right]);
  const immutable = sides.every(
    (side) => side.type === "text" || (side.type === "rev" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(side.rev)),
  );
  const version = useVcs((s) => (immutable ? 0 : s.version));
  const stagedPath = stagedDiffPath(data);
  const indexDoc = useEditorDocuments(() =>
    stagedPath && isSvgPath(stagedPath) ? stagedDocumentAtPath(stagedPath) : undefined,
  );
  const stagedDraft = useStore(indexDoc?.status ?? emptyStagedStatus, (s) =>
    s.base && s.text !== s.base.text ? s.text : null,
  );
  const [documentVersion, setDocumentVersion] = useState(0);
  useEffect(() => {
    const files = sides.map((side) => sideFile(side, path));
    if (!files.some(Boolean)) return;
    return onEditorEvent((e) => {
      if ((e.type === "docSaved" || (e.type === "docChanged" && isSvgPath(e.path))) && files.includes(e.path))
        setDocumentVersion((n) => n + 1);
    });
  }, [path, sides]);

  const request = useMemo(
    () => ({ path, sides, version, documentVersion, stagedDraft }),
    [path, sides, version, documentVersion, stagedDraft],
  );
  const [loaded, setLoaded] = useState<{ request: typeof request; frames: ImageFrame[] }>();
  useEffect(() => {
    let cancelled = false;
    void loadImageFrames(request.path, request.sides, () => cancelled).then((frames) => {
      if (!cancelled) setLoaded({ request, frames });
    });
    return () => {
      cancelled = true;
    };
  }, [request]);
  const frames = loaded?.request === request ? loaded.frames : undefined;
  const labels = sides.map((side) => tx(sideLabel(side)));
  const [mode, setMode] = useState(() => loadDiffOptions().imageMode);
  const [fit, setFit] = useState(true);
  const [pair, setPair] = useState("0-1");
  const pairs: readonly (readonly [number, number])[] = middle
    ? [
        [0, 1],
        [1, 2],
        [0, 2],
      ]
    : [[0, 1]];
  const selected = pairs.find((p) => p.join("-") === pair) ?? pairs[0]!;
  const highlight = mode === "difference";
  const visible = mode === "sideBySide" ? sides.map((_, i) => i) : selected;
  const bounds = imageBounds(visible.flatMap((i) => (frames?.[i] ? frameSize(frames[i]!) : [])));
  const hasImage = frames?.some((frame) => frame.kind === "ready");

  return (
    <div ref={forwardFocus ? root : undefined} tabIndex={-1} className={styles.root}>
      <div role="toolbar" aria-label={tx("Image diff")} className={styles.toolbar}>
        <SegmentedControl
          className={styles.modes}
          aria-label="Comparison mode"
          value={mode}
          options={IMAGE_DIFF_MODES}
          disabled={!hasImage}
          onChange={(next) => {
            setMode(next);
            saveDiffOptions({ ...loadDiffOptions(), imageMode: next });
            if (next === "difference") {
              setFit(false);
            }
          }}
        />
        {mode !== "sideBySide" && middle && (
          <Select
            value={pair}
            options={pairs.map(([a, b]) => ({
              value: [a, b].join("-"),
              label: labels[a] + " ↔ " + labels[b],
              verbatim: true,
            }))}
            aria-label="Compare revisions"
            onChange={setPair}
          />
        )}
        <span className={styles.separator} />
        <IconButton icon="actual-size" size="small" title="Actual Size" pressed={!fit} onClick={() => setFit(false)} />
        <IconButton icon="maximize" size="small" title="Fit to Window" pressed={fit} onClick={() => setFit(true)} />
        {onSource && (
          <Button size="small" variant="ghost" onClick={onSource}>
            View source diff
          </Button>
        )}
        <div className={styles.actions}>{toolbarActions}</div>
      </div>
      <div
        className={styles.panes}
        data-fit={fit || undefined}
        style={
          {
            "--plane-width": (bounds.width || 1) + "px",
            "--plane-ratio": (bounds.width || 1) / (bounds.height || 1),
          } as CSSProperties
        }
      >
        {mode === "onion" ? (
          <OnionComparison
            before={frames?.[selected[0]]}
            after={frames?.[selected[1]]}
            beforeLabel={labels[selected[0]]!}
            afterLabel={labels[selected[1]]!}
            bounds={bounds}
          />
        ) : mode === "swipe" ? (
          <SwipeComparison
            before={frames?.[selected[0]]}
            after={frames?.[selected[1]]}
            beforeLabel={labels[selected[0]]!}
            afterLabel={labels[selected[1]]!}
            bounds={bounds}
          />
        ) : (
          visible.map((i) => {
            const frame = frames?.[i];
            const dimensions = frame?.kind === "ready" && frame.intrinsic.width + " × " + frame.intrinsic.height;
            return (
              <Pane key={i} label={labels[i]!} detail={dimensions}>
                {frame?.kind === "ready" ? (
                  <div className={styles.plane}>
                    <img
                      src={frame.image.src}
                      alt={labels[i]!}
                      draggable={false}
                      className={styles.art}
                      style={imageStyle(frame.size, bounds)}
                    />
                  </div>
                ) : (
                  <FrameMessage frame={frame} />
                )}
              </Pane>
            );
          })
        )}
        {highlight && frames && hasImage && (
          <PixelDifference
            key={selected.join("-")}
            before={frames[selected[0]]!}
            after={frames[selected[1]]!}
            bounds={bounds}
          />
        )}
      </div>
    </div>
  );
}
