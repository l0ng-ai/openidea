/**
 * Runtime side of Settings › Appearance and System Settings options that no
 * other feature owns: root attributes read by tokens / global CSS (compact
 * mode, contrast scrollbars, red-green palette, antialiasing, menu icons…),
 * the UI font, IDE zoom (+ ⌃⌥= / ⌃⌥- / ⌃⌥0 actions), "Drag-and-drop with Alt
 * pressed only", "Save files if the IDE is idle" and the background image.
 */
import { executeAction, type Action } from "@/platform/actions";
import { editorPrefs } from "@/platform/editorSettings";
import { uiFontFamily, uiIconFaces } from "@/platform/fonts";
import { call, commands, isTauri } from "@/platform/ipc";
import { hasMachineRoute } from "@/platform/tauriCore";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import { loadSystemFonts, useSystemFontStore } from "@/platform/systemFonts";
import { setDragRequiresAlt } from "@/ui";
import { setCompactMode } from "@/ui/density";
import { setTreeStickyScroll } from "@/ui/treeStickyScroll";
import {
  applyPhoneZoom,
  isPhoneZoomClient,
  loadPhoneZoom,
  PHONE_ZOOM_LIMITS,
  PHONE_ZOOM_STEPS,
  savePhoneZoom,
  ZOOM_LIMITS,
} from "@/platform/zoom";
import type { ThemeAppearance } from "@/platform/themes";
import { DEFAULT_SETTINGS, validateSettings, type ValidSettings } from "./model/schema";
import {
  effectiveBackgroundImage,
  effectiveGlass,
  type BackgroundImageValid,
  type GlassSettingsValid,
} from "./model/behaviorSchema";

const FONT_VARS = [
  ["--fs-ui", 0],
  ["--fs-small", -1],
  ["--fs-tiny", -2],
] as const;

function flag(root: HTMLElement, name: string, on: boolean, value = "") {
  if (on) root.dataset[name] = value;
  else delete root.dataset[name];
}

/** The per-level indent `ui/Tree` reads when "Use smaller indents in trees" is on (IDEA parity). */
export const SMALL_TREE_INDENT = "12px";

const GLASS_VARS = ["--glass-ui-solidity", "--glass-popup-solidity", "--glass-blur", "--glass-saturation"] as const;

/** Appearance › Glass: sets the glass variables, or clears them when glass is off. Never touches
 *  the background image variables. */
export function applyGlassAppearance(glass: GlassSettingsValid, root: HTMLElement = document.documentElement): void {
  if (!glass.enabled) {
    delete root.dataset.glass;
    for (const name of GLASS_VARS) root.style.removeProperty(name);
    return;
  }
  root.dataset.glass = "";
  root.style.setProperty("--glass-ui-solidity", String(glass.uiSolidity / 100));
  root.style.setProperty("--glass-popup-solidity", String(glass.popupSolidity / 100));
  root.style.setProperty("--glass-blur", `${glass.blur}px`);
  root.style.setProperty("--glass-saturation", `${glass.saturation}%`);
}

/** The background image and glass in effect: the user's, or the selected theme's. Glass needs an image. */
export function applyThemeAppearance(
  s: ValidSettings,
  theme: ThemeAppearance | undefined,
  root: HTMLElement = document.documentElement,
): void {
  const image = effectiveBackgroundImage(s.appearance.backgroundImage, theme?.backgroundImage);
  const glass = effectiveGlass(s.appearance.glass, theme?.glass);
  const activeGlass = { ...glass, enabled: glass.enabled && !!image.path };
  applyBackgroundImage(image, root);
  applyGlassAppearance(activeGlass, root);
  rememberStartupAppearance(image, activeGlass, root);
}

/** localStorage key read by public/boot.js to paint the start-up splash before settings load. */
export const STARTUP_APPEARANCE_KEY = "openidea.startupAppearance";

function rememberStartupAppearance(image: BackgroundImageValid, glass: GlassSettingsValid, root: HTMLElement): void {
  try {
    const compact = root.dataset.compact !== undefined;
    if (!image.path || image.opacity === 0) {
      if (compact) localStorage.setItem(STARTUP_APPEARANCE_KEY, JSON.stringify({ compact: true }));
      else localStorage.removeItem(STARTUP_APPEARANCE_KEY);
      return;
    }
    localStorage.setItem(
      STARTUP_APPEARANCE_KEY,
      JSON.stringify({
        path: image.path,
        opacity: image.opacity,
        fill: image.fill,
        anchor: image.anchor,
        glass: glass.enabled
          ? {
              enabled: true,
              uiSolidity: glass.uiSolidity,
              popupSolidity: glass.popupSolidity,
              blur: glass.blur,
              saturation: glass.saturation,
            }
          : null,
        ...(compact ? { compact: true } : {}),
      }),
    );
  } catch {
    /* storage unavailable */
  }
}

/** Root attributes and CSS variables for the Appearance options; `theme` is the selected theme's. */
export function applyAppearanceOptions(
  s: ValidSettings,
  root: HTMLElement = document.documentElement,
  theme?: ThemeAppearance,
): void {
  const a = s.appearance;
  // "Use custom font": family + size; otherwise the theme's.
  const size = a.useCustomFont ? a.uiFontSize : DEFAULT_SETTINGS.appearance.uiFontSize;
  for (const [name, delta] of FONT_VARS) {
    if (size === DEFAULT_SETTINGS.appearance.uiFontSize) root.style.removeProperty(name);
    else root.style.setProperty(name, `${size + delta}px`);
  }
  if (a.useCustomFont) {
    const family = `${uiFontFamily(a.uiFontFamily, a.uiFontFallback)}, var(--font-icons)`;
    root.style.setProperty("--font-ui", family);
    root.style.setProperty("--font-message-dialog", family);
  } else {
    root.style.removeProperty("--font-ui");
    root.style.removeProperty("--font-message-dialog");
  }

  flag(root, "compact", a.compactMode);
  setCompactMode(a.compactMode);
  setTreeStickyScroll({ enabled: a.treeStickyScroll, maxRows: a.treeStickyScrollMaxRows });
  flag(root, "contrastScrollbars", a.contrastScrollbars);
  flag(root, "redGreen", a.redGreenVision);
  flag(root, "reduceMotion", a.reduceMotion);
  flag(root, "toolWindowBg", a.differentToolWindowBackground, "different");
  if (a.projectColorsInToolbar) flag(root, "projectColors", a.projectColorFullWidth, "full-width");
  else root.dataset.projectColors = "off";
  flag(root, "projectTabs", a.projectTabsFitNames, "fit");
  if (a.projectColorStrength === DEFAULT_SETTINGS.appearance.projectColorStrength)
    root.style.removeProperty("--project-gradient-strength");
  else root.style.setProperty("--project-gradient-strength", `${a.projectColorStrength}%`);
  flag(root, "menuIcons", !a.menuIcons, "off");
  // "Use smaller indents in trees": `ui/Tree` reads the variable as its per-level indent.
  if (a.smallTreeIndents) root.style.setProperty("--tree-indent", SMALL_TREE_INDENT);
  else root.style.removeProperty("--tree-indent");
  root.dataset.aaIde = a.ideAntialiasing;
  root.dataset.aaEditor = a.editorAntialiasing;
  applyZoom(a.zoom, root);
  applySmoothScrolling(a.smoothScrolling);
  applyThemeAppearance(s, theme, root);
}

// ---------------------------------------------------------------------------
// Background image (IDEA: Appearance › Background Image): editor and tool window
// surfaces use these variables to paint the image beneath their content.

const FILLS = {
  scale: { size: "cover", repeat: "no-repeat" },
  plain: { size: "auto", repeat: "no-repeat" },
  tile: { size: "auto", repeat: "repeat" },
} as const;

const BG_VARS = ["--background-image", "--background-image-opacity", "--background-image-size"] as const;
const BG_LAYOUT_VARS = ["--background-image-repeat", "--background-image-position"] as const;

let bgPath = "";
let bgLoad = 0;
let bgObjectUrl: string | null = null;

/**
 * A `blob:` URL for the image in `dataUrl`. Chromium (WebView2) drops a custom property value
 * over 2 MiB, so a data URL in `--background-image` fails silently for images over ~1.5 MiB.
 */
export function blobUrlOf(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  const header = dataUrl.slice(5, comma);
  const type = header.split(";")[0] ?? "";
  const body = dataUrl.slice(comma + 1);
  const bytes = header.endsWith(";base64")
    ? Uint8Array.from(atob(body), (c) => c.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(body));
  return URL.createObjectURL(new Blob([bytes], { type }));
}

function setBackgroundUrl(root: HTMLElement, url: string | null) {
  if (bgObjectUrl) URL.revokeObjectURL(bgObjectUrl);
  bgObjectUrl = url;
  if (url) root.style.setProperty("--background-image", `url("${url}")`);
  else root.style.removeProperty("--background-image");
}

export function applyBackgroundImage(bg: BackgroundImageValid, root: HTMLElement = document.documentElement): void {
  if (!bg.path || bg.opacity === 0) {
    bgPath = "";
    bgLoad++;
    for (const name of [...BG_VARS, ...BG_LAYOUT_VARS]) root.style.removeProperty(name);
    delete root.dataset.backgroundImageScope;
    setBackgroundUrl(root, null);
    return;
  }
  root.dataset.backgroundImageScope = bg.scope;
  const fill = FILLS[bg.fill];
  root.style.setProperty("--background-image-opacity", String(bg.opacity / 100));
  root.style.setProperty("--background-image-size", fill.size);
  root.style.setProperty("--background-image-repeat", fill.repeat);
  root.style.setProperty("--background-image-position", bg.anchor.replace("-", " "));
  if (bg.path === bgPath) return;
  bgPath = bg.path;
  const load = ++bgLoad;
  setBackgroundUrl(root, null);
  call(commands.fsReadImage(bg.path))
    .then((url) => {
      if (load === bgLoad) setBackgroundUrl(root, blobUrlOf(url));
    })
    .catch((e) => {
      if (load === bgLoad) console.warn("cannot load the background image", e);
    });
}

/** Editor › Font › "Enable ligatures" also covers mono text outside the editor (Find results, Usages…). */
export function applyLigatures(raw: unknown, root: HTMLElement = document.documentElement): void {
  flag(root, "ligatures", editorPrefs(raw).ligatures);
}

let lastZoom = 100;

function applyZoom(percent: number, root: HTMLElement) {
  if (isPhoneZoomClient()) {
    applyPhoneZoom(loadPhoneZoom(), root);
    return;
  }
  if (percent === lastZoom && (isTauri() || !root.style.zoom)) return;
  lastZoom = percent;
  if (isTauri()) {
    void import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) => getCurrentWebview().setZoom(percent / 100))
      .catch((e) => console.warn("cannot set zoom", e));
  } else if (percent === 100) root.style.removeProperty("zoom");
  else root.style.setProperty("zoom", String(percent / 100));
}

let lastSmoothScrolling: boolean | undefined;

/** WebKitGTK only smooth scrolling */
function applySmoothScrolling(enabled: boolean) {
  if (enabled === lastSmoothScrolling || !isTauri() || hasMachineRoute() || usePlatform.getState().os !== "linux")
    return;
  lastSmoothScrolling = enabled;
  call(commands.windowSetSmoothScrolling(enabled)).catch((e) => console.warn("cannot set smooth scrolling", e));
}

// ---------------------------------------------------------------------------
// Zoom actions (IDEA: View › Appearance › Zoom IDE)

const ZOOM_STEPS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300];

export function nextZoom(current: number, direction: 1 | -1, phone = false): number {
  const source = phone ? PHONE_ZOOM_STEPS : ZOOM_STEPS;
  const limits = phone ? PHONE_ZOOM_LIMITS : ZOOM_LIMITS;
  const steps = direction > 0 ? source : [...source].reverse();
  const hit = steps.find((z) => (direction > 0 ? z > current : z < current));
  return Math.min(limits.max, Math.max(limits.min, hit ?? current));
}

async function setZoom(percent: number) {
  if (isPhoneZoomClient()) {
    applyPhoneZoom(savePhoneZoom(percent));
    return;
  }
  if (!isTauri()) {
    const settings = useProject.getState().settings;
    if (settings)
      useProject.setState({ settings: { ...settings, appearance: { ...settings.appearance, zoom: percent } } });
    else applyZoom(percent, document.documentElement);
    return;
  }
  const settings = await call(commands.settingsSet("global", "appearance.zoom", JSON.stringify(percent)));
  useProject.setState({ settings });
}

let cachedSettingsRaw: unknown = Symbol();
let cachedValidatedSettings: ReturnType<typeof validateSettings> | null = null;

function currentValidatedSettings() {
  const raw = useProject.getState().settings;
  if (cachedValidatedSettings && raw === cachedSettingsRaw) return cachedValidatedSettings;
  cachedSettingsRaw = raw;
  return (cachedValidatedSettings = validateSettings(raw));
}

const currentZoom = () => (isPhoneZoomClient() ? loadPhoneZoom() : currentValidatedSettings().appearance.zoom);

export function zoomActions(): Action[] {
  return [
    {
      id: "view.zoomIn",
      title: "Zoom In IDE",
      category: "View",
      keywords: ["zoom", "scale", "bigger", "accessibility"],
      run: () => setZoom(nextZoom(currentZoom(), 1, isPhoneZoomClient())),
    },
    {
      id: "view.zoomOut",
      title: "Zoom Out IDE",
      category: "View",
      keywords: ["zoom", "scale", "smaller", "accessibility"],
      run: () => setZoom(nextZoom(currentZoom(), -1, isPhoneZoomClient())),
    },
    {
      id: "view.resetZoom",
      title: "Reset IDE Zoom",
      category: "View",
      keywords: ["zoom", "scale", "100%", "accessibility"],
      run: () => setZoom(100),
    },
  ];
}

// ---------------------------------------------------------------------------
// View › Appearance toggles over boolean appearance settings (IDEA's ToggleActions)

type AppearanceFlag = "compactMode" | "showMainToolbar" | "showToolWindowBars" | "showStatusBar";

const appearanceFlag = (key: AppearanceFlag) => currentValidatedSettings().appearance[key];

const navigationBarPosition = (): NavigationBarPosition => currentValidatedSettings().appearance.navigationBar;

function appearanceToggle(id: string, title: string, key: AppearanceFlag, keywords: string[]): Action {
  return {
    id,
    title,
    category: "View",
    keywords: ["appearance", ...keywords],
    toggled: () => appearanceFlag(key),
    run: async () => {
      if (!isTauri()) return;
      const next = !appearanceFlag(key);
      useProject.setState({
        settings: await call(commands.settingsSet("global", `appearance.${key}`, JSON.stringify(next))),
      });
    },
  };
}

export function appearanceToggleActions(): Action[] {
  return [
    appearanceToggle("view.toggleCompactMode", "Compact Mode", "compactMode", ["density", "smaller"]),
    appearanceToggle("view.toggleToolbar", "Toolbar", "showMainToolbar", ["main toolbar", "header", "hide"]),
    appearanceToggle("view.toggleToolWindowBars", "Tool Window Bars", "showToolWindowBars", [
      "stripes",
      "tool window buttons",
      "hide",
    ]),
    appearanceToggle("view.toggleStatusBar", "Status Bar", "showStatusBar", ["hide"]),
  ];
}

/** View › Appearance › Presentation Assistant. */
export function presentationAssistantAction(): Action {
  const enabled = () => currentValidatedSettings().appearance.presentationAssistant.enabled;
  return {
    id: "view.togglePresentationAssistant",
    title: "Presentation Assistant",
    category: "View",
    keywords: ["appearance", "show shortcuts", "action names", "screencast", "demo", "key promoter"],
    toggled: enabled,
    run: async () => {
      if (!isTauri()) return;
      useProject.setState({
        settings: await call(
          commands.settingsSet("global", "appearance.presentationAssistant.enabled", JSON.stringify(!enabled())),
        ),
      });
    },
  };
}

// ---------------------------------------------------------------------------
// View › Appearance › Navigation Bar: a radio choice (Top / Status Bar / hidden)

type NavigationBarPosition = "top" | "statusBar" | "hidden";

function navigationBarAction(id: string, title: string, position: NavigationBarPosition, keywords: string[]): Action {
  return {
    id,
    title,
    category: "View",
    keywords: ["appearance", "navigation bar", ...keywords],
    toggled: () => navigationBarPosition() === position,
    run: async () => {
      if (!isTauri()) return;
      useProject.setState({
        settings: await call(commands.settingsSet("global", "appearance.navigationBar", JSON.stringify(position))),
      });
    },
  };
}

export function navigationBarActions(): [Action, Action, Action] {
  return [
    navigationBarAction("view.navigationBarTop", "Top", "top", ["above editor", "menu bar"]),
    navigationBarAction("view.navigationBarStatusBar", "Status Bar", "statusBar", ["footer", "bottom"]),
    navigationBarAction("view.navigationBarHidden", "Don't Show", "hidden", ["hide", "breadcrumbs", "file path"]),
  ];
}

// ---------------------------------------------------------------------------
// Drag-and-drop with Alt pressed only (tool window buttons and editor tabs)

export function installAltDragGuard(enabled: () => boolean): () => void {
  setDragRequiresAlt(enabled);
  return () => setDragRequiresAlt(() => false);
}

// ---------------------------------------------------------------------------
// Save files if the IDE is idle for N seconds

const INPUT_EVENTS = ["keydown", "pointerdown", "wheel"] as const;

export function installIdleSave(config: () => { enabled: boolean; seconds: number }): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    const { enabled, seconds } = config();
    if (!enabled || !useProject.getState().project) return;
    // Only after input: an idle IDE with nothing typed has nothing to save. Untitled buffers have
    // no file yet: saving one asks where, which an idle save must not.
    timer = setTimeout(() => void executeAction("file.save", { skipUntitled: true }), seconds * 1000);
  };
  for (const ev of INPUT_EVENTS) window.addEventListener(ev, arm, { capture: true, passive: true });
  return () => {
    clearTimeout(timer);
    for (const ev of INPUT_EVENTS) window.removeEventListener(ev, arm, { capture: true });
  };
}

/** How long after the last edit of a Rust file "Run external linter on the fly" saves. */
export const LINTER_ON_THE_FLY_DELAY_MS = 1000;

/**
 * Languages › Rust › Run external linter on the fly: rust-analyzer's linter runs on save, so
 * the files are saved a moment after typing in a Rust file stops (all of them, as RustRover's
 * on-the-fly linter does before it runs).
 */
export function installLinterOnTheFly(enabled: () => boolean): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let off: (() => void) | undefined;
  let disposed = false;
  // Loaded on demand: windows without an editor share this module.
  void import("@/editor/api").then(({ onEditorEvent }) => {
    if (disposed) return;
    off = onEditorEvent((e) => {
      if (e.type !== "docChanged" || !/\.rs$/i.test(e.path) || !enabled()) return;
      clearTimeout(timer);
      timer = setTimeout(() => void executeAction("file.save", { skipUntitled: true }), LINTER_ON_THE_FLY_DELAY_MS);
    });
  });
  return () => {
    disposed = true;
    clearTimeout(timer);
    off?.();
  };
}

/**
 * Fills `--font-icons` (the end of the UI font stack) with an installed Nerd Font, once the
 * window is idle: listing the installed families and loading a font WKWebView hides by name
 * stay off startup. Until then an icon shows as the missing-glyph box.
 */
export function installIconFont(root: HTMLElement = document.documentElement): () => void {
  let cancelled = false;
  let idleId: number | undefined;
  const resolve = () =>
    void loadSystemFonts().then(() => {
      if (cancelled) return;
      const { fonts, source } = useSystemFontStore.getState();
      const installed = source === "native" ? fonts.map((font) => font.name) : undefined;
      const faces = uiIconFaces(installed);
      if (faces.length) root.style.setProperty("--font-icons", faces.join(", "));
    });
  // Wait past initial startup IPC gaps before scheduling idle font enumeration;
  // in Chromium/WebView2 `requestIdleCallback` otherwise fires at ~5 ms between startup IPCs.
  const timer = setTimeout(() => {
    if (cancelled) return;
    if (typeof requestIdleCallback === "function") idleId = requestIdleCallback(resolve, { timeout: 5000 });
    else resolve();
  }, 500);
  return () => {
    cancelled = true;
    clearTimeout(timer);
    if (idleId !== undefined && typeof cancelIdleCallback === "function") cancelIdleCallback(idleId);
  };
}
