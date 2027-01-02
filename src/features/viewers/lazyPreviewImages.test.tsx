import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Text } from "@codemirror/state";
import * as ipc from "@/platform/ipc";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { PaneShownProvider } from "@/ui/paneShown";
import { useLiveMarkdown } from "./markdown/live";
import { MarkdownEditor } from "./markdown/MarkdownEditor";
import { useMarkdownModes } from "./markdown/modes";
import { createPreviewImageLoader, imageUrl, isPlaceholder, placeholderUrl } from "./previewImages";
import * as previewMedia from "./previewMedia";

/** Reports only what a test says is near the viewport (0–400). */
class Observer {
  static instances: Observer[] = [];
  targets = new Set<Element>();
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit,
  ) {
    Observer.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
  takeRecords() {
    return [];
  }
}

const rect = (top: number, height: number) => new DOMRect(0, top, 800, height);
/** Scrolls images to (`top`) or away from (`null`) the viewport; every observer sees one batch. */
async function scrollTo(...positions: [HTMLImageElement, number | null][]) {
  await act(async () => {
    for (const observer of [...Observer.instances]) {
      const entries = positions
        .filter(([img]) => observer.targets.has(img))
        .map(([target, top]) => ({
          target,
          isIntersecting: top !== null,
          boundingClientRect: rect(top ?? 9000, 100),
          rootBounds: rect(-600, 1600),
        }));
      if (entries.length) {
        observer.callback(
          entries as unknown as IntersectionObserverEntry[],
          observer as unknown as IntersectionObserver,
        );
      }
    }
  });
}

const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
const changed = (...modified: string[]) =>
  act(async () => emitLocalIdeEvent({ type: "fsChanged", created: [], modified, removed: [] }));

/** The files on disk: path → contents, and what was read. */
let disk: Map<string, string>;
let reads: string[];
let pending: Map<string, () => void>;
let hold: boolean;
let sizes: ReturnType<typeof vi.fn<(path: string) => [number, number] | null>>;
const png = (content: string) => `data:image/png;base64,${content}`;

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", Observer);
  Observer.instances = [];
  disk = new Map();
  reads = [];
  pending = new Map();
  hold = false;
  sizes = vi.fn((_path: string): [number, number] | null => [640, 400]);
  vi.spyOn(ipc.commands, "fsReadImage").mockImplementation(async (path) => {
    reads.push(path);
    if (hold) await new Promise<void>((resolve) => pending.set(path, resolve));
    const data = disk.get(path);
    if (data === undefined) return { status: "error", error: { kind: "notFound", message: path } } as never;
    return { status: "ok", data };
  });
  vi.spyOn(ipc.commands, "fsImageSize").mockImplementation(async (path) => {
    if (!disk.has(path)) return { status: "error", error: { kind: "notFound", message: path } } as never;
    return { status: "ok", data: sizes(path) };
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("loading images near the viewport", () => {
  const disposers: (() => void)[] = [];
  afterEach(() => disposers.splice(0).forEach((dispose) => dispose()));

  async function start(paths: string[]) {
    const root = document.createElement("div");
    document.body.append(root);
    const reserved: HTMLImageElement[] = [];
    const failed: HTMLImageElement[] = [];
    const loader = createPreviewImageLoader(
      (img, url) => (img.src = url),
      (img) => failed.push(img),
      {
        root,
        reserve(batch) {
          for (const [img, size] of batch) {
            img.src = placeholderUrl(size);
            reserved.push(img);
          }
        },
      },
    );
    const imgs = paths.map((path) => {
      const img = document.createElement("img");
      root.append(img);
      loader.load(img, path);
      return img;
    });
    disposers.push(() => {
      loader.dispose();
      loader.forget();
      root.remove();
    });
    await flush();
    return { imgs, loader, reserved, failed };
  }
  const files = (dir: string, count: number) =>
    Array.from({ length: count }, (_, n) => {
      const path = `/p/${dir}/${n}.png`;
      disk.set(path, png(`${dir}${n}`));
      return path;
    });

  it("reads nothing until an image comes near, then the nearest first", async () => {
    const paths = files("near", 8);
    const { imgs, reserved } = await start(paths);
    expect(reserved).toHaveLength(8);
    expect(reads).toEqual([]);
    expect(Observer.instances.at(-1)!.options.rootMargin).toBe("600px 0px");

    hold = true;
    await scrollTo([imgs[0]!, -500], [imgs[1]!, -300], [imgs[2]!, 50], [imgs[3]!, 450], [imgs[4]!, 800]);
    expect(reads).toEqual([2, 3, 1, 0].map((n) => paths[n]));
    pending.get(paths[2]!)!();
    await flush();
    expect(reads.at(-1)).toBe(paths[4]);
    expect(imgs[2]!.getAttribute("src")).toBe(png("near2"));
    expect(reads).not.toContain(paths[5]);
  });

  it("reads at most four files at once and drops those scrolled away while waiting", async () => {
    const paths = files("limit", 10);
    const { imgs } = await start(paths);
    hold = true;
    await scrollTo(...imgs.map((img, n): [HTMLImageElement, number] => [img, n * 10]));
    expect(reads).toHaveLength(4);
    await scrollTo([imgs[4]!, null]);
    for (const path of paths.slice(0, 4)) pending.get(path)!();
    await flush();
    expect(reads).toHaveLength(8);
    expect(reads).not.toContain(paths[4]);
    await scrollTo([imgs[4]!, 10]);
    for (const path of reads.slice(4)) pending.get(path)!();
    await flush();
    expect(reads).toHaveLength(10);
    expect(new Set(reads).size).toBe(10);
  });

  it("reads and measures a file shared by many elements once", async () => {
    const [path] = files("shared", 1);
    const { imgs } = await start(Array.from({ length: 1024 }, () => path!));
    expect(sizes).toHaveBeenCalledTimes(1);
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect");
    await scrollTo(...imgs.map((img): [HTMLImageElement, number] => [img, 0]));
    expect(reads).toEqual([path]);
    expect(imgs.every((img) => img.getAttribute("src") === png("shared0"))).toBe(true);
    await scrollTo(...imgs.map((img): [HTMLImageElement, null] => [img, null]));
    await scrollTo(...imgs.map((img): [HTMLImageElement, number] => [img, 0]));
    expect(reads).toEqual([path]);
    expect(measure).not.toHaveBeenCalled();
  });

  it("reads an image of unknown size after the near ones, and reports one that cannot be read", async () => {
    const paths = files("unknown", 6);
    sizes.mockImplementation((path) => (path.endsWith("/5.png") ? null : [10, 10]));
    const { imgs, reserved, failed } = await start([...paths, "/p/unknown/missing.png"]);
    expect(reserved).toEqual(imgs.slice(0, 5));
    expect(reads).toEqual([paths[5], "/p/unknown/missing.png"]);
    expect(imgs[5]!.getAttribute("src")).toBe(png("unknown5"));
    expect(failed).toEqual([imgs[6]]);
  });

  it("never waits for an image that does not come near, as in a collapsed <details>", async () => {
    const paths = files("collapsed", 6);
    const { imgs } = await start(paths);
    await scrollTo(
      [imgs[0]!, null],
      [imgs[1]!, null],
      [imgs[2]!, null],
      [imgs[3]!, null],
      [imgs[4]!, 0],
      [imgs[5]!, 0],
    );
    expect(reads).toEqual([paths[4], paths[5]]);
  });

  it("reads the images of a selection, which a copy takes along", async () => {
    const paths = files("selected", 3);
    const { imgs } = await start(paths);
    document.getSelection()!.setBaseAndExtent(imgs[1]!.parentNode!, 1, imgs[1]!.parentNode!, 3);
    document.dispatchEvent(new Event("selectionchange"));
    await waitFor(() => expect(reads).toEqual([paths[1], paths[2]]));
    document.getSelection()!.removeAllRanges();
  });

  it("keeps the large images a preview shows across its edits, and only small ones that none shows", async () => {
    const large = "x".repeat(20 * 1024 * 1024);
    const paths = files("large", 3);
    for (const path of paths) disk.set(path, large);
    const { imgs, loader } = await start(paths);
    await scrollTo(...imgs.map((img): [HTMLImageElement, number] => [img, 0]));
    expect(reads).toHaveLength(3);

    // The next render of the same preview takes over in the same task.
    loader.dispose();
    const next = createPreviewImageLoader(vi.fn(), vi.fn());
    paths.forEach((path, n) => next.load(imgs[n]!, path));
    await flush();
    expect(reads).toHaveLength(3);

    next.dispose();
    await flush();
    await Promise.all(paths.map(imageUrl));
    expect(reads).toHaveLength(5);
  });

  it("does not keep large images that scrolled away before they were read", async () => {
    const paths = files("passed", 4);
    for (const path of paths) disk.set(path, "x".repeat(20 * 1024 * 1024));
    const { imgs } = await start(paths);
    hold = true;
    await scrollTo(...imgs.map((img): [HTMLImageElement, number] => [img, 0]));
    await scrollTo(...imgs.map((img): [HTMLImageElement, null] => [img, null]));
    for (const path of paths) pending.get(path)!();
    await flush();
    expect(imgs.every((img) => isPlaceholder(img.getAttribute("src")))).toBe(true);
    hold = false;
    await scrollTo(...imgs.map((img): [HTMLImageElement, number] => [img, 0]));
    // Only the last one was within the limit.
    expect(reads).toHaveLength(7);
  });
});

describe("a Markdown preview's local images", () => {
  beforeEach(() => {
    localStorage.clear();
    useMarkdownModes.setState({ byTab: { t: "preview" }, fallback: "split" });
    useLiveMarkdown.setState({}, true);
  });

  const edit = (path: string, ...lines: string[]) =>
    useLiveMarkdown.setState({
      [path]: {
        text: Text.of(lines),
        topLine: 0,
        sourceAtEnd: false,
        scrollSeq: 0,
        fontZoom: 0,
        previewTop: 0,
        caretLine: 0,
        caretSeq: 0,
      },
    });
  const tree = (path: string, shown: boolean) => (
    <PaneShownProvider value={shown}>
      <MarkdownEditor path={path} tabId="t">
        <div />
      </MarkdownEditor>
    </PaneShownProvider>
  );
  async function open(path: string, ...lines: string[]) {
    edit(path, ...lines);
    const view = render(tree(path, true));
    await flush();
    const preview = screen.getByRole("document", { name: "Markdown preview" });
    return {
      img: (alt: string) => preview.querySelector<HTMLImageElement>(`img[alt="${alt}"]`)!,
      async show(shown: boolean) {
        view.rerender(tree(path, shown));
        await flush();
      },
    };
  }
  const widthOf = (img: HTMLImageElement) =>
    img.closest<HTMLElement>(".image-zoom")!.style.getPropertyValue("--image-width");
  const natural = (img: HTMLImageElement, width: number, height: number) => {
    Object.defineProperty(img, "naturalWidth", { value: width, configurable: true });
    Object.defineProperty(img, "naturalHeight", { value: height, configurable: true });
  };

  it("reserves the size, then releases the data while hidden and reads it again when shown", async () => {
    disk.set("/p/hide/a.png", png("A"));
    const { img, show } = await open("/p/hide/r.md", "![a](a.png)");
    const a = img("a");
    expect(a.getAttribute("src")).toBe(placeholderUrl({ w: 640, h: 400 }));
    expect(widthOf(a)).toBe("640px");
    await scrollTo([a, 0]);
    expect(a.getAttribute("src")).toBe(png("A"));
    expect(widthOf(a)).toBe("640px");
    natural(a, 640, 400);

    await show(false);
    expect(a.getAttribute("src")).toBe(placeholderUrl({ w: 640, h: 400 }));
    expect(widthOf(a)).toBe("640px");

    await show(true);
    expect(reads).toHaveLength(1);
    await scrollTo([a, 0]);
    expect(reads).toHaveLength(2);
    expect(a.getAttribute("src")).toBe(png("A"));
  });

  it.each([
    ["with an event nobody listened to", true],
    ["without any event", false],
  ])("shows a file that changed while the preview was hidden, %s", async (name, event) => {
    const path = `/p/stale-${event}/a.png`;
    disk.set(path, png("OLD"));
    const { img, show } = await open(`/p/stale-${event}/r.md`, "![a](a.png)");
    await scrollTo([img("a"), 0]);
    expect(img("a").getAttribute("src"), name).toBe(png("OLD"));
    await show(false);
    disk.set(path, png("NEW"));
    if (event) await changed(path);
    await show(true);
    await scrollTo([img("a"), 0]);
    expect(img("a").getAttribute("src")).toBe(png("NEW"));
  });

  it("reloads a changed image now if it is near, else when it comes near again", async () => {
    for (const name of ["a", "b"]) disk.set(`/p/change/${name}.png`, png("OLD"));
    const { img } = await open("/p/change/r.md", "![a](a.png)", "", "![b](b.png)");
    await scrollTo([img("a"), 0], [img("b"), 100]);
    await scrollTo([img("b"), null]);
    for (const name of ["a", "b"]) disk.set(`/p/change/${name}.png`, png("NEW"));
    await changed("/p/change");
    expect(reads).toHaveLength(3);
    expect(img("a").getAttribute("src")).toBe(png("NEW"));
    await scrollTo([img("b"), 0]);
    expect(img("b").getAttribute("src")).toBe(png("NEW"));
  });

  it("corrects the size when the document is edited before the image has loaded", async () => {
    disk.set("/p/edit/a.png", png("A"));
    const { img } = await open("/p/edit/r.md", "![a](a.png)", "", "text");
    const a = img("a");
    await scrollTo([a, 0]);
    expect(widthOf(a)).toBe("640px");
    await act(async () => edit("/p/edit/r.md", "![a](a.png)", "", "edited"));
    await flush();
    expect(img("a")).toBe(a);
    // The file was larger by the time it was read; nobody hears this `load`.
    natural(a, 900, 300);
    a.dispatchEvent(new Event("load"));
    Object.defineProperty(a, "complete", { value: true, configurable: true });
    await scrollTo([a, 0]);
    expect(widthOf(a)).toBe("900px");
    expect(reads).toHaveLength(1);
  });

  it("follows an MDX root path that resolves to another file and back while off-screen", async () => {
    disk.set("/p/mdx/one/a.png", png("ONE"));
    disk.set("/p/mdx/two/a.png", png("TWO"));
    let root = "one";
    vi.spyOn(previewMedia, "resolveDocsRootAssetPath").mockImplementation(async () => `/p/mdx/${root}/a.png`);
    const { img } = await open("/p/mdx/r.mdx", "![a](/a.png)", "", "text");
    const a = img("a");
    await scrollTo([a, 0]);
    expect(a.getAttribute("src")).toBe(png("ONE"));
    await scrollTo([a, null]);
    root = "two";
    await act(async () => edit("/p/mdx/r.mdx", "![a](/a.png)", "", "second"));
    await flush();
    disk.set("/p/mdx/one/a.png", png("ONE again"));
    await changed("/p/mdx/one/a.png");
    root = "one";
    await act(async () => edit("/p/mdx/r.mdx", "![a](/a.png)", "", "third"));
    await flush();
    await scrollTo([img("a"), 0]);
    expect(img("a").getAttribute("src")).toBe(png("ONE again"));
  });

  it("leaves inline and video poster images as they were", async () => {
    const inline = png("INLINE");
    disk.set("/p/inline/p.png", png("POSTER"));
    const { img, show } = await open(
      "/p/inline/r.md",
      `![a](${inline})`,
      "",
      '<video src="v.mp4" poster="p.png"></video>',
    );
    expect(img("a").getAttribute("src")).toBe(inline);
    expect(document.querySelector("video")!.poster).toBe(png("POSTER"));
    await show(false);
    expect(img("a").getAttribute("src")).toBe(inline);
    expect(isPlaceholder(img("a").getAttribute("src"))).toBe(false);
  });
});
