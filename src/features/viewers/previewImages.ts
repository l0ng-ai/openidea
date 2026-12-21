import { call, commands, onIdeEvent } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";

/** Local images by absolute path (data URLs), shared by all previews. */
const imageCache = new Map<string, { url: Promise<string>; size: number }>();
/** What is kept of images that no loader is using: entries, and characters of data URL. */
const UNUSED_LIMIT = 64;
const UNUSED_SIZE = 32 * 1024 * 1024;
/** Images read at once by one preview. */
const MAX_READS = 4;
/** How far outside the viewport an image is read. */
const PREFETCH_PX = 600;

interface ActiveLoader {
  uses(path: string): boolean;
  changed(paths: readonly string[]): void;
}
const loaders = new Set<ActiveLoader>();
let offFs: (() => void) | null = null;

const inUse = (path: string) => [...loaders].some((loader) => loader.uses(path));

function matchesChanged(path: string, changed: readonly string[]): boolean {
  return changed.some((entry) => isSameOrInside(path, entry));
}

function ensureWatching(): void {
  offFs ??= onIdeEvent("fsChanged", (e) => {
    const changed = [...e.created, ...e.modified, ...e.removed];
    if (!changed.length) return;
    for (const cached of [...imageCache.keys()]) {
      if (matchesChanged(cached, changed)) imageCache.delete(cached);
    }
    for (const loader of [...loaders]) loader.changed(changed);
  });
}

/** Drops the oldest unused images beyond the limits. */
function trimCache(): void {
  let count = 0;
  let size = 0;
  for (const [path, entry] of [...imageCache].reverse()) {
    if (inUse(path)) continue;
    count++;
    size += entry.size;
    if (count > UNUSED_LIMIT || size > UNUSED_SIZE) imageCache.delete(path);
  }
}

export function imageUrl(path: string): Promise<string> {
  ensureWatching();
  const cached = imageCache.get(path);
  if (cached) return cached.url;
  const entry = { url: call(commands.fsReadImage(path)), size: 0 };
  entry.url.then(
    (url) => {
      entry.size = url.length;
      trimCache();
    },
    () => {
      if (imageCache.get(path) === entry) imageCache.delete(path);
    },
  );
  imageCache.set(path, entry);
  return entry.url;
}

export interface ImageSize {
  w: number;
  h: number;
}

const PLACEHOLDER = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' ";

/** An empty image of this size: it lays out exactly like the image it stands for. */
export const placeholderUrl = ({ w, h }: ImageSize) => `${PLACEHOLDER}width='${w}' height='${h}'/%3E`;
export const isPlaceholder = (url: string | null) => url?.startsWith(PLACEHOLDER) ?? false;

/**
 * Loads local preview images and reloads them whenever their disk paths change. With `lazy`,
 * only images near the viewport of `root` are read, nearest first. `reserve` gives the others
 * their size beforehand, and must set their `src` to a placeholder.
 */
export function createPreviewImageLoader(
  onLoad: (img: HTMLImageElement, url: string) => void,
  onError: (img: HTMLImageElement) => void,
  lazy?: { root: HTMLElement; reserve: (sizes: readonly [HTMLImageElement, ImageSize][]) => void },
) {
  interface Group {
    path: string;
    /** Those that should show the file now. */
    near: Set<HTMLImageElement>;
    /** An image holds the data, so keeping it cached costs nothing more. */
    held: boolean;
    gen: number;
  }
  let active = true;
  let reading = 0;
  const groups = new Map<string, Group>();
  const groupOf = new Map<Element, Group>();
  /** Files waiting to be read, with their distance from the viewport when they came near it. */
  const queue = new Map<Group, number>();
  let added: HTMLImageElement[] = [];

  const show = (group: Group, imgs: Iterable<HTMLImageElement> = group.near) => {
    const gen = group.gen;
    const current = () => active && group.gen === gen;
    return imageUrl(group.path).then(
      (url) => {
        if (!current()) return;
        for (const img of imgs) {
          group.held = true;
          onLoad(img, url);
        }
      },
      () => {
        if (current()) for (const img of imgs) onError(img);
      },
    );
  };

  const readNext = () => {
    while (active && reading < MAX_READS && queue.size) {
      const [next] = [...queue].reduce((a, b) => (b[1] < a[1] ? b : a));
      queue.delete(next);
      reading++;
      void show(next).finally(() => {
        reading--;
        readNext();
      });
    }
  };

  /** Images that came near the viewport, with their distance from it. */
  const enter = (entered: readonly (readonly [HTMLImageElement, number])[]) => {
    const cached = new Map<Group, HTMLImageElement[]>();
    for (const [img, distance] of entered) {
      const group = groupOf.get(img)!;
      group.near.add(img);
      if (imageCache.has(group.path)) {
        const imgs = cached.get(group);
        if (imgs) imgs.push(img);
        else cached.set(group, [img]);
      } else queue.set(group, Math.min(queue.get(group) ?? Infinity, distance));
    }
    for (const [group, imgs] of cached) void show(group, imgs);
    readNext();
  };

  const observer =
    lazy && typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(
          (entries) => {
            const entered: [HTMLImageElement, number][] = [];
            for (const { target, isIntersecting, boundingClientRect: rect, rootBounds } of entries) {
              const img = target as HTMLImageElement;
              if (isIntersecting) {
                const top = (rootBounds?.top ?? 0) + PREFETCH_PX;
                const bottom = (rootBounds?.bottom ?? 0) - PREFETCH_PX;
                entered.push([img, Math.max(0, top - rect.bottom, rect.top - bottom)]);
                continue;
              }
              const group = groupOf.get(img)!;
              group.near.delete(img);
              if (!group.near.size) queue.delete(group);
            }
            enter(entered);
          },
          { root: lazy.root, rootMargin: `${PREFETCH_PX}px 0px` },
        )
      : null;

  // Every image must have its size before any is measured: while they are empty, all are near.
  const place = async () => {
    const imgs = added;
    added = [];
    const now: HTMLImageElement[] = [];
    const unsized: HTMLImageElement[] = [];
    for (const img of imgs) {
      if (!observer) now.push(img);
      else if (img.hasAttribute("src")) observer.observe(img);
      else (imageCache.has(groupOf.get(img)!.path) ? now : unsized).push(img);
    }
    enter(now.map((img) => [img, 0]));
    if (!unsized.length) return;
    const sizes = new Map<Group, ImageSize | null>();
    await Promise.all(
      [...new Set(unsized.map((img) => groupOf.get(img)!))].map(async (group) => {
        const size = await call(commands.fsImageSize(group.path)).catch(() => null);
        sizes.set(group, size && { w: size[0], h: size[1] });
      }),
    );
    if (!active) return;
    const reserved: [HTMLImageElement, ImageSize][] = [];
    const unknown: HTMLImageElement[] = [];
    for (const img of unsized) {
      const size = sizes.get(groupOf.get(img)!);
      if (size) reserved.push([img, size]);
      else unknown.push(img);
    }
    if (reserved.length) lazy!.reserve(reserved);
    for (const [img] of reserved) observer!.observe(img);
    // Loading one of these later would move the text under the reader: read them now, after the others.
    enter(unknown.map((img) => [img, Number.MAX_VALUE]));
  };

  // A copied selection takes the images with it, so they are read although they are not near.
  let selectionTimer: ReturnType<typeof setTimeout> | undefined;
  const onSelection = () => {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed) return;
      const selected = [...groupOf.keys()] as HTMLImageElement[];
      enter(
        selected
          .filter((img) => isPlaceholder(img.getAttribute("src")) && selection.containsNode(img))
          .map((img) => [img, Number.MAX_VALUE]),
      );
    }, 100);
  };
  if (observer) document.addEventListener("selectionchange", onSelection);

  const self: ActiveLoader = {
    uses(path) {
      const group = groups.get(path);
      return !!group && (group.held || group.near.size > 0);
    },
    changed(paths) {
      for (const group of groups.values()) {
        if (!matchesChanged(group.path, paths)) continue;
        group.gen++;
        if (group.near.size) queue.set(group, 0);
      }
      readNext();
    },
  };
  ensureWatching();
  loaders.add(self);

  return {
    load(img: HTMLImageElement, path: string) {
      let group = groups.get(path);
      if (!group) {
        group = { path, near: new Set(), held: false, gen: 0 };
        groups.set(path, group);
      }
      const src = img.getAttribute("src");
      if (src !== null && !isPlaceholder(src)) group.held = true;
      groupOf.set(img, group);
      if (!added.length) queueMicrotask(() => active && void place());
      added.push(img);
    },
    dispose() {
      active = false;
      loaders.delete(self);
      observer?.disconnect();
      document.removeEventListener("selectionchange", onSelection);
      clearTimeout(selectionTimer);
      queue.clear();
      // A new loader for the same preview takes over in this task.
      queueMicrotask(trimCache);
    },
    /** Forgets the images of a disposed loader, so that they are read again when next shown. */
    forget() {
      for (const path of groups.keys()) if (!inUse(path)) imageCache.delete(path);
    },
  };
}
