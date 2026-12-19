/** Appearance › App icon: the SVG checks and the rendered sizes. */
import { beforeEach, describe, expect, it } from "vitest";
import { APP_ICON_SIZES, readAppIcon, sizedSvg } from "../appIcon";

const svg = (body: string, attributes = 'viewBox="0 0 1 1"') =>
  `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${body}</svg>`;

describe("app icon", () => {
  beforeEach(() => {
    HTMLImageElement.prototype.decode = () => Promise.resolve();
    HTMLCanvasElement.prototype.getContext = (() => ({ drawImage: () => {} })) as never;
    HTMLCanvasElement.prototype.toDataURL = function (this: HTMLCanvasElement) {
      return `data:image/png;base64,${this.width}`;
    };
  });

  it("gives an SVG the size it is drawn at and keeps its proportions", () => {
    const sized = sizedSvg(svg("", 'width="10" height="20"'), 16);
    expect(sized).toContain('viewBox="0 0 10 20"');
    expect(sized).toContain('width="16"');
    expect(sized).toContain('height="16"');
  });

  it("rejects files that can't be an icon", async () => {
    expect(() => sizedSvg("<html/>", 16)).toThrow("This is not an SVG file");
    expect(() => sizedSvg("<svg", 16)).toThrow("This is not an SVG file");
    expect(() => sizedSvg(svg("", ""), 16)).toThrow("add a viewBox");
    expect(() => sizedSvg(svg("", 'width="100%" height="100%"'), 16)).toThrow("add a viewBox");
    expect(() => sizedSvg(svg('<image href="a.png"/>'), 16)).toThrow("vector shapes only");
    await expect(readAppIcon(new File(["x".repeat(256 * 1024 + 1)], "a.svg"))).rejects.toThrow("256 KB");
    HTMLImageElement.prototype.decode = () => Promise.reject(new DOMException("x", "EncodingError"));
    await expect(readAppIcon(new File([svg("")], "a.svg"))).rejects.toThrow("cannot be drawn");
  });

  it("renders every size the backend expects, with one for the preview", async () => {
    const icon = await readAppIcon(new File([svg("")], "a.svg"));
    expect(icon.images).toEqual(APP_ICON_SIZES.map(String));
    expect(icon.preview).toBe("data:image/png;base64,128");
  });
});
