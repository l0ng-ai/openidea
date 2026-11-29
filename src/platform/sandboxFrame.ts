/**
 * Shared sandboxed `<iframe sandbox="allow-scripts">` host URL, CSP, and theme
 * token projection (`src-tauri/src/plugin_web.rs`).
 */
import { resolveTokenColor, toRgb } from "./cssColor";

export const SANDBOX_FRAME_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

export const SANDBOX_FRAME_TAG = "openidea-view";

export const SANDBOX_FRAME_HOST_PATH = ".frame";

const SANDBOX_THEME_TOKENS = {
  "--openidea-bg": "--bg-island",
  "--openidea-bg-elevated": "--bg-elev",
  "--openidea-bg-hover": "--bg-hover",
  "--openidea-bg-selected": "--bg-tree-selected",
  "--openidea-bg-input": "--bg-input",
  "--openidea-fg": "--fg",
  "--openidea-fg-strong": "--fg-strong",
  "--openidea-fg-muted": "--fg-muted",
  "--openidea-border": "--border",
  "--openidea-accent": "--accent",
  "--openidea-fg-on-accent": "--fg-on-accent",
  "--openidea-link": "--link",
  "--openidea-focus-ring": "--focus-ring",
  "--openidea-danger": "--danger",
  "--openidea-warning": "--warning",
  "--openidea-success": "--success",
  "--openidea-info": "--info",
  "--openidea-change-added": "--gutter-added",
  "--openidea-change-modified": "--gutter-modified",
  "--openidea-change-deleted": "--gutter-deleted",
} as const;

const SANDBOX_FONT_TOKENS = {
  "--openidea-font-ui": "--font-ui",
  "--openidea-font-mono": "--font-mono",
  "--openidea-font-size": "--fs-ui",
} as const;

export interface SandboxFrameTheme {
  dark: boolean;
  vars: Record<string, string>;
}

const safeCssValue = (v: string) => v.length <= 400 && !/[<>{};\\]/.test(v);

export function sandboxFrameUrl(path: string, windows = /windows/i.test(navigator.userAgent)): string {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return windows ? `http://openidea-plugin.localhost/${encoded}` : `openidea-plugin://localhost/${encoded}`;
}

export function sandboxFrameTheme(root: HTMLElement = document.documentElement): SandboxFrameTheme {
  const vars: Record<string, string> = {};
  for (const [name, token] of Object.entries(SANDBOX_THEME_TOKENS)) {
    const c = resolveTokenColor(token, root);
    if (c) vars[name] = toRgb(c);
  }
  if (typeof getComputedStyle !== "undefined") {
    const css = getComputedStyle(root);
    for (const [name, token] of Object.entries(SANDBOX_FONT_TOKENS)) {
      const v = css.getPropertyValue(token).trim();
      if (v && safeCssValue(v)) vars[name] = v;
    }
  }
  return { dark: root.dataset.theme !== "light", vars };
}
