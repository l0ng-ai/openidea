/**
 * xterm.js theme read from the design tokens at runtime, so the terminal
 * follows the active theme. The 16-colour palette comes from the `--terminal-ansi-*`
 * tokens, else the console's `--ansi-*`; when a theme lacks both it is derived
 * from the status + syntax tokens.
 */
import type { ITheme, Terminal } from "@xterm/xterm";
import { fontWeightOf } from "@/platform/editorSettings";
import {
  CJK_FALLBACK_FACES,
  LATIN_MONO_FALLBACK_FACES,
  fontsLoaded,
  monoStack,
  nerdFontFaces,
  quoteFontFamily,
  resolveMonoFont,
} from "@/platform/fonts";
import { computedTokenColor, parseColor, type Rgba } from "@/platform/cssColor";
import { usePlatform } from "@/platform/platformInfo";
import { useRemote } from "@/platform/remote";

export { parseColor, type Rgba };

export function toHex([r, g, b]: Rgba): string {
  const h = (n: number) =>
    Math.round(Math.max(0, Math.min(255, n)))
      .toString(16)
      .padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

/** Linear mix: `t = 0` → `a`, `t = 1` → `b`. */
export function mix(a: Rgba, b: Rgba, t: number): Rgba {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, 1];
}

/** Lifts colours that read poorly on the background (yellow on white) to WCAG AA. */
export const MIN_CONTRAST_RATIO = 4.5;

/** Reads a token as a colour; `fallback` when missing or unparsable. */
export type TokenReader = (name: string) => string;

const FALLBACK: Record<string, string> = {
  "--bg-app": "#0f1012",
  "--fg": "#b9bbc1",
  "--fg-strong": "#e2e3e6",
  "--fg-subtle": "#6d7076",
  "--accent": "#8fa5d6",
  "--control-off": "#3a3b3f",
};

export function buildTheme(read: TokenReader): ITheme {
  const color = (name: string, fallback = FALLBACK[name] ?? "#808080"): Rgba =>
    parseColor(read(name)) ?? parseColor(fallback)!;

  // Console Colors edits `--bg-console`; fall back to the island / app surface.
  const bg = color("--bg-console", read("--bg-island") || read("--bg-app") || FALLBACK["--bg-app"]);
  const fg = color("--fg-editor", read("--fg") || FALLBACK["--fg"]);
  const strong = color("--fg-strong");
  const accent = color("--accent");
  const caret = color("--caret", toHex(accent));
  const selection = parseColor(read("--bg-editor-selection"));
  // Theme `--terminal-ansi-*` first; Settings/import mirror `--ansi-*` into those names.
  const ansi = (name: string, derived: () => Rgba): Rgba =>
    parseColor(read(`--terminal-ansi-${name}`)) ?? parseColor(read(`--ansi-${name}`)) ?? derived();

  const red = ansi("red", () => color("--danger", "#c97a6f"));
  const green = ansi("green", () => color("--success", "#8fae7e"));
  const yellow = ansi("yellow", () => color("--warning", "#c9a35f"));
  const blue = ansi("blue", () => color("--syn-keyword", "#8fa5d6"));
  const magenta = ansi("magenta", () => color("--syn-annotation", "#a89bc4"));
  // No cyan token: halfway between the keyword blue and the string green reads as a calm teal.
  const cyan = ansi("cyan", () => mix(blue, color("--syn-string", "#9fb88a"), 0.5));
  const black = ansi("black", () => color("--control-off"));
  const white = ansi("white", () => fg);
  const bright = (name: string, base: Rgba) => toHex(ansi(`bright-${name}`, () => mix(base, strong, 0.28)));

  return {
    background: toHex(bg),
    foreground: toHex(fg),
    cursor: toHex(caret),
    cursorAccent: toHex(bg),
    selectionBackground: toHex(selection ?? mix(bg, accent, 0.32)),
    selectionInactiveBackground: toHex(selection ? mix(bg, selection, 0.6) : mix(bg, accent, 0.18)),
    selectionForeground: undefined,
    // The overview ruler (search matches beside the scrollbar) needs no separator line.
    overviewRulerBorder: toHex(bg),
    black: toHex(black),
    red: toHex(red),
    green: toHex(green),
    yellow: toHex(yellow),
    blue: toHex(blue),
    magenta: toHex(magenta),
    cyan: toHex(cyan),
    white: toHex(white),
    brightBlack: toHex(ansi("bright-black", () => color("--fg-subtle"))),
    brightRed: bright("red", red),
    brightGreen: bright("green", green),
    brightYellow: bright("yellow", yellow),
    brightBlue: bright("blue", blue),
    brightMagenta: bright("magenta", magenta),
    brightCyan: bright("cyan", cyan),
    brightWhite: toHex(ansi("bright-white", () => strong)),
  };
}

/** Search match decorations for @xterm/addon-search (colours must be `#rrggbb`). */
export function buildSearchDecorations(read: TokenReader) {
  const color = (name: string, fallback: string): Rgba => parseColor(read(name)) ?? parseColor(fallback)!;
  const bg = color("--bg-island", read("--bg-app") || FALLBACK["--bg-app"]!);
  const match = parseColor(read("--bg-search-match")) ?? parseColor(read("--bg-text-search-result"));
  const active = parseColor(read("--bg-search-match-current")) ?? parseColor(read("--bg-text-search-result-current"));
  if (match && active) {
    const m = toHex(mix(bg, match, match[3]));
    const a = toHex(mix(bg, active, active[3]));
    return {
      matchBackground: m,
      matchOverviewRuler: m,
      activeMatchBackground: a,
      activeMatchBorder: a,
      activeMatchColorOverviewRuler: a,
    };
  }
  const legacyMatch = color("--match", FALLBACK["--accent"]!);
  const legacyActive = color("--warning", "#c9a35f");
  return {
    matchBackground: toHex(mix(bg, legacyMatch, 0.3)),
    matchOverviewRuler: toHex(legacyMatch),
    activeMatchBackground: toHex(mix(bg, legacyActive, 0.45)),
    activeMatchBorder: toHex(legacyActive),
    activeMatchColorOverviewRuler: toHex(legacyActive),
  };
}

/** Terminal URL colour (`#rrggbb` for xterm decorations): the theme's `--link`, else the accent. */
export function buildLinkColor(read: TokenReader): string {
  return toHex(parseColor(read("--link")) ?? parseColor(read("--accent")) ?? parseColor(FALLBACK["--accent"]!)!);
}

export function readLinkColor() {
  return buildLinkColor(documentTokenReader());
}

export function readSearchDecorations() {
  return buildSearchDecorations(documentTokenReader());
}

/** Reads tokens from the document root, resolving `var()`/`color-mix()` through computed style. */
export function documentTokenReader(): TokenReader {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  return (name) => {
    const raw = style.getPropertyValue(name).trim();
    if (!raw || parseColor(raw)) return raw;
    return computedTokenColor(name, root);
  };
}

export function isDarkBackground(background: string | undefined): boolean {
  const bg = parseColor(background ?? "");
  return !!bg && (bg[0] + bg[1] + bg[2]) / 3 < 128;
}

/**
 * On Windows, PowerShell's line editor draws the text being typed on the console's background,
 * which ConPTY reports as an explicit ANSI black: a black block on a dark grey terminal. The default
 * black takes the terminal's background there; a palette that sets its own black keeps it.
 */
export function blendConsoleBlack(theme: ITheme): ITheme {
  return isDarkBackground(theme.background) && theme.black === "#000000"
    ? { ...theme, black: theme.background }
    : theme;
}

export function readTerminalTheme(): ITheme {
  const theme = buildTheme(documentTokenReader());
  const localConPty = usePlatform.getState().os === "windows" && !useRemote.getState().session;
  return localConPty ? blendConsoleBlack(theme) : theme;
}

export interface TerminalFontSettings {
  useEditorFont: boolean;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  fallbackFontFamily: string;
  columnWidth: number;
}

export interface EditorFont {
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  fallbackFont?: string;
  fontWeight?: number;
  boldFontWeight?: number;
}

export interface TerminalFont {
  family: string;
  size: number;
  lineHeight: number;
  letterSpacing: number;
  /** xterm `fontWeight` / `fontWeightBold`. */
  weight: number;
  boldWeight: number;
}

/**
 * Nerd Fonts before the generic family, so per-glyph fallback finds prompt icons, then common
 * Latin monospace faces (the CJK faces' Latin glyphs are proportional, see
 * `LATIN_MONO_FALLBACK_FACES`), then the CJK faces: a wide character xterm only finds through the
 * webview's own fallback measures one way and draws another (see `CJK_FALLBACK_FACES`), which
 * drifts any row that mixes CJK with a background.
 */
function withNerdFonts(family: string): string {
  const latin = LATIN_MONO_FALLBACK_FACES.map(quoteFontFamily).join(", ");
  const cjk = CJK_FALLBACK_FACES.map(quoteFontFamily).join(", ");
  return `${family.replace(/,\s*monospace\s*$/i, "")}, ${nerdFontFaces().join(", ")}, ${latin}, ${cjk}, monospace`;
}

/**
 * Font from Settings › Tools › Terminal: the editor font (Editor › Font, with its
 * fallback and Typography Settings weights) or the terminal's own family / size. The line
 * height (a multiple of the cell height) is always the terminal's: the editor's roomier
 * spacing would stretch box drawing and ASCII art. It is at least 1, xterm's minimum: a new
 * terminal ignores a smaller value and setting one live throws. The family resolves like the editor's (`monoFontFamily`), so the
 * bundled JetBrains Mono is used where it isn't installed; `base` is the resolved
 * `--font-mono` stack, since xterm measures on a canvas and can't use `var()`.
 * The column width (a multiple of the cell width) becomes xterm's letter spacing,
 * from the ≈ 0.6 em advance of monospace fonts.
 */
export function terminalFont(
  t: TerminalFontSettings,
  editor: EditorFont | undefined,
  base = monoStack(),
): TerminalFont {
  let weight = 400,
    boldWeight = 700;
  const chosen = resolveMonoFont(t, editor, base);
  if (t.useEditorFont) {
    weight = fontWeightOf(editor?.fontWeight, weight);
    boldWeight = fontWeightOf(editor?.boldFontWeight, boldWeight);
  }
  const size = chosen.size;
  const letterSpacing = Math.round((t.columnWidth - 1) * size * 0.6 * 10) / 10;
  return {
    family: withNerdFonts(chosen.family),
    size,
    lineHeight: Math.max(1, t.lineHeight),
    letterSpacing,
    weight,
    boldWeight,
  };
}

/**
 * xterm measures its cell once per font change; a webfont still loading (the
 * bundled JetBrains Mono on first open) leaves cells sized for the swap font.
 * Re-measures once the faces load (unless `alive()` turned false), then calls `after` (refit).
 */
export function remeasureWhenFontsLoad(term: Terminal, font: TerminalFont, alive: () => boolean, after: () => void) {
  void fontsLoaded(font.family, font.size).then(() => {
    if (!alive()) return;
    const o = term.options;
    if (o.fontFamily !== font.family) return;
    o.fontFamily = "monospace";
    o.fontFamily = font.family;
    after();
  });
}
