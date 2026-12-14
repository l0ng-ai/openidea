/** Appearance › Background Image: stored value validation and the variables the workbench draws from. */
import { afterEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  pending: new Map<string, (url: string) => void>(),
  read: vi.fn(),
}));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  call: (p: Promise<string>) => p,
  commands: {
    fsReadImage: (path: string) => {
      ipc.read(path);
      return new Promise<string>((resolve) => ipc.pending.set(path, resolve));
    },
  },
}));

import { applyBackgroundImage, blobUrlOf } from "../appearanceRuntime";
import { validateAppearanceExtras, type BackgroundImageValid } from "../model/behaviorSchema";

const image = (patch: Partial<BackgroundImageValid> = {}): BackgroundImageValid => ({
  ...validateAppearanceExtras({}).backgroundImage,
  path: "/pics/a.png",
  ...patch,
});
const flush = () => new Promise((r) => setTimeout(r, 0));
const blobs = { made: [] as Blob[], revoked: [] as string[] };
URL.createObjectURL = (blob: Blob) => `blob:${blobs.made.push(blob)}`;
URL.revokeObjectURL = (url: string) => void blobs.revoked.push(url);
/** The `url(...)` of the last blob made. */
const lastBlob = () => `url("blob:${blobs.made.length}")`;
const vars = (root: HTMLElement) =>
  Object.fromEntries(
    ["image", "opacity", "size", "repeat", "position"].map((k) => [
      k,
      root.style.getPropertyValue(k === "image" ? "--background-image" : `--background-image-${k}`),
    ]),
  );

afterEach(() => {
  applyBackgroundImage(image({ path: "" }), document.createElement("div"));
  ipc.pending.clear();
  ipc.read.mockClear();
  blobs.made.length = 0;
  blobs.revoked.length = 0;
});

describe("background image settings", () => {
  it("default to no image at 15% opacity, scaled and centred", () => {
    expect(validateAppearanceExtras({}).backgroundImage).toEqual({
      path: "",
      opacity: 15,
      fill: "scale",
      anchor: "center",
      scope: "surfaces",
    });
  });

  it("clamp opacity and drop unknown fill and anchor values", () => {
    const bg = validateAppearanceExtras({
      backgroundImage: { path: " /a.png ", opacity: 140, fill: "stretch", anchor: "middle" },
    }).backgroundImage;
    expect(bg).toEqual({ path: "/a.png", opacity: 100, fill: "scale", anchor: "center", scope: "surfaces" });
    expect(validateAppearanceExtras({ backgroundImage: { scope: "window" } }).backgroundImage.scope).toBe("window");
    expect(validateAppearanceExtras({ backgroundImage: { scope: "invalid" } }).backgroundImage.scope).toBe("surfaces");
    expect(validateAppearanceExtras({ backgroundImage: "x" }).backgroundImage.path).toBe("");
  });
});

describe("applyBackgroundImage", () => {
  it("sets the layout at once and the image when it has loaded", async () => {
    const root = document.createElement("div");
    applyBackgroundImage(image({ opacity: 30, fill: "tile", anchor: "bottom-right" }), root);
    expect(vars(root)).toEqual({
      image: "",
      opacity: "0.3",
      size: "auto",
      repeat: "repeat",
      position: "bottom right",
    });
    ipc.pending.get("/pics/a.png")!("data:image/png;base64,AAA=");
    await flush();
    expect(vars(root).image).toBe(lastBlob());
  });

  it("reads the file once per path; layout changes reuse the loaded image", async () => {
    const root = document.createElement("div");
    applyBackgroundImage(image(), root);
    ipc.pending.get("/pics/a.png")!("data:image/png;base64,AAA=");
    await flush();
    applyBackgroundImage(image({ opacity: 50, fill: "plain" }), root);
    expect(ipc.read).toHaveBeenCalledTimes(1);
    expect(vars(root)).toMatchObject({ image: lastBlob(), opacity: "0.5", size: "auto", repeat: "no-repeat" });
  });

  it("ignores an image that finishes loading after another was picked", async () => {
    const root = document.createElement("div");
    applyBackgroundImage(image(), root);
    applyBackgroundImage(image({ path: "/pics/b.png" }), root);
    ipc.pending.get("/pics/b.png")!("data:image/png;base64,QkI=");
    ipc.pending.get("/pics/a.png")!("data:image/png;base64,QUE=");
    await flush();
    expect(blobs.made).toHaveLength(1);
    expect(vars(root).image).toBe(lastBlob());
  });

  it("clears everything without a path or at 0% opacity", async () => {
    const root = document.createElement("div");
    applyBackgroundImage(image(), root);
    ipc.pending.get("/pics/a.png")!("data:image/png;base64,QUE=");
    await flush();
    applyBackgroundImage(image({ opacity: 0 }), root);
    expect(Object.values(vars(root)).every((v) => v === "")).toBe(true);
    expect(blobs.revoked).toEqual(["blob:1"]);
    // Shown again: the file is read again.
    applyBackgroundImage(image(), root);
    expect(ipc.read).toHaveBeenCalledTimes(2);
  });
});

describe("blobUrlOf", () => {
  it("turns a data URL into a short blob URL with the image's bytes", async () => {
    const bytes = Uint8Array.from({ length: 256 << 10 }, (_, i) => i % 251);
    const url = blobUrlOf(`data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}`);
    expect(url).toBe("blob:1");
    const blob = blobs.made.at(-1)!;
    expect(blob.type).toBe("image/jpeg");
    expect(Buffer.from(await blob.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
  });

  it("reads a percent-encoded SVG data URL", async () => {
    blobUrlOf("data:image/svg+xml,%3Csvg%2F%3E");
    expect(await blobs.made.at(-1)!.text()).toBe("<svg/>");
  });
});

describe("background image scope (#10067)", () => {
  it("sets data-background-image-scope when active and clears it when disabled", () => {
    const root = document.createElement("div");
    applyBackgroundImage(image({ scope: "window" }), root);
    expect(root.dataset.backgroundImageScope).toBe("window");
    applyBackgroundImage(image({ scope: "surfaces" }), root);
    expect(root.dataset.backgroundImageScope).toBe("surfaces");
    applyBackgroundImage(image({ path: "" }), root);
    expect(root.dataset.backgroundImageScope).toBeUndefined();
  });
});
