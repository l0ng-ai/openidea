/** Where the user left each detached tool window, for the next time it opens in one. */
const KEY = "openidea.toolWindows.detachedBounds";
const DEFAULT = { width: 560, height: 420 };

interface Bounds {
  width: number;
  height: number;
  left?: number;
  top?: number;
}

function read(): Record<string, Bounds> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return saved && typeof saved === "object" ? (saved as Record<string, Bounds>) : {};
  } catch {
    return {};
  }
}

/** The screen the project window is on, in the coordinates of `window.open`. */
function screenArea() {
  const s = window.screen as Screen & { availLeft?: number; availTop?: number };
  return { left: s.availLeft ?? 0, top: s.availTop ?? 0, width: s.availWidth, height: s.availHeight };
}

/** The `window.open` features for tool window `id`: its last size, and its last place while that is on this screen. */
export function detachedFeatures(id: string): string {
  const saved = Object.hasOwn(read(), id) ? read()[id] : undefined;
  const { width, height, left, top } =
    saved?.width && saved.height ? saved : { ...DEFAULT, left: undefined, top: undefined };
  const features = [`popup`, `width=${width}`, `height=${height}`];
  const area = screenArea();
  if (
    left !== undefined &&
    top !== undefined &&
    left >= area.left &&
    top >= area.top &&
    left + width <= area.left + area.width &&
    top + height <= area.top + area.height
  )
    features.push(`left=${left}`, `top=${top}`);
  return features.join(",");
}

/** Remembers the bounds of `child`, whose page is zoomed to `zoom` percent. */
export function rememberDetachedBounds(id: string, child: Window, zoom: number): void {
  const width = Math.round((child.innerWidth * zoom) / 100);
  const height = Math.round((child.innerHeight * zoom) / 100);
  // A window that is closing has no size; a full-screen one has the screen's.
  if (width < 200 || height < 120 || height >= window.screen.height) return;
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify({ ...read(), [id]: { width, height, left: child.screenX, top: child.screenY } }),
    );
  } catch {
    /* storage unavailable or full: the default size next time */
  }
}
