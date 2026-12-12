/**
 * The document of a view's `html` body. It runs in an `<iframe sandbox=
 * "allow-scripts">` (an opaque origin: no cookies, storage, IDE API or parent
 * access) under a CSP that allows only its own inline scripts and styles and
 * `data:` images — no network. `openidea.postMessage` / `openidea.onMessage`
 * are its only way to the plugin.
 *
 * The IDE theme reaches the frame as `data-theme="light|dark"` on its root and
 * the `--openidea-*` variables of {@link frameTheme}, kept current
 * without reloading the frame; `openidea.theme` / `openidea.onThemeChange` give
 * the same to scripts (canvas drawing, say).
 */
import { useEffect, useSyncExternalStore } from "react";
import { computedTokenColor, parseColor } from "@/platform/cssColor";
import { useFormFactor } from "@/platform/formFactor";
import { SANDBOX_FRAME_TAG, sandboxFrameTheme, type SandboxFrameTheme } from "@/platform/sandboxFrame";
import { subscribeTheme, themeKey } from "@/platform/themeWatch";
import { densityRowHeight, useCompactMode, useRowHeight } from "@/ui/density";
import BRIDGE_SOURCE from "./frame-bridge.js?raw";

export const FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:";

/** Marks frame ↔ workbench messages. */
export const FRAME_TAG = SANDBOX_FRAME_TAG;

/**
 * The page of the `openidea-plugin` scheme that a rendered document is written into
 * (src-tauri/src/plugin_web.rs). A `srcdoc` frame would inherit the workbench's CSP,
 * which blocks inline scripts; this page has only {@link FRAME_CSP}.
 */
export const FRAME_HOST_PATH = ".frame";

export type FrameTheme = SandboxFrameTheme;
const CONTROL_COLORS = [
  "bg-field",
  "bg-button",
  "border-button",
  "bg-button-primary",
  "bg-button-primary-hover",
  "fg-button-primary",
  "bg-toolbar-hover",
  "bg-checkbox",
  "border-checkbox",
  "fg-faint",
];
const CONTROL_LENGTHS = ["h-field", "h-button", "h-control", "radius-control", "radius-toolbar-button"];

/** The IDE theme as a frame sees it, read from the root element's tokens. */
export function frameTheme(root: HTMLElement = document.documentElement): FrameTheme {
  const theme = sandboxFrameTheme(root);
  const css = getComputedStyle(root);
  for (const name of CONTROL_COLORS) {
    const token = `--${name}`;
    const raw = css.getPropertyValue(token).trim();
    if (!raw) continue;
    // Preserve the browser's precision for mixed colours such as the primary hover.
    const color = parseColor(raw) ? raw : computedTokenColor(token, root);
    if (color) theme.vars[`--openidea-${name}`] = color;
  }
  for (const name of CONTROL_LENGTHS) {
    const value = css.getPropertyValue(`--${name}`).trim();
    if (/^\d+(?:\.\d+)?px$/.test(value)) theme.vars[`--openidea-${name}`] = value;
  }
  const height = densityRowHeight(24, useCompactMode.getState(), useFormFactor.getState().touch);
  theme.vars["--openidea-list-row-height"] = `${height}px`;
  return theme;
}

// A plugin theme can replace its control overrides without changing its id.
function frameThemeKey() {
  const css = getComputedStyle(document.documentElement);
  const controls = [...CONTROL_COLORS, ...CONTROL_LENGTHS].map((name) => css.getPropertyValue(`--${name}`));
  return [themeKey(), ...controls].join("|");
}

export function useFrameThemeUpdates(postTheme: () => void) {
  const theme = useSyncExternalStore(subscribeTheme, frameThemeKey, () => "");
  const rowHeight = useRowHeight();
  useEffect(postTheme, [postTheme, theme, rowHeight]);
}

/** Top-right space reserved for `ToolWindowCornerActions` when a web view uses `header = "none"`. */
export const HEADERLESS_CORNER_INSET = { width: 64, height: 34 } as const;

/** The message that updates a loaded frame's theme. */
export const frameThemeMessage = (theme: FrameTheme) => ({ tag: FRAME_TAG, theme });

/** `window.openidea`, a function expression taking the initial theme (shared with web view pages). */
const bridge = (initial: FrameTheme | null) =>
  `(${BRIDGE_SOURCE.trim().replace(/;$/, "")})(${JSON.stringify(initial).replace(/</g, "\\u003c")});`;

const BASE_STYLE =
  "html[data-theme=light]{color-scheme:light}html[data-theme=dark]{color-scheme:dark}" +
  "body{margin:8px;color:var(--openidea-fg);font-family:var(--openidea-font-ui,system-ui,sans-serif);" +
  "font-size:var(--openidea-font-size,13px)}a{color:var(--openidea-link)}";

/** `html` wrapped with the CSP, the message bridge, the theme and base styles. */
export function frameDocument(html: string, theme: FrameTheme): string {
  return [
    `<!doctype html><html data-theme="${theme.dark ? "dark" : "light"}"><head><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`,
    `<style>${BASE_STYLE}</style>`,
    `<script>${bridge(theme)}</script>`,
    "</head><body>",
    html,
    "</body></html>",
  ].join("");
}
