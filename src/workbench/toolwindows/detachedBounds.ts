import type { Window as NativeWindow } from "@tauri-apps/api/window";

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

/** Dragging reports every step; the place it ends at is kept. */
const SETTLED_MS = 200;

async function remember(id: string, window: NativeWindow): Promise<void> {
  const special = await Promise.all([window.isFullscreen(), window.isMaximized(), window.isMinimized()]);
  if (special.some(Boolean)) return;
  const [scale, inner, outer] = await Promise.all([
    window.scaleFactor(),
    window.innerSize(),
    window.outerPosition().catch(() => null),
  ]);
  const width = Math.round(inner.width / scale);
  const height = Math.round(inner.height / scale);
  if (width < 200 || height < 120) return;
  const place = outer && { left: Math.round(outer.x / scale), top: Math.round(outer.y / scale) };
  localStorage.setItem(KEY, JSON.stringify({ ...read(), [id]: { width, height, ...place } }));
}

/** Remembers where the user moves `window` and its size, until the returned function is called. */
export function trackDetachedBounds(id: string, window: NativeWindow): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      // Closed meanwhile, or storage is unavailable: the last bounds stay.
      void remember(id, window).catch(() => {});
    }, SETTLED_MS);
  };
  const stops: (() => void)[] = [];
  const listen = async () => {
    for (const stop of [await window.onResized(changed), await window.onMoved(changed)]) {
      if (stopped) stop();
      else stops.push(stop);
    }
  };
  void listen().catch((e) => console.warn("cannot track the tool window's bounds", e));
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const stop of stops) stop();
  };
}
