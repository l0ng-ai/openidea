import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Text } from "@codemirror/state";
import * as ipc from "@/platform/ipc";
import { emitLocalIdeEvent } from "@/platform/ipc";
import { useLiveMarkdown } from "./markdown/live";
import { MarkdownEditor } from "./markdown/MarkdownEditor";
import { useMarkdownModes } from "./markdown/modes";
import { imageUrl } from "./previewImages";
import { useLiveRst } from "./rst/live";
import { RstEditor } from "./rst/RstEditor";
import { rstModes } from "./rst/RstLayoutActions";

const svgUrl = (width: number, height: number) =>
  `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"></svg>`)}`;

const liveDoc = (lines: string[]) => ({
  text: Text.of(lines),
  topLine: 0,
  sourceAtEnd: false,
  scrollSeq: 0,
  fontZoom: 0,
  previewTop: 0,
  caretLine: 0,
  caretSeq: 0,
});

describe("preview image disk refresh", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    localStorage.clear();
    useMarkdownModes.setState({ byTab: {}, fallback: "split" });
    rstModes.useModes.setState({ byTab: {}, fallback: "split" });
    useLiveMarkdown.setState({}, true);
    useLiveRst.setState({}, true);
  });

  it("evicts cached image URLs on file and parent-directory fsChanged without dropping unrelated paths", async () => {
    let version = 1;
    const fsReadImage = vi.spyOn(ipc.commands, "fsReadImage").mockImplementation(async (path: string) => ({
      status: "ok",
      data: `data:image/png;base64,${path}:v${version}`,
    }));

    const a1 = await imageUrl("/p/cache/a.png");
    const b1 = await imageUrl("/p/cache/b.png");
    const dirImg1 = await imageUrl("/p/cache/assets/diagram.png");
    expect(await imageUrl("/p/cache/a.png")).toBe(a1);
    expect(fsReadImage).toHaveBeenCalledTimes(3);

    version = 2;
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: ["/p/cache/a.png"],
      removed: [],
    });

    expect(await imageUrl("/p/cache/a.png")).toBe("data:image/png;base64,/p/cache/a.png:v2");
    expect(await imageUrl("/p/cache/b.png")).toBe(b1);
    expect(fsReadImage).toHaveBeenCalledTimes(4);

    version = 3;
    emitLocalIdeEvent({
      type: "fsChanged",
      created: ["/p/cache/assets"],
      modified: [],
      removed: [],
    });

    expect(await imageUrl("/p/cache/assets/diagram.png")).toBe("data:image/png;base64,/p/cache/assets/diagram.png:v3");
    expect(dirImg1).toBe("data:image/png;base64,/p/cache/assets/diagram.png:v1");
    expect(await imageUrl("/p/cache/b.png")).toBe(b1);
  });

  it("keeps a newer reload when an earlier in-flight read rejects or resolves late", async () => {
    const imgPath = "/p/md-race/shot.png";
    const mdPath = "/p/md-race/README.md";
    const resolvers: Array<{ resolve: (v: { status: "ok"; data: string }) => void; reject: (e: Error) => void }> = [];

    vi.spyOn(ipc.commands, "fsReadImage").mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          resolvers.push({ resolve, reject });
        }),
    );

    useMarkdownModes.setState({ byTab: { t: "preview" }, fallback: "split" });
    useLiveMarkdown.setState({ [mdPath]: liveDoc(["![Shot](./shot.png)"]) });

    render(
      <MarkdownEditor path={mdPath} tabId="t">
        <div />
      </MarkdownEditor>,
    );

    await waitFor(() => expect(resolvers).toHaveLength(1));

    act(() => {
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [imgPath], removed: [] });
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));

    act(() => {
      resolvers[1]!.resolve({ status: "ok", data: "data:image/png;base64,FRESH" });
    });

    const preview = screen.getByRole("document", { name: "Markdown preview" });
    await waitFor(() => {
      expect(preview.querySelector<HTMLImageElement>('img[alt="Shot"]')?.getAttribute("src")).toBe(
        "data:image/png;base64,FRESH",
      );
    });

    act(() => {
      resolvers[0]!.reject(new Error("stale read failed"));
    });
    await act(async () => {});

    expect(preview.querySelector<HTMLImageElement>('img[alt="Shot"]')?.getAttribute("src")).toBe(
      "data:image/png;base64,FRESH",
    );
    expect(await imageUrl(imgPath)).toBe("data:image/png;base64,FRESH");
  });

  it("reloads Markdown preview images on fsChanged, updates dimensions, and recovers after removal", async () => {
    const imgPath = "/p/md-reload/diagram.svg";
    const mdPath = "/p/md-reload/README.md";
    let current: string | null = svgUrl(320, 180);

    vi.spyOn(ipc.commands, "fsReadImage").mockImplementation(async (path: string) => {
      if (path === imgPath && current !== null) return { status: "ok", data: current };
      return { status: "error", error: { kind: "notFound", message: path } } as never;
    });

    useMarkdownModes.setState({ byTab: { t: "preview" }, fallback: "split" });
    useLiveMarkdown.setState({ [mdPath]: liveDoc(["![Diagram](./diagram.svg)"]) });

    render(
      <MarkdownEditor path={mdPath} tabId="t">
        <div />
      </MarkdownEditor>,
    );

    const preview = screen.getByRole("document", { name: "Markdown preview" });
    await waitFor(() => {
      const img = preview.querySelector<HTMLImageElement>('img[alt="Diagram"]');
      expect(img?.getAttribute("src")).toBe(svgUrl(320, 180));
    });

    const img = preview.querySelector<HTMLImageElement>('img[alt="Diagram"]')!;
    const box = img.closest<HTMLElement>(".image-zoom") ?? img;
    expect(box.style.getPropertyValue("--image-width")).toBe("320px");

    current = svgUrl(640, 240);
    act(() => {
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [imgPath], removed: [] });
    });

    await waitFor(() => {
      expect(img.getAttribute("src")).toBe(svgUrl(640, 240));
      expect(box.style.getPropertyValue("--image-width")).toBe("640px");
    });

    current = null;
    act(() => {
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [imgPath] });
    });

    await waitFor(() => {
      expect(img.getAttribute("src")).toBeNull();
      expect(img.hasAttribute("data-natural-width")).toBe(false);
      expect(box.style.getPropertyValue("--image-width")).toBe("");
    });

    current = svgUrl(480, 200);
    act(() => {
      emitLocalIdeEvent({ type: "fsChanged", created: [imgPath], modified: [], removed: [] });
    });

    await waitFor(() => {
      expect(img.getAttribute("src")).toBe(svgUrl(480, 200));
      expect(box.style.getPropertyValue("--image-width")).toBe("480px");
    });
  });

  it("updates raster image width on reload even when old naturalWidth is still reported synchronously", async () => {
    const imgPath = "/p/md-raster/shot.png";
    const mdPath = "/p/md-raster/README.md";
    let current = "data:image/png;base64,V1";

    vi.spyOn(ipc.commands, "fsReadImage").mockImplementation(async (path: string) => {
      if (path === imgPath) return { status: "ok", data: current };
      return { status: "error", error: { kind: "notFound", message: path } } as never;
    });

    useMarkdownModes.setState({ byTab: { t: "preview" }, fallback: "split" });
    useLiveMarkdown.setState({ [mdPath]: liveDoc(["![Shot](./shot.png)"]) });

    render(
      <MarkdownEditor path={mdPath} tabId="t">
        <div />
      </MarkdownEditor>,
    );

    const preview = screen.getByRole("document", { name: "Markdown preview" });
    await waitFor(() => {
      expect(preview.querySelector<HTMLImageElement>('img[alt="Shot"]')?.getAttribute("src")).toBe(
        "data:image/png;base64,V1",
      );
    });

    const img = preview.querySelector<HTMLImageElement>('img[alt="Shot"]')!;
    const box = img.closest<HTMLElement>(".image-zoom") ?? img;
    let naturalWidth = 960;
    let naturalHeight = 600;
    Object.defineProperty(img, "complete", { get: () => true, configurable: true });
    Object.defineProperty(img, "naturalWidth", { get: () => naturalWidth, configurable: true });
    Object.defineProperty(img, "naturalHeight", { get: () => naturalHeight, configurable: true });
    act(() => {
      img.dispatchEvent(new Event("load"));
    });
    expect(box.style.getPropertyValue("--image-width")).toBe("960px");

    // Simulate HTML spec: right after `img.src = newUrl`, `complete` is still true and `naturalWidth` is still 960
    // until the new image decodes and fires `load`.
    current = "data:image/png;base64,V2";
    act(() => {
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [imgPath], removed: [] });
    });

    await waitFor(() => {
      expect(img.getAttribute("src")).toBe("data:image/png;base64,V2");
    });
    expect(img.hasAttribute("data-natural-width")).toBe(false);

    naturalWidth = 420;
    naturalHeight = 280;
    act(() => {
      img.dispatchEvent(new Event("load"));
    });
    expect(box.style.getPropertyValue("--image-width")).toBe("420px");
  });

  it("reloads reStructuredText preview images when modified on disk", async () => {
    const rstPath = "/p/rst-reload/index.rst";
    const imgPath = "/p/rst-reload/chart.png";
    let current: string | null = "data:image/png;base64,OLD";

    vi.spyOn(ipc.commands, "rstPreview").mockResolvedValue({
      status: "ok",
      data: '<main><img alt="Chart" src="chart.png" /></main>',
    });
    vi.spyOn(ipc.commands, "fsReadImage").mockImplementation(async (path: string) => {
      if (path === imgPath && current !== null) return { status: "ok", data: current };
      return { status: "error", error: { kind: "notFound", message: path } } as never;
    });

    useLiveRst.setState({ [rstPath]: "Title\n=====\n" });
    render(
      <RstEditor path={rstPath} tabId="t">
        <div />
      </RstEditor>,
    );

    const preview = document.querySelector<HTMLElement>('[aria-label="reStructuredText preview"]')!;
    await waitFor(() => {
      expect(preview.querySelector<HTMLImageElement>('img[alt="Chart"]')?.getAttribute("src")).toBe(
        "data:image/png;base64,OLD",
      );
    });

    current = "data:image/png;base64,NEW";
    act(() => {
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [imgPath], removed: [] });
    });

    await waitFor(() => {
      expect(preview.querySelector<HTMLImageElement>('img[alt="Chart"]')?.getAttribute("src")).toBe(
        "data:image/png;base64,NEW",
      );
    });

    current = null;
    act(() => {
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [imgPath] });
    });
    await waitFor(() => {
      expect(preview.querySelector<HTMLImageElement>('img[alt="Chart"]')?.getAttribute("src")).toBeNull();
    });

    current = "data:image/png;base64,RESTORED";
    act(() => {
      emitLocalIdeEvent({ type: "fsChanged", created: [imgPath], modified: [], removed: [] });
    });
    await waitFor(() => {
      expect(preview.querySelector<HTMLImageElement>('img[alt="Chart"]')?.getAttribute("src")).toBe(
        "data:image/png;base64,RESTORED",
      );
    });
  });
});
