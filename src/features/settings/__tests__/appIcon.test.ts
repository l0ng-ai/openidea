/** Appearance › App icon: stored value validation, the SVG checks and handing the icon to the backend. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ applied: vi.fn(), set: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isTauri: () => true,
  call: (p: Promise<unknown>) => p,
  commands: { appIconApplied: ipc.applied, appIconSet: ipc.set },
}));

import { APP_ICON_PRESETS, APP_ICON_SIZES, appIconPair, applyAppIcon, readAppIcon, sizedSvg } from "../appIcon";
import { validateAppearanceExtras } from "../model/behaviorSchema";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"><path d="M0 0h9v9z"/></svg>';
const settle = () => new Promise((r) => setTimeout(r, 20));

describe("app icon", () => {
  beforeEach(() => {
    ipc.applied.mockReset().mockResolvedValue(false);
    ipc.set.mockReset().mockResolvedValue(true);
    HTMLImageElement.prototype.decode = () => Promise.resolve();
    HTMLCanvasElement.prototype.getContext = (() => ({ drawImage: () => {} })) as never;
    HTMLCanvasElement.prototype.toDataURL = function (this: HTMLCanvasElement) {
      return `data:image/png;base64,${this.width}`;
    };
  });

  it("defaults to the installed icon and drops unknown values", () => {
    const installed = { choice: "default", light: "", dark: "" };
    expect(validateAppearanceExtras({}).appIcon).toEqual(installed);
    expect(validateAppearanceExtras({ appIcon: { choice: "x", light: 1 } }).appIcon).toEqual(installed);
    expect(appIconPair({ choice: "default", light: SVG, dark: SVG })).toBeNull();
  });

  it("uses one custom SVG for both modes, and the installed icon without any", () => {
    expect(appIconPair({ choice: "custom", light: "", dark: "d" })).toEqual({ light: "d", dark: "d" });
    expect(appIconPair({ choice: "custom", light: "l", dark: "" })).toEqual({ light: "l", dark: "l" });
    expect(appIconPair({ choice: "custom", light: "l", dark: "d" })).toEqual({ light: "l", dark: "d" });
    expect(appIconPair({ choice: "custom", light: "", dark: "" })).toBeNull();
  });

  it("gives an SVG the size it is drawn at and keeps its proportions", () => {
    const sized = sizedSvg(SVG, 16);
    expect(sized).toContain('viewBox="0 0 10 20"');
    expect(sized).toContain('width="16"');
    for (const { light, dark } of Object.values(APP_ICON_PRESETS))
      for (const svg of [light, dark]) expect(sizedSvg(svg, 32)).toContain('height="32"');
  });

  it("rejects files that can't be an icon", async () => {
    const svg = (body: string, attributes = 'viewBox="0 0 1 1"') =>
      `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${body}</svg>`;
    expect(() => sizedSvg("<html/>", 16)).toThrow("This is not an SVG file");
    expect(() => sizedSvg("<svg", 16)).toThrow("This is not an SVG file");

    expect(() => sizedSvg(svg("", ""), 16)).toThrow("add a viewBox");
    expect(() => sizedSvg(svg("", 'width="100%" height="100%"'), 16)).toThrow("add a viewBox");
    expect(() => sizedSvg(svg('<image href="a.png"/>'), 16)).toThrow("vector shapes only");
    const large = new File(["x".repeat(256 * 1024 + 1)], "a.svg");
    await expect(readAppIcon(large)).rejects.toThrow("256 KB");
  });

  it("renders every size once, goes back to the default, and skips an icon already in use", async () => {
    applyAppIcon({ choice: "gradient", light: "", dark: "" });
    applyAppIcon({ choice: "gradient", light: "", dark: "" });
    await settle();
    expect(ipc.set).toHaveBeenCalledTimes(1);
    expect(ipc.set.mock.calls[0]![1].dark).toEqual(APP_ICON_SIZES.map(String));
    applyAppIcon({ choice: "default", light: "", dark: "" });
    await settle();
    expect(ipc.set).toHaveBeenLastCalledWith("", null);
    ipc.applied.mockResolvedValue(true);
    applyAppIcon({ choice: "original", light: "", dark: "" });
    await settle();
    expect(ipc.set).toHaveBeenCalledTimes(2);
  });

  it("leaves the icon picked last when choices change quickly", async () => {
    for (const choice of ["original", "adaptive", "gradient"] as const) applyAppIcon({ choice, light: "", dark: "" });
    await settle();
    expect(ipc.set).toHaveBeenCalledTimes(1);
    expect(ipc.set.mock.calls[0]![0]).toContain('"gradient"');
  });
});
