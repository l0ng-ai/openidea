import { call, commands, onIdeEvent } from "@/platform/ipc";
import { isSameOrInside } from "@/platform/paths";

/** Loaded local images by absolute path (data URLs), shared by all previews. */
const imageCache = new Map<string, Promise<string>>();
const IMAGE_CACHE_LIMIT = 64;

type ImageChangeListener = (changed: readonly string[]) => void;
const listeners = new Set<ImageChangeListener>();
let offFs: (() => void) | null = null;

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
    for (const listener of [...listeners]) listener(changed);
  });
}

export function imageUrl(path: string): Promise<string> {
  ensureWatching();
  let pending = imageCache.get(path);
  if (!pending) {
    const request = call(commands.fsReadImage(path));
    request.catch(() => {
      if (imageCache.get(path) === request) imageCache.delete(path);
    });
    if (imageCache.size >= IMAGE_CACHE_LIMIT) imageCache.delete(imageCache.keys().next().value!);
    imageCache.set(path, request);
    pending = request;
  }
  return pending;
}

/** Loads local preview images and reloads them whenever their disk paths change. */
export function createPreviewImageLoader(
  onLoad: (img: HTMLImageElement, url: string) => void,
  onError: (img: HTMLImageElement) => void,
) {
  let active = true;
  const groups = new Map<string, { imgs: HTMLImageElement[]; gen: number }>();
  let off: (() => void) | null = null;

  const apply = (
    path: string,
    group: { imgs: HTMLImageElement[]; gen: number },
    targets: readonly HTMLImageElement[],
  ) => {
    const gen = group.gen;
    imageUrl(path).then(
      (url) => {
        if (!active || group.gen !== gen) return;
        for (const img of targets) onLoad(img, url);
      },
      () => {
        if (!active || group.gen !== gen) return;
        for (const img of targets) onError(img);
      },
    );
  };

  return {
    load(img: HTMLImageElement, path: string) {
      let group = groups.get(path);
      if (!group) {
        group = { imgs: [], gen: 0 };
        groups.set(path, group);
        if (!off) {
          ensureWatching();
          const onChanged: ImageChangeListener = (changed) => {
            for (const [watchedPath, watchedGroup] of groups) {
              if (!matchesChanged(watchedPath, changed)) continue;
              watchedGroup.gen++;
              apply(watchedPath, watchedGroup, watchedGroup.imgs);
            }
          };
          listeners.add(onChanged);
          off = () => listeners.delete(onChanged);
        }
      }
      group.imgs.push(img);
      apply(path, group, [img]);
    },
    dispose() {
      active = false;
      off?.();
      groups.clear();
    },
  };
}
