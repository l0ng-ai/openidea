import type { FileEntry } from "@/bindings";
import { callDesktop } from "@/platform/ipc";

export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"];
export const slideshowKey = "openidea.backgroundSlideshow.v1";
export const defaultSlideshow = { folder: "", minutes: 5 };
export type Slideshow = typeof defaultSlideshow;

// Only the local folder picker can start a slideshow. Never enumerate a path from project settings.
export function loadSlideshow(): Slideshow {
  try {
    const value = JSON.parse(localStorage.getItem(slideshowKey) ?? "null");
    if (
      typeof value?.folder === "string" &&
      Number.isInteger(value.minutes) &&
      value.minutes >= 0 &&
      value.minutes <= 1440
    )
      return { folder: value.folder, minutes: value.minutes };
  } catch {
    // Storage may be unavailable.
  }
  return defaultSlideshow;
}

export async function saveSlideshow(value: Slideshow) {
  if (value.folder) localStorage.setItem(slideshowKey, JSON.stringify(value));
  else localStorage.removeItem(slideshowKey);
  window.dispatchEvent(new Event(slideshowKey));
  return value;
}

export async function folderImages(path: string): Promise<string[]> {
  const entries = await callDesktop<FileEntry[]>("fs_read_dir", { path });
  return entries
    .filter(
      (e) =>
        e.kind === "file" &&
        !e.hidden &&
        !e.name.startsWith(".") &&
        IMAGE_EXTENSIONS.some((ext) => e.name.toLowerCase().endsWith("." + ext)),
    )
    .map((e) => e.path);
}

export function createSlideshow() {
  let folder = "";
  let minutes = 0;
  let current = "";
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let display: ((path: string) => void) | undefined;

  function cancel() {
    generation++;
    clearTimeout(timer);
  }

  function stop() {
    cancel();
    folder = current = "";
    display = undefined;
  }

  function schedule() {
    clearTimeout(timer);
    if (minutes) timer = setTimeout(() => void next(), minutes * 60000);
  }

  async function next() {
    if (!folder) return;
    cancel();
    const token = generation;
    const files = await folderImages(folder).catch(() => []);
    if (token !== generation) return;
    const choices = files.length > 1 ? files.filter((path) => path !== current) : files;
    current = choices[Math.floor(Math.random() * choices.length)] ?? "";
    display?.(current);
    schedule();
  }

  function start(value: Slideshow, show: (path: string) => void) {
    display = show;
    if (value.folder !== folder) {
      current = "";
      folder = value.folder;
      minutes = value.minutes;
      show("");
      void next();
    } else {
      if (minutes !== value.minutes) {
        minutes = value.minutes;
        schedule();
      }
      show(current);
    }
  }

  return { start, stop, next, active: () => !!folder };
}

export const slideshow = createSlideshow();
