/**
 * Settings › Appearance › App icon. The page renders the chosen SVG at every size the OS uses, so a
 * small icon is drawn from the vector instead of being scaled down from a large one; the backend
 * stores the images and gives them to the Dock, taskbar, shortcuts and menus.
 */
import classicDark from "@/assets/app-icons/classic-dark.svg?raw";
import gradientDark from "@/assets/app-icons/gradient-dark.svg?raw";
import gradient from "@/assets/app-icons/gradient.svg?raw";
import classic from "@/assets/openidea-logo.svg?raw";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { isWebMode } from "@/platform/webBridge";
import { notifications } from "@/workbench/contributions";
import type { AppIconChoice, AppIconValid } from "./model/behaviorSchema";

/** The sizes `app_icon.rs` expects, in order. */
export const APP_ICON_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256, 512, 1024] as const;
export const MAX_APP_ICON_BYTES = 256 * 1024;
/** Part of the stored key: raise it when the same SVG renders differently. */
const RENDER_VERSION = 1;

type IconPair = { light: string; dark: string };

const PRESETS: Record<Exclude<AppIconChoice, "custom">, IconPair> = {
  default: { light: classic, dark: classicDark },
  gradient: { light: gradient, dark: gradientDark },
};

/** The SVGs for the light and dark mode of the OS; `null` without a custom SVG. */
export function appIconPair({ choice, followSystem, light, dark }: AppIconValid): IconPair | null {
  if (choice === "custom") return light || dark ? { light: light || dark, dark: dark || light } : null;
  const pair = PRESETS[choice];
  return followSystem ? pair : { light: pair.light, dark: pair.light };
}

export const svgDataUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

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

/**
 * How large the built-in artwork (a 444 px plate on a 512 px canvas) is drawn: macOS icons keep a
 * margin, taskbar icons fill their square. Matches `src-tauri/icons/source`.
 */
function artworkScale(os: string): number {
  return os === "macos" ? 412 / 444 : os === "windows" ? 1.078125 : 1.0390625;
}

async function renderPng(svg: string, size: number, scale = 1): Promise<string> {
  const drawn = size * scale;
  const image = new Image();
  image.src = svgDataUrl(sizedSvg(svg, drawn));
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no 2D canvas");
  context.drawImage(image, (size - drawn) / 2, (size - drawn) / 2, drawn, drawn);
  return canvas.toDataURL("image/png").replace("data:image/png;base64,", "");
}

/** Reads an SVG the user picked, or throws a message saying why it can't be the icon. */
export async function readAppIcon(file: File): Promise<string> {
  if (file.size > MAX_APP_ICON_BYTES) throw new Error(tx("The SVG is larger than 256 KB"));
  const svg = await file.text();
  await renderPng(svg, 64).catch((e: unknown) => {
    // `decode` rejects with a browser error that says nothing to the user.
    throw e instanceof DOMException ? new Error(tx("The SVG cannot be drawn")) : e;
  });
  return svg;
}

let wanted = "";
let queue: Promise<void> = Promise.resolve();

/** Gives the chosen icon to the OS. Every window calls this; the first one does the work. */
export function applyAppIcon(icon: AppIconValid): void {
  if (!isTauri() || isWebMode()) return;
  // The default icon as installed: nothing to render or store.
  const pair = icon.choice === "default" && !icon.followSystem ? null : appIconPair(icon);
  const { os } = usePlatform.getState();
  const key = pair && JSON.stringify([RENDER_VERSION, os, icon.choice, pair.light, pair.dark]);
  const id = key ?? "default";
  if (id === wanted) return;
  wanted = id;
  // In order, so an icon picked later is never replaced by an earlier, slower one.
  queue = queue
    .then(async () => {
      if (id !== wanted || (await commands.appIconApplied(key))) return;
      const scale = icon.choice === "custom" ? 1 : artworkScale(os);
      const render = (svg: string) => Promise.all(APP_ICON_SIZES.map((size) => renderPng(svg, size, scale)));
      const icons = pair && { light: await render(pair.light), dark: await render(pair.dark) };
      if (id !== wanted) return;
      if (await call(commands.appIconSet(key ?? "", icons))) return;
      notifications().notify({
        level: "warning",
        title: "The app icon did not change everywhere",
        body: tx("Some icons outside the running app cannot be changed without administrator rights."),
        key: "settings.appIcon",
      });
    })
    .catch((e: unknown) => {
      if (id === wanted) wanted = "";
      console.warn("cannot change the app icon", e);
    });
}
