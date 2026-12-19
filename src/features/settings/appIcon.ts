/**
 * Settings › Appearance › App icon. The chosen SVG is rendered at every size the OS uses, so a small
 * icon is drawn from the vector instead of being scaled down from a large one.
 */
import defaultAppIcon from "@/assets/openidea-logo.svg";
import { tx } from "@/platform/i18n";

export { defaultAppIcon };

/** The sizes `app_icon.rs` expects, in order. */
export const APP_ICON_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256, 512, 1024] as const;
const PREVIEW_SIZE = 128;
const MAX_BYTES = 256 * 1024;

export const pngDataUrl = (base64: string) => `data:image/png;base64,${base64}`;

/** `svg` as a document drawn at `size` px; throws a message for the user when it can't be an icon. */
export function sizedSvg(svg: string, size: number): string {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  if (doc.querySelector("parsererror") || root.localName !== "svg") throw new Error(tx("This is not an SVG file"));
  // Images inside an SVG are pixels again, and WebKit may draw the icon before they load.
  if (doc.querySelector("image, foreignObject")) throw new Error(tx("The SVG must contain vector shapes only"));
  if (!root.getAttribute("viewBox")) {
    const [width, height] = ["width", "height"].map((name) => {
      const value = root.getAttribute(name) ?? "";
      return value.endsWith("%") ? NaN : parseFloat(value);
    });
    if (!(width! > 0 && height! > 0)) throw new Error(tx("The SVG has no size: add a viewBox"));
    root.setAttribute("viewBox", `0 0 ${width} ${height}`);
  }
  root.setAttribute("width", String(size));
  root.setAttribute("height", String(size));
  return new XMLSerializer().serializeToString(doc);
}

async function renderPng(svg: string, size: number): Promise<string> {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sizedSvg(svg, size))}`;
  await image.decode().catch(() => {
    // The browser's error says nothing to the user.
    throw new Error(tx("The SVG cannot be drawn"));
  });
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no 2D canvas");
  context.drawImage(image, 0, 0, size, size);
  return canvas.toDataURL("image/png").replace("data:image/png;base64,", "");
}

/** Renders an SVG the user picked, or throws a message saying why it can't be the icon. */
export async function readAppIcon(file: File): Promise<{ images: string[]; preview: string }> {
  if (file.size > MAX_BYTES) throw new Error(tx("The SVG is larger than 256 KB"));
  const svg = await file.text();
  const images = await Promise.all(APP_ICON_SIZES.map((size) => renderPng(svg, size)));
  return { images, preview: pngDataUrl(images[APP_ICON_SIZES.indexOf(PREVIEW_SIZE)]!) };
}
