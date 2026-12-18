/** Appearance › App icon: stored value validation, the SVG checks and handing the icon to the backend. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ applied: vi.fn(), set: vi.fn() }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isTauri: () => true,
  call: (p: Promise<unknown>) => p,
  commands: { appIconApplied: ipc.applied, appIconSet: ipc.set },
}));

import { APP_ICON_SIZES, appIconPair, applyAppIcon, readAppIcon, sizedSvg } from "../appIcon";
import { validateAppearanceExtras } from "../model/behaviorSchema";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"><path d="M0 0h9v9z"/></svg>';
const NONE = { followSystem: false, light: "", dark: "" };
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
    const installed = { choice: "default", followSystem: false, light: "", dark: "" };
    expect(validateAppearanceExtras({}).appIcon).toEqual(installed);
    expect(validateAppearanceExtras({ appIcon: { choice: "x", light: 1 } }).appIcon).toEqual(installed);
  });

  it("uses the dark variant of a built-in icon only when it follows the OS", () => {
    for (const choice of ["default", "gradient"] as const) {
      const fixed = appIconPair({ ...NONE, choice })!;
      const following = appIconPair({ ...NONE, choice, followSystem: true })!;
      expect(fixed.dark).toBe(fixed.light);
      expect(following.light).toBe(fixed.light);
      expect(following.dark).not.toBe(following.light);
    }
  });

  it("uses one custom SVG for both modes when the other is missing", () => {
    const custom = (light: string, dark: string) => appIconPair({ ...NONE, choice: "custom", light, dark });
    expect(custom("", "d")).toEqual({ light: "d", dark: "d" });
    expect(custom("l", "")).toEqual({ light: "l", dark: "l" });
    expect(custom("l", "d")).toEqual({ light: "l", dark: "d" });
    expect(custom("", "")).toBeNull();
  });

  it("gives an SVG the size it is drawn at and keeps its proportions", () => {
    const sized = sizedSvg(SVG, 16);
    expect(sized).toContain('viewBox="0 0 10 20"');
    expect(sized).toContain('width="16"');
    for (const choice of ["default", "gradient"] as const)
      for (const svg of Object.values(appIconPair({ ...NONE, choice, followSystem: true })!))
        expect(sizedSvg(svg, 32)).toContain('height="32"');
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
    applyAppIcon({ ...NONE, choice: "gradient" });
    applyAppIcon({ ...NONE, choice: "gradient" });
    await settle();
    expect(ipc.set).toHaveBeenCalledTimes(1);
    expect(ipc.set.mock.calls[0]![1].dark).toEqual(APP_ICON_SIZES.map(String));
    applyAppIcon({ ...NONE, choice: "default" });
    await settle();
    expect(ipc.set).toHaveBeenLastCalledWith("", null);
    ipc.applied.mockResolvedValue(true);
    applyAppIcon({ ...NONE, choice: "default", followSystem: true });
    await settle();
    expect(ipc.set).toHaveBeenCalledTimes(2);
  });

  it("leaves the icon picked last when choices change quickly", async () => {
    for (const followSystem of [false, true]) applyAppIcon({ ...NONE, choice: "default", followSystem });
    applyAppIcon({ ...NONE, choice: "gradient" });
    await settle();
    expect(ipc.set).toHaveBeenCalledTimes(1);
    expect(ipc.set.mock.calls[0]![0]).toContain('"gradient"');
  });
});
