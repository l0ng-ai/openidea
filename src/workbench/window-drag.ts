import { invoke } from "@tauri-apps/api/core";
import { commands } from "@/platform/ipc";
import { guessOs } from "@/platform/platformInfo";

/**
 * Title bar drag on macOS and Windows, replacing Tauri's injected `data-tauri-drag-region` script
 * there. That script starts the native drag on any `mousedown`.
 *
 * On macOS, WebKit can deliver a tap's `mousedown` after the button is already up; AppKit then
 * drags the window until the next click. Here the drag starts only while the button is down
 * (`buttons` here, and again natively in `window_start_drag`).
 *
 * On Windows, a click that activates a background window also starts that drag. `start_dragging`
 * posts `WM_NCLBUTTONDOWN`/`HTCAPTION`; if the button is already up when that message runs (the
 * invoke is async, and an activation click is a short press), Win32's move loop follows the cursor
 * until the next click (#7142). A press only arms the drag; the native drag starts on a move while
 * the button is still held, and `window_start_drag` checks `GetAsyncKeyState` before
 * `start_dragging`.
 *
 * Linux keeps the Tauri attribute.
 */
const REGION = "data-window-drag-region";

/** Attribute that makes an element a title bar drag region on this OS. */
export const windowDragRegion: Record<string, string> =
  guessOs() === "macos" || guessOs() === "windows" ? { [REGION]: "" } : { "data-tauri-drag-region": "" };

const CLICKABLE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "LABEL", "SUMMARY"]);
const INTERACTIVE_ROLES = new Set(["button", "link", "menuitem", "tab", "checkbox", "radio", "switch", "option"]);
/** Pixels of movement while the button is held before a Windows title-bar drag starts. */
const DRAG_MOVE_THRESHOLD = 4;

function isClickable(el: HTMLElement) {
  const editable = el.getAttribute("contenteditable");
  const tabindex = el.getAttribute("tabindex");
  return (
    CLICKABLE_TAGS.has(el.tagName) ||
    (editable !== null && editable !== "false") ||
    (tabindex !== null && tabindex !== "-1") ||
    INTERACTIVE_ROLES.has(el.getAttribute("role") ?? "")
  );
}

/** Same rules as Tauri's script: a bare attribute counts only for direct clicks, `deep` for the subtree. */
function isDragRegion(path: EventTarget[], region = REGION) {
  for (const el of path) {
    if (!(el instanceof HTMLElement)) continue;
    const attr = el.getAttribute(region);
    if (attr === null) {
      if (isClickable(el)) return false;
      continue;
    }
    if (attr === "false") return false;
    if (attr === "deep") return true;
    return el === path[0];
  }
  return false;
}

interface Deps {
  enabled?: boolean;
  start?: () => unknown;
  toggleMaximize?: () => unknown;
  /**
   * When true (Windows), start the native drag on a move while the button is still held, not on
   * the press. A double-click still toggles maximize on the second press, as Tauri's script does.
   */
  startOnMove?: boolean;
  /** When true, a press on the drag region does nothing (full-screen Windows, see #6029). */
  isFullscreen?: () => boolean;
}

/** Installs the handlers on macOS and Windows (no-op elsewhere); returns the uninstall function. */
export function installWindowDrag({
  enabled = guessOs() === "macos" || guessOs() === "windows",
  start = () => commands.windowStartDrag(),
  toggleMaximize = () => invoke("plugin:window|internal_toggle_maximize").catch(() => {}),
  startOnMove = guessOs() === "windows",
  isFullscreen = () => false,
}: Deps = {}): () => void {
  if (!enabled) return () => {};
  let down = { x: 0, y: 0 };
  let pending = false;

  const inRegion = (e: MouseEvent) =>
    e.button === 0 && (e.detail === 1 || e.detail === 2) && isDragRegion(e.composedPath()) && !isFullscreen();

  const onMouseDown = (e: MouseEvent) => {
    pending = false;
    if (!inRegion(e)) return;
    // Zoom happens on mouseup on macOS, as in AppKit, so moving away cancels it.
    // On Windows it happens on the second press, matching Tauri's drag-region script.
    if (e.detail === 2) {
      down = { x: e.clientX, y: e.clientY };
      if (startOnMove) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void toggleMaximize();
      }
      return;
    }
    e.preventDefault(); // no text cursor
    e.stopImmediatePropagation();
    if (startOnMove) {
      // Arm only while the button is down; a click that already released must not stick the window.
      down = { x: e.clientX, y: e.clientY };
      pending = (e.buttons & 1) !== 0;
      return;
    }
    // A tap's mousedown arrives with the button already released: nothing to drag.
    if (e.buttons & 1) void start();
  };
  const onMouseMove = (e: MouseEvent) => {
    if (!pending) return;
    if (!(e.buttons & 1)) {
      pending = false;
      return;
    }
    if (Math.hypot(e.clientX - down.x, e.clientY - down.y) < DRAG_MOVE_THRESHOLD) return;
    pending = false;
    void start();
  };
  const onMouseUp = (e: MouseEvent) => {
    pending = false;
    if (startOnMove) return;
    if (e.button !== 0 || e.detail !== 2 || e.clientX !== down.x || e.clientY !== down.y) return;
    if (isDragRegion(e.composedPath()) && !isFullscreen()) void toggleMaximize();
  };
  const clearPending = () => {
    pending = false;
  };

  document.addEventListener("mousedown", onMouseDown);
  if (startOnMove) {
    document.addEventListener("mousemove", onMouseMove);
    window.addEventListener("blur", clearPending);
  }
  document.addEventListener("mouseup", onMouseUp);
  return () => {
    document.removeEventListener("mousedown", onMouseDown);
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    window.removeEventListener("blur", clearPending);
  };
}

/**
 * Windows and Linux: Tauri's drag-region script moves the window on a title bar press and toggles
 * maximize on a double click, in full screen too, where neither applies: dragging a full-screen
 * window or maximizing it under the full-screen frame left it in a broken state (#6029). While
 * `isFullscreen()`, a press on a drag region stops before that script (a `document` listener) sees it.
 *
 * On Windows the title bar itself uses `data-window-drag-region` and `installWindowDrag`; this guard
 * still covers leftover `data-tauri-drag-region` elements (the splash).
 */
export function installFullscreenDragGuard(isFullscreen: () => boolean, target: Window = window): () => void {
  const onMouseDown = (e: MouseEvent) => {
    if (e.button === 0 && isFullscreen() && isDragRegion(e.composedPath(), "data-tauri-drag-region"))
      e.stopPropagation();
  };
  target.addEventListener("mousedown", onMouseDown, true);
  return () => target.removeEventListener("mousedown", onMouseDown, true);
}

/** Whether this window is in full screen, kept current as it resizes (entering or leaving resizes it). */
export function trackFullscreen(): () => boolean {
  let fullscreen = false;
  void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
    const w = getCurrentWindow();
    const sync = () =>
      void w
        .isFullscreen()
        .then((on) => (fullscreen = on))
        .catch(() => {});
    sync();
    await w.onResized(sync);
  });
  return () => fullscreen;
}
