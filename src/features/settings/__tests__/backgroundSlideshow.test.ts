import { afterEach, expect, it, vi } from "vitest";
import {
  createSlideshow,
  defaultSlideshow,
  folderImages,
  loadSlideshow,
  saveSlideshow,
  slideshowKey,
} from "../backgroundSlideshow";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", () => ({ callDesktop: read }));
const file = (name: string) => ({ name, path: "/photos/" + name, kind: "file" });
const config = { folder: "/photos", minutes: 2 };
const slides = createSlideshow();
afterEach(() => {
  slides.stop();
  vi.useRealTimers();
  read.mockReset();
  localStorage.removeItem(slideshowKey);
});

it("keeps existing installations in single-image mode and validates device settings", async () => {
  expect(loadSlideshow()).toEqual(defaultSlideshow);
  await saveSlideshow(config);
  expect(loadSlideshow()).toEqual(config);
  localStorage.setItem(slideshowKey, JSON.stringify({ ...config, minutes: -1 }));
  expect(loadSlideshow()).toEqual(defaultSlideshow);
  await saveSlideshow(defaultSlideshow);
  expect(localStorage.getItem(slideshowKey)).toBeNull();
});

it("limits the local scan to supported visible image files", async () => {
  read.mockResolvedValue([
    file("A.JPG"),
    file("b.webp"),
    file("notes"),
    file(".private.png"),
    { ...file("hidden.png"), hidden: true },
    { ...file("folder.jpg"), kind: "dir" },
    { ...file("link.png"), kind: "symlink" },
  ]);
  expect(await folderImages(config.folder)).toEqual(["/photos/A.JPG", "/photos/b.webp"]);
  expect(read).toHaveBeenCalledWith("fs_read_dir", { path: config.folder });
});

it("does not repeat a picture, resets the deadline on manual advance and supports pause", async () => {
  vi.useFakeTimers();
  read.mockResolvedValue([file("a.png"), file("b.png")]);
  const show = vi.fn();
  slides.start(config, show);
  await vi.advanceTimersByTimeAsync(60000);
  const first = show.mock.lastCall?.[0];
  expect(first).toBeTruthy();
  await slides.next();
  expect(show.mock.lastCall?.[0]).not.toBe(first);
  await vi.advanceTimersByTimeAsync(119999);
  expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(show.mock.lastCall?.[0]).toBe(first);
  slides.start({ ...config, minutes: 0 }, show);
  await vi.advanceTimersByTimeAsync(300000);
  expect(read).toHaveBeenCalledTimes(3);
  await slides.next();
  expect(show.mock.lastCall?.[0]).not.toBe(first);
});

it("ignores a pending directory read after switching to a single image", async () => {
  vi.useFakeTimers();
  let resolve!: (entries: unknown[]) => void;
  const pending = new Promise<unknown[]>((done) => {
    resolve = done;
  });
  read.mockReturnValue(pending);
  const show = vi.fn();
  slides.start(config, show);
  slides.stop();
  resolve([file("late.jpg")]);
  await vi.advanceTimersByTimeAsync(120000);
  expect(show).not.toHaveBeenCalledWith("/photos/late.jpg");
  expect(vi.getTimerCount()).toBe(0);
});

it("recovers when a missing folder comes back", async () => {
  vi.useFakeTimers();
  read.mockRejectedValueOnce(new Error("removed")).mockResolvedValue([file("a.jpg")]);
  const show = vi.fn();
  slides.start(config, show);
  await vi.advanceTimersByTimeAsync(120000);
  expect(show).toHaveBeenLastCalledWith("/photos/a.jpg");
});
