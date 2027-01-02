/**
 * Pointer-driven drag & drop between components. HTML5 drag and drop can't be
 * used: with the window's native file drop enabled, the webview never sees
 * dragover / drop for drags that start inside it. Sources start a drag with
 * `startPointerDrag` (or drive a `DragSession` themselves); targets register
 * an element with `registerDropTarget` and are told about drags over it.
 */
import { pointerOverOtherWindow } from "@/platform/dragOut";
import styles from "./pointerDrag.module.css";

/** What is dragged: `type` is matched by targets (e.g. `application/x-openidea-editor-tab`). */
export interface DragData {
  type: string;
  payload: string;
  /** Lossless list of dragged paths for path drags (preserves POSIX filenames containing `\n`). */
  paths?: readonly string[];
}

/** Project files dragged from the Project view: `payload` is the paths joined by `\n`, folders ending with `/`. */
export const FILES_DRAG = "application/x-openidea-files";
/** Files and folders dragged from Remote Host: `payload` is JSON `{ server, paths }` (remote paths). */
export const REMOTE_FILES_DRAG = "application/x-openidea-remote-files";
/**
 * Changed files dragged from the Commit tool window's Changes tree: `payload` is the absolute
 * paths joined by `\n`. A change list takes them into it; the agent composer references them.
 */
export const CHANGES_DRAG = "application/x-openidea-changes";

export interface DropTarget {
  accepts(type: string, data: DragData): boolean;
  /** The pointer moved over the target. */
  over(data: DragData, x: number, y: number): void;
  /** The pointer left the target, or the drag ended elsewhere / was cancelled. */
  leave(): void;
  drop(data: DragData, x: number, y: number): void;
}

const targets = new Map<Element, DropTarget>();

export function registerDropTarget(el: Element, target: DropTarget): () => void {
  targets.set(el, target);
  return () => {
    if (targets.get(el) === target) targets.delete(el);
  };
}

/** The innermost registered target under (x, y) accepting `data`. */
function targetAt(data: DragData, x: number, y: number): DropTarget | null {
  for (let el = document.elementFromPoint(x, y); el; el = el.parentElement) {
    const t = targets.get(el);
    if (t?.accepts(data.type, data)) return t;
  }
  return null;
}

export interface DragSession {
  /** Updates hover feedback; true when a target under (x, y) accepts the drag. */
  move(x: number, y: number): boolean;
  /** Drops on the target under (x, y); false when there is none. */
  drop(x: number, y: number): boolean;
  cancel(): void;
}

/**
 * Whether client point (`x`, `y`) is outside `rect` (the window's viewport):
 * a tab drag released there detaches into a new window instead of reordering.
 * Pure, so detach tests don't need a DOM.
 */
export function isOutsideWindow(
  rect: { left: number; top: number; right: number; bottom: number },
  x: number,
  y: number,
): boolean {
  return x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom;
}

export interface WindowLeaveWatch {
  move(x: number, y: number): boolean;
  stop(): void;
}

export function watchWindowLeave(onLeave: () => void): WindowLeaveWatch {
  let watching = true;
  let mayAsk = true;
  const leave = () => {
    watching = false;
    onLeave();
  };
  const askWhichWindowIsInFront = async () => {
    mayAsk = false;
    try {
      const overOther = await pointerOverOtherWindow();
      mayAsk = true;
      if (overOther && watching) leave();
    } catch (e) {
      console.warn("could not tell which window is under the pointer", e);
    }
  };
  return {
    move(x, y) {
      const viewport = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
      if (isOutsideWindow(viewport, x, y)) {
        leave();
        return true;
      }
      if (mayAsk) void askWhichWindowIsInFront();
      return false;
    },
    stop() {
      watching = false;
    },
  };
}

export type DropEdge = "left" | "right" | "top" | "bottom";

/**
 * Where a drop at (`x`, `y`) over `rect` lands: the nearest edge when within its
 * outer quarter (a tab dropped there splits off a new pane), else the middle.
 */
export function dropZoneAt(
  x: number,
  y: number,
  rect: { left: number; top: number; width: number; height: number },
): DropEdge | "center" {
  const fx = (x - rect.left) / Math.max(1, rect.width);
  const fy = (y - rect.top) / Math.max(1, rect.height);
  const edges: Array<[DropEdge, number]> = [
    ["left", fx],
    ["right", 1 - fx],
    ["top", fy],
    ["bottom", 1 - fy],
  ];
  const [edge, dist] = edges.reduce((a, b) => (b[1] < a[1] ? b : a));
  return dist < 0.25 ? edge : "center";
}

export function dragSession(data: DragData): DragSession {
  let current: DropTarget | null = null;
  const enter = (t: DropTarget | null) => {
    if (t === current) return;
    current?.leave();
    current = t;
  };
  return {
    move(x, y) {
      enter(targetAt(data, x, y));
      current?.over(data, x, y);
      return !!current;
    },
    drop(x, y) {
      const t = targetAt(data, x, y);
      enter(null);
      t?.drop(data, x, y);
      return !!t;
    },
    cancel: () => enter(null),
  };
}

/** Movement before a press becomes a drag, px. */
const DRAG_THRESHOLD = 4;

/**
 * Marks a pointer drag as running until the returned function is called: no text
 * selection, and editable text out of hit testing. WebKit starts a selection in
 * editable text the pointer passes over even when the press selected nothing
 * (#3334), so every pointer-driven drag, built on `startPointerDrag` or not, uses this.
 */
export function beginDrag(cursor: "grabbing" | "default" = "grabbing"): () => void {
  window.getSelection()?.removeAllRanges();
  const html = document.documentElement;
  html.classList.add(styles.dragging!);
  if (cursor === "default") html.classList.add(styles.defaultCursor!);
  return () => html.classList.remove(styles.dragging!, styles.defaultCursor!);
}

/** Settings › Appearance › "Drag-and-drop with Alt pressed only" for tabs and stripe buttons. */
let requiresAlt = () => false;
export function setDragRequiresAlt(fn: () => boolean) {
  requiresAlt = fn;
}
export const dragRequiresAlt = () => requiresAlt();

export interface PointerDrop {
  x: number;
  y: number;
  /** True when a registered target accepted the drop. */
  accepted: boolean;
}

/**
 * Starts a drag from a primary-button press on `source` once the pointer moved
 * past the threshold; a ghost copy of `source` follows the pointer. Escape
 * cancels. `onEnd` gets whether the drag happened (to swallow the click) and,
 * when it did, where the pointer was released and whether a target accepted it
 * (an editor tab released outside the window detaches into a new window).
 */
export function startPointerDrag(
  e: { button: number; pointerType?: string; clientX: number; clientY: number; altKey: boolean },
  source: HTMLElement,
  data: DragData,
  opts: {
    onStart?: () => void;
    onEnd?: (dragged: boolean, drop?: PointerDrop) => void;
    /** Not subject to "Drag-and-drop with Alt pressed only" (tabs and stripe buttons). */
    always?: boolean;
    /**
     * Classes of the container `source` is styled by (a tab strip's): the ghost is wrapped in a
     * `display: contents` element carrying them, so the container's descendant rules still match it.
     */
    ghostContext?: string;
    /**
     * Builds the ghost node instead of cloning `source` — e.g. a compact list of the dragged names
     * rather than the full-width row. `null` falls back to the clone. Placed at the press point.
     */
    ghost?: () => HTMLElement | null;
    /**
     * Called when the pointer leaves the window while the drag is active, past its edges or over
     * another window in front of it; returning `true` hands ownership to an OS drag and tears
     * down the in-window drag ghost.
     */
    onLeaveWindow?: () => boolean;
  } = {},
) {
  if (e.button !== 0 || (!opts.always && requiresAlt() && !e.altKey)) return;
  // A finger panning a phone tree or tab strip must not start a desktop drag.
  if (e.pointerType === "touch" && source.closest("[data-mobile-shell]")) return;
  const start = { x: e.clientX, y: e.clientY };
  let ghost: HTMLElement | null = null;
  let context: HTMLElement | null = null;
  let endDrag: (() => void) | null = null;
  const session = dragSession(data);
  const { onLeaveWindow } = opts;
  const windowLeave = onLeaveWindow
    ? watchWindowLeave(() => {
        session.cancel();
        cleanup();
        if (onLeaveWindow()) opts.onEnd?.(true);
      })
    : null;
  const onMove = (ev: PointerEvent) => {
    if (!ghost) {
      // macOS WebKit can deliver a tap's pointerup before its pointerdown, so a
      // press with no button held would otherwise start a phantom drag.
      if (!(ev.buttons & 1)) return onCancel();
      if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_THRESHOLD) return;
      const custom = opts.ghost?.() ?? null;
      ghost = custom ?? (source.cloneNode(true) as HTMLElement);
      ghost.classList.add(styles.ghost!);
      ghost.setAttribute("aria-hidden", "true");
      if (custom) {
        // Inline: the copied classes (a tab's `position: relative`) can load after `.ghost`.
        Object.assign(ghost.style, { position: "fixed", left: `${start.x}px`, top: `${start.y}px` });
      } else {
        ghost.removeAttribute("id");
        ghost.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
        const r = source.getBoundingClientRect();
        Object.assign(ghost.style, {
          // Inline: the copied classes (a tab's `position: relative`) can load after `.ghost`.
          position: "fixed",
          left: `${r.left}px`,
          top: `${r.top}px`,
          width: `${r.width}px`,
          height: `${r.height}px`,
        });
      }
      if (opts.ghostContext) {
        context = document.createElement("div");
        context.className = opts.ghostContext;
        context.style.display = "contents";
        context.appendChild(ghost);
      }
      document.body.appendChild(context ?? ghost);
      endDrag = beginDrag();
      opts.onStart?.();
    }
    // Late moves after release may still precede the pointerup; ignore, don't cancel the drop.
    if (!(ev.buttons & 1)) return;
    if (windowLeave?.move(ev.clientX, ev.clientY)) return;
    ghost.style.transform = `translate(${ev.clientX - start.x}px, ${ev.clientY - start.y}px)`;
    ghost.classList.toggle(styles.noTarget!, !session.move(ev.clientX, ev.clientY));
  };
  const onUp = (ev: PointerEvent) => {
    const dragged = !!ghost;
    cleanup();
    if (!dragged) {
      opts.onEnd?.(false);
      return;
    }
    const accepted = session.drop(ev.clientX, ev.clientY);
    opts.onEnd?.(true, { x: ev.clientX, y: ev.clientY, accepted });
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !ghost) return;
    ev.preventDefault();
    ev.stopPropagation();
    session.cancel();
    cleanup();
    opts.onEnd?.(true);
  };
  const cleanup = () => {
    windowLeave?.stop();
    window.removeEventListener("pointerdown", onCancel, true);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKey, true);
    (context ?? ghost)?.remove();
    endDrag?.();
  };
  const onCancel = () => {
    session.cancel();
    const dragged = !!ghost;
    cleanup();
    opts.onEnd?.(dragged);
  };
  window.addEventListener("pointerdown", onCancel, true);
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("keydown", onKey, true);
  return onCancel;
}
