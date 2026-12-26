import { invoke, isTauri } from "@tauri-apps/api/core";
import { fromBase64 } from "./base64";
import { guessOs } from "./osInfo";

/**
 * Monospace font-family lists shared by every consumer of the editor / terminal
 * font. "JetBrains Mono" is the bundled default, but the bundle registers it as
 * "JetBrains Mono Variable" (`@fontsource-variable/jetbrains-mono`); the bundled
 * variable face stays in the list so the family renders without a system install
 * (SimSun on Chinese Windows otherwise, #26), but the installed family comes
 * first: its hinted static outlines render like IntelliJ IDEA's, while the
 * unhinted variable webfont looks blurred next to them at editor sizes (#2305).
 */

export const BUNDLED_MONO_FAMILY = "JetBrains Mono";
export const BUNDLED_UI_FAMILY = "Inter";
const BUNDLED_FACES: ReadonlyMap<string, readonly string[]> = new Map([
  [BUNDLED_MONO_FAMILY.toLowerCase(), ['"JetBrains Mono"', '"JetBrains Mono Variable"']],
  ["jetbrains mono variable", ['"JetBrains Mono Variable"']],
  ["inter variable", ['"Inter Variable"']],
  [BUNDLED_UI_FAMILY.toLowerCase(), ['"Inter"', '"Inter Variable"']],
]);
const MONO_STACK_FALLBACK = '"JetBrains Mono", "JetBrains Mono Variable", ui-monospace, Menlo, monospace';

/** Quote one CSS family safely (including quotes, backslashes and control characters). */
export const quoteFontFamily = (family: string) =>
  // oxlint-disable-next-line no-control-regex -- CSS string escaping must cover controls
  `"${family.trim().replace(/["\\\x00-\x1f\x7f]/g, (char) => `\\${char.codePointAt(0)!.toString(16)} `)}"`;

// Preserve compatibility with previously saved names wrapped in CSS quotes.
const familyName = (family: string) => family.trim().replace(/^"(.*)"$/, "$1");

// Per webview: the CSS alias stays stable while its faces load; DOM consumers
// reflow automatically and canvas consumers await the same promise below.
const userFonts = new Map<string, { alias: string; loaded: Promise<void> }>();
let nextUserFontId = 0;
/**
 * Whether `user_font_data` runs on a paired remote desktop (`null` on desktop, which keeps the
 * local macOS-only WKWebView workaround; `true`/`false` on phone clients based on capability).
 */
let remoteUserFonts: boolean | null = null;
let remoteFontSource: { id: string; enabled: boolean } | null = null;

/**
 * Configures remote user-font loading for clients backed by a paired desktop (e.g. the phone
 * app). Switching `source` (desktop id) clears cached remote aliases and catalog state.
 */
export function setRemoteUserFonts(enabled: boolean, source?: string): void {
  remoteUserFonts = enabled;
  if (source === undefined) return;
  const switched = remoteFontSource && (remoteFontSource.id !== source || remoteFontSource.enabled !== enabled);
  remoteFontSource = { id: source, enabled };
  if (switched) {
    userFonts.clear();
    installedFamilies = null;
    discoveredNerdFonts = [];
    monoInstalled = null;
  }
}

const canLoadUserFonts = () => (remoteUserFonts !== null ? remoteUserFonts : guessOs() === "macos");

const isTransientFontError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "kind" in error &&
  (error.kind === "cancelled" || error.kind === "unavailable");

/** WKWebView needs a connected canvas to resolve user fonts. Remove it in finally after probing. */
export function createFontProbeCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.hidden = true;
  (document.body ?? document.documentElement).append(canvas);
  return canvas;
}

/** A pure local-name probe; FontFaceSet.check also returns true for unknown families. */
export function fontAvailable(name: string): boolean {
  let canvas: HTMLCanvasElement | undefined;
  try {
    canvas = createFontProbeCanvas();
    const ctx = canvas.getContext("2d");
    if (!ctx) return true;
    // Symbol-only Nerd fonts and CJK faces may have no Latin glyphs.
    return ["mmmmmmmmmmlli1WQ@", "\uF418\uE725\u{F0001}", "汉字かな한글"].some((sample) =>
      ["monospace", "serif", "sans-serif"].some((base) => {
        ctx.font = `32px ${base}`;
        const baseline = ctx.measureText(sample).width;
        ctx.font = `32px ${quoteFontFamily(name)}, ${base}`;
        const width = ctx.measureText(sample).width;
        return Number.isFinite(width) && Number.isFinite(baseline) && width !== baseline;
      }),
    );
  } catch {
    return true;
  } finally {
    canvas?.remove();
  }
}

async function loadUserFont(name: string, alias: string): Promise<void> {
  const raw = await invoke<ArrayBuffer | string>("user_font_data", { family: name });
  const buffer = typeof raw === "string" ? (fromBase64(raw).buffer as ArrayBuffer) : raw;
  const headerLength = new DataView(buffer).getUint32(0, true);
  const start = 4 + headerLength;
  const faces: {
    weight: number;
    style: string;
    offset: number;
    length: number;
  }[] = JSON.parse(new TextDecoder().decode(buffer.slice(4, start)));
  await Promise.all(
    faces.map(async ({ weight, style, offset, length }) => {
      const face = new FontFace(alias, buffer.slice(start + offset, start + offset + length), {
        weight: String(weight),
        style,
      });
      document.fonts.add(face);
      try {
        await face.load();
      } catch {
        document.fonts.delete(face);
      }
    }),
  );
}

/**
 * Linux: WebKitGTK looks a family up through fontconfig, and a rule that strongly aliases
 * unknown families (CJK locales put Noto Sans CJK first) makes "JetBrains Mono" resolve to that
 * proportional face instead of falling through to the bundled one (#5770). There the bundled
 * face is named alone unless the native catalog lists an installed JetBrains Mono.
 */
let monoInstalled: boolean | null = null;
/** Lower-cased installed family names from the native catalog, once it has loaded. */
let installedFamilies: ReadonlySet<string> | null = null;
const bundledMonoOnly = () => guessOs() === "linux" && monoInstalled !== true;
const BUNDLED_MONO_STACK = '"JetBrains Mono Variable", ui-monospace, monospace';

/** Records whether the system has JetBrains Mono installed (`installed`: the native catalog, not the bundled list). */
export function noteInstalledFonts(installed: readonly string[], root?: HTMLElement): void {
  installedFamilies = new Set(installed.map((name) => name.trim().toLowerCase()));
  monoInstalled = installedFamilies.has(BUNDLED_MONO_FAMILY.toLowerCase());
  installMonoStack(root);
}

/** Overrides `--font-mono` with the bundled face alone where the system name can't be trusted (see above). */
export function installMonoStack(root: HTMLElement | undefined = globalThis.document?.documentElement): void {
  if (!root) return;
  if (bundledMonoOnly()) root.style.setProperty("--font-mono", BUNDLED_MONO_STACK);
  else root.style.removeProperty("--font-mono");
}

/** One resolver for primary, fallback and UI families, matching the bundled CSS registrations. */
export function familyFaces(family: string): readonly string[] {
  const name = familyName(family);
  if (name.toLowerCase() === BUNDLED_MONO_FAMILY.toLowerCase() && bundledMonoOnly())
    return ['"JetBrains Mono Variable"'];
  const bundled = BUNDLED_FACES.get(name.toLowerCase());
  if (bundled) return bundled;
  if (!name || !isTauri() || !canLoadUserFonts() || typeof FontFace === "undefined") return [quoteFontFamily(name)];
  if (remoteUserFonts && familyMissing(name)) return [quoteFontFamily(name)];
  const key = name.toLowerCase();
  let entry = userFonts.get(key);
  if (!entry) {
    if (fontAvailable(name)) return [quoteFontFamily(name)];
    const alias = `OpenIDEA User Font ${nextUserFontId++}`;
    const next = { alias, loaded: Promise.resolve() };
    next.loaded = loadUserFont(name, alias).catch((error: unknown) => {
      // Transient disconnects shouldn't poison the cache; permanent misses stay cached.
      if (isTransientFontError(error) && userFonts.get(key) === next) userFonts.delete(key);
    });
    entry = next;
    userFonts.set(key, entry);
  }
  return [quoteFontFamily(entry.alias), quoteFontFamily(name)];
}

/** Common Nerd Font installs; the full-width faces before their Mono variants, which shrink icons to one cell. */
const NERD_FONTS = [
  "Symbols Nerd Font",
  "Symbols Nerd Font Mono",
  "JetBrainsMono Nerd Font",
  "JetBrainsMono Nerd Font Mono",
  "MesloLGS NF",
  "MesloLGS Nerd Font",
  "Hack Nerd Font",
  "FiraCode Nerd Font",
  "Hasklug Nerd Font",
  "CaskaydiaCove Nerd Font",
];

/**
 * CJK faces, named after the icon fonts on a grid's font stack. Such a renderer measures each
 * glyph once to derive its per-cell letter spacing, and when the face drawing wide characters is
 * only implicit (the webview's own fallback) that measurement and the rendering can disagree by
 * about a pixel per character: every wide character then takes less than its two cells, and rows
 * that mix CJK with a full-width background — pi's overlay panel, a boxed CLI — drift left, by up
 * to two cells across one panel. Naming the face makes measurement and rendering use the same one,
 * whatever its own advance, and two cells stay two cells. The webview skips missing families, so
 * one list covers every platform.
 */
export const CJK_FALLBACK_FACES = [
  "Microsoft YaHei",
  "PingFang SC",
  "Noto Sans CJK SC",
  "Noto Sans SC",
  "Source Han Sans SC",
];
/**
 * Monospace faces Linux and Windows ship, named before `CJK_FALLBACK_FACES` on a grid's font
 * stack. Those CJK faces carry proportional Latin glyphs: when the chosen family and the
 * `--font-mono` stack (macOS-only past the bundled font) don't take, plain text would be drawn by
 * one of them inside cells measured for its widest glyph, every letter adrift in a wide cell.
 * None of these has CJK glyphs, so wide characters still reach the named CJK faces.
 */
export const LATIN_MONO_FALLBACK_FACES = [
  "DejaVu Sans Mono",
  "Liberation Mono",
  "Noto Sans Mono",
  "Cascadia Mono",
  "Consolas",
];
/** In running text the proportional faces give icons their own width instead of one cell's. */
const UI_NERD_FONTS = [
  "JetBrainsMono Nerd Font Propo",
  "MesloLGS Nerd Font Propo",
  "Hack Nerd Font Propo",
  "FiraCode Nerd Font Propo",
  "Hasklug Nerd Font Propo",
  "CaskaydiaCove Nerd Font Propo",
  ...NERD_FONTS,
];

/** Nerd Font naming: the patched families ("… Nerd Font") and their v3 short forms ("… NF"). */
const NERD_FONT_NAME = /nerd\s*font|\bnf\b/i;
const NERD_FONT_MONO = /(?:nerd\s*font|\bnf\b)\s+mono$/i;
const NERD_FONT_PROPO = /(?:nerd\s*font|\bnf\b)\s+propo$/i;

/**
 * Nerd Font families among `installed`, full faces first (their icons keep the wide
 * prompt glyph), then the Mono variants that shrink icons to one cell, Propo last.
 */
export function nerdFontFamilies(installed: readonly string[]): string[] {
  const rank = (name: string) => (NERD_FONT_MONO.test(name) ? 1 : NERD_FONT_PROPO.test(name) ? 2 : 0);
  return installed.filter((name) => NERD_FONT_NAME.test(name)).sort((a, b) => rank(a) - rank(b));
}

/** Discovered installs beyond the known list (`discoverNerdFonts`), in the same order. */
let discoveredNerdFonts: readonly string[] = [];

/**
 * Feeds the terminal fallback from the native font catalog, loaded off startup: a Nerd
 * Font outside the known list (Maple Mono NF CN, Cascadia Code NF…) otherwise never
 * reaches the font stack, and unlike Windows Terminal the webview does no per-glyph
 * system fallback, so prompt icons (#3723) render as boxes.
 */
export function discoverNerdFonts(installed: readonly string[]): void {
  const known = new Set(NERD_FONTS.map((name) => name.toLowerCase()));
  discoveredNerdFonts = nerdFontFamilies(installed).filter((name) => !known.has(name.toLowerCase()));
}

/** Installed Nerd Fonts, resolved like any family, for prompt-theme icons (powerlevel10k, starship). */
export function nerdFontFaces(): string[] {
  if (remoteUserFonts) {
    // Wait for the desktop's catalog and transfer at most one installed Nerd Font over the link.
    if (!installedFamilies) return NERD_FONTS.map(quoteFontFamily);
    const pick = [...NERD_FONTS, ...discoveredNerdFonts].find((name) => installedFamilies!.has(name.toLowerCase()));
    return pick ? [...familyFaces(pick)] : [];
  }
  return [...NERD_FONTS, ...discoveredNerdFonts].flatMap(familyFaces);
}

/**
 * The icon font for UI text (Nerd Font icons in agent task titles): the first installed
 * Nerd Font, proportional faces first. Any one has the whole icon set, so the others aren't
 * probed or loaded. Without the installed families (browser), every candidate by name.
 * A family outside the known list fills in from the same discovery, Propo first.
 */
export function uiIconFaces(installed?: readonly string[]): string[] {
  if (remoteUserFonts) return nerdFontFaces();
  if (!installed) return UI_NERD_FONTS.flatMap(familyFaces);
  const names = new Set(installed.map((name) => name.toLowerCase()));
  const family = UI_NERD_FONTS.find((name) => names.has(name.toLowerCase()));
  if (family) return [...familyFaces(family)];
  const found = nerdFontFamilies(installed);
  const pick = found.find((name) => NERD_FONT_PROPO.test(name)) ?? found[0];
  return pick ? [...familyFaces(pick)] : [];
}

/** The `--font-mono` stack, resolved (canvas / xterm can't use `var()`). */
export function monoStack(): string {
  if (typeof document === "undefined") return MONO_STACK_FALLBACK;
  return getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || MONO_STACK_FALLBACK;
}

/**
 * `family`, then `fallback`, then `base` (the `--font-mono` stack: `var(--font-mono)`
 * for CSS, `monoStack()` for canvas measurement). The bundled family maps to its
 * bundled face, so it renders without a system install.
 */
export function monoFontFamily(family: string | undefined, fallback = "", base = monoStack()): string {
  const name = familyName(family ?? "");
  const fb = familyName(fallback);
  const head = familyFaces(name || BUNDLED_MONO_FAMILY);
  // A chosen family that isn't installed leaves every glyph to the fallback, often a CJK face
  // whose Latin letters are proportional: a grid measures its cells by the widest of them and
  // the text comes out spread apart. The bundled face stands in for the missing one, and the
  // fallback still covers what that lacks.
  const standIn = fb && name && familyMissing(name) ? familyFaces(BUNDLED_MONO_FAMILY) : [];
  return [...head, ...standIn, ...(fb ? familyFaces(fb) : []), base].join(", ");
}

const GENERIC_FAMILIES =
  /^(?:monospace|ui-monospace|sans-serif|serif|system-ui|ui-sans-serif|ui-serif|cursive|fantasy)$/i;

/** Whether the native catalog has loaded and doesn't list `name` (bundled and generic families always count as present). */
function familyMissing(name: string): boolean {
  if (!installedFamilies) return false;
  const key = name.toLowerCase();
  return !installedFamilies.has(key) && !BUNDLED_FACES.has(key) && !GENERIC_FAMILIES.test(name);
}

/** Tools › Terminal › Font, shared by the terminal and the Run console. */
export interface MonoFontChoice {
  useEditorFont: boolean;
  fontFamily: string;
  fallbackFontFamily: string;
  fontSize: number;
}

export interface EditorFontChoice {
  fontFamily?: string | null;
  fallbackFont?: string | null;
  fontSize?: number | null;
}

/**
 * The family and size Settings › Tools › Terminal resolves against Editor › Font.
 * The console uses the terminal's choice too, so the font picker there controls
 * both the terminal and Run output; `base` is `var(--font-mono)` for CSS consumers
 * and the resolved stack for canvas consumers (xterm).
 */
export function resolveMonoFont(
  choice: MonoFontChoice | undefined,
  editor: EditorFontChoice | undefined,
  base = "var(--font-mono)",
): { family: string; size: number } {
  const useEditor = choice?.useEditorFont !== false;
  const family = (useEditor ? editor?.fontFamily : choice?.fontFamily) || BUNDLED_MONO_FAMILY;
  const fallback = useEditor
    ? choice?.fallbackFontFamily.trim() || editor?.fallbackFont || ""
    : choice?.fallbackFontFamily.trim() || "";
  const size = (useEditor ? editor?.fontSize : choice?.fontSize) || 13;
  return { family: monoFontFamily(family, fallback, base), size };
}

/** WebKit reports whole-pixel metrics; measured this large, they keep the font's fractions. */
const PROBE_SIZE = 1000;

/**
 * The font's own line height in px, as IDEA's editor takes it from Java's FontMetrics:
 * ascent and descent rounded up separately, anything past .05 of a pixel counting.
 */
export async function measuredFontHeight(family: string, size: number): Promise<number | undefined> {
  // The editor's own stack: WKWebView draws an installed font only through its loaded alias.
  const stack = monoFontFamily(family);
  await fontsLoaded(stack, size);
  const canvas = createFontProbeCanvas();
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    ctx.font = `${PROBE_SIZE}px ${stack}`;
    const m = ctx.measureText("M");
    const px = (v: number) => Math.floor((v / PROBE_SIZE) * size + 0.95);
    const h = px(m.fontBoundingBoxAscent) + px(m.fontBoundingBoxDescent);
    return Number.isFinite(h) && h > 0 ? h : undefined;
  } finally {
    canvas.remove();
  }
}

/**
 * Extra `letter-spacing` in CSS px that rounds each character of a monospaced font to whole
 * device pixels, as IDEA's integer font metrics do on Windows. `null` when the stack is
 * proportional or cannot be measured, so it is left alone.
 */
export function wholePixelLetterSpacing(
  family: string | undefined,
  fallback: string,
  size: number,
  dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
): number | null {
  if (typeof document === "undefined" || !(size > 0) || !(dpr > 0)) return null;
  const stack = monoFontFamily(family, fallback, monoStack());
  const canvas = createFontProbeCanvas();
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.font = `${size}px ${stack}`;
    const advanceOf = (char: string) => ctx.measureText(char.repeat(20)).width / 20;
    const zero = advanceOf("0");
    const wide = advanceOf("W");
    const narrow = advanceOf("i");
    if (![zero, wide, narrow].every((v) => Number.isFinite(v) && v > 0)) return null;
    // Proportional fonts keep the browser's own metrics.
    if (Math.abs(zero - wide) > 0.01 || Math.abs(zero - narrow) > 0.01) return null;
    // Chromium can report an advance a hair below a whole device pixel (e.g. 8.999996 for 9).
    const rounded = Math.floor(zero * dpr + 0.01) / dpr;
    return Number((rounded - zero).toFixed(6));
  } finally {
    canvas.remove();
  }
}

/**
 * Resolves once the faces `family` uses at `size` are loaded, so code that measures
 * glyphs (xterm's cell size) measures the real font rather than the swap fallback.
 */
export async function fontsLoaded(family: string, size: number): Promise<void> {
  const fonts = typeof document !== "undefined" ? document.fonts : undefined;
  if (!fonts?.load) return;
  const pending = [...userFonts.values()].filter(({ alias }) => family.includes(quoteFontFamily(alias)));
  if (pending.length) await Promise.all(pending.map(({ loaded }) => loaded));
  try {
    await Promise.all([fonts.load(`${size}px ${family}`), fonts.load(`bold ${size}px ${family}`)]);
  } catch {
    /* an unparsable list measures with whatever is available */
  }
}

/** The theme's platform fallback stack from tokens.css (the Windows CJK faces, else the system UI font). */
const UI_PLATFORM_FALLBACK = "var(--ui-platform-fonts, var(--ui-system-fonts))";

/** Bundled aliases also apply when selected for the interface; `fallback` covers glyphs `family` lacks (empty = none). */
export function uiFontFamily(family: string, fallback = ""): string {
  const fb = familyName(fallback);
  return [...familyFaces(family), ...(fb ? familyFaces(fb) : []), UI_PLATFORM_FALLBACK].join(", ");
}
