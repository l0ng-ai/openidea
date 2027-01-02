import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

import { setInvokeRoute } from "@/platform/tauriCore";
import { hoverSource } from "./hover";
import { lspDoc } from "./lsp";

const PIXEL = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
const contents = { kind: "markdown", value: "Image logo.png" };
const image = { path: "/fixture/assets/logo.png", width: 640, height: 320 };

let view: EditorView;
let destroy: (() => void) | undefined;
const readImage = vi.fn();

beforeEach(() => {
  readImage.mockReset().mockResolvedValue(PIXEL);
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: '<image src="assets/logo.png"/>',
      extensions: [lspDoc.of({ doc: 7, path: "/fixture/page.wxml", language: "xml", uiMode: "XML" } as never)],
    }),
  });
});

afterEach(() => {
  destroy?.();
  destroy = undefined;
  view.destroy();
  document.body.replaceChildren();
  setInvokeRoute(null);
});

async function mount(hover: object) {
  setInvokeRoute((cmd, args) => {
    if (cmd === "lsp_mouse_hover") return Promise.resolve([{ contents, range: null, ...hover }, null]);
    if (cmd === "fs_read_image") return readImage(args);
    return Promise.resolve(null);
  });
  const tooltip = (await hoverSource(view, 14))!.create();
  document.body.appendChild(tooltip.dom);
  destroy = () => tooltip.destroy?.();
  tooltip.mount?.(view);
  return tooltip.dom;
}

const frameOf = (dom: HTMLElement) => dom.querySelector<HTMLElement>("[class*=docImage]");

describe("a plugin's picture in the hover", () => {
  it("keeps its room while it loads and shows below the text", async () => {
    let loaded!: (url: string) => void;
    readImage.mockReturnValue(new Promise((resolve) => (loaded = resolve)));
    const dom = await mount({ image });
    const frame = frameOf(dom)!;
    expect([frame.style.width, frame.style.aspectRatio]).toEqual(["320px", "640 / 320"]);
    expect(frame.querySelector("img")).toBeNull();
    expect(frame.previousElementSibling?.textContent).toContain("Image logo.png");

    loaded(PIXEL);
    await vi.waitFor(() => expect(frame.querySelector("img")?.src).toBe(PIXEL));
    expect(frame.querySelector("img")?.alt).toBe("logo.png");
    expect(readImage).toHaveBeenCalledWith({ path: image.path });
  });

  it.each([
    [{ width: 16, height: 16 }, "16px"],
    [{ width: 100, height: 400 }, "50px"],
    [{ width: 1, height: 4000 }, "1px"],
  ])("fits %o without enlarging it", async (size, width) => {
    expect(frameOf(await mount({ image: { ...image, ...size } }))!.style.width).toBe(width);
  });

  it("leaves the text when the file can't be read or decoded", async () => {
    readImage.mockRejectedValue({ kind: "notFound", message: "gone" });
    const unread = await mount({ image });
    await vi.waitFor(() => expect(frameOf(unread)).toBeNull());
    expect(unread.textContent).toContain("Image logo.png");
    destroy?.();
    unread.remove();

    readImage.mockResolvedValue(PIXEL);
    const broken = await mount({ image });
    await vi.waitFor(() => expect(broken.querySelector("img")).not.toBeNull());
    broken.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(frameOf(broken)).toBeNull();
    expect(broken.textContent).toContain("Image logo.png");
  });

  it.each([{}, { image: null }])("reads nothing for a hover with %o", async (hover) => {
    const dom = await mount(hover);
    expect(frameOf(dom)).toBeNull();
    expect(dom.textContent).toContain("Image logo.png");
    expect(readImage).not.toHaveBeenCalled();
  });
});
