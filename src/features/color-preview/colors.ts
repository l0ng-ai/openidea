import { hex2, toHex6, type Rgba } from "@/ui/colorPickerValues";
export { fromHex, toHex6, toHex8, type Rgba } from "@/ui/colorPickerValues";

/**
 * Color literals of a line for the gutter's color preview: `#rgb` / `#rrggbb` (with alpha),
 * `rgb()` / `rgba()` / `hsl()` / `hsla()`, the modern function syntaxes (`oklch()`, `oklab()`,
 * `lch()`, `lab()`, `hwb()`, `color()`, `color-mix()` — swatch only, the picker can't write them
 * back), and CSS named colors in style sheets. Pure; the names are checked by the caller (the
 * browser knows them).
 */

/** `int`: a `0xRRGGBB` argument of Java's `new Color(…)`; `function`: a modern syntax the picker can't write back. */
export type ColorFormat = "hex" | "rgb" | "hsl" | "name" | "int" | "function";

export interface ColorMatch {
  /** UTF-16 offsets in the line. */
  from: number;
  to: number;
  text: string;
  format: ColorFormat;
  /** A hex literal whose reader (a language or an Android call) takes alpha first, including when adding alpha to an opaque color. */
  argb?: boolean;
}

/** Style sheet languages: named colors and unquoted hex values are colors there. */
export const STYLE_SHEETS = new Set(["css", "scss", "sass", "less", "stylus", "postcss"]);
/** Markup that embeds style sheets (`<style>`, `style="…"`): unquoted hex values and names too. */
const MARKUP = new Set(["html", "jinja-html", "gohtml", "vue", "svelte", "astro", "xml", "xhtml"]);
export const isMarkupLanguage = (language: string): boolean => MARKUP.has(language);
/** Languages whose hex colors put the alpha first: `#AARRGGBB` / `#ARGB` (XAML). */
const ALPHA_FIRST = new Set(["axaml"]);
/** Languages Android apps are written in: a string there is alpha-first when {@link isAndroidColor}. */
const ANDROID = new Set(["java", "kotlin"]);

/**
 * Whether the string literal around `from..to` is read by Android as `#AARRGGBB`: the argument of
 * `Color.parseColor("…")`, or the receiver of androidx.core's `"…".toColorInt()`. Any name ending in
 * `Color` counts: next to Compose's `Color`, Android's is imported under an alias (`AndroidColor`).
 */
function isAndroidColor(line: string, from: number, to: number): boolean {
  return (
    /\b\w*Color\s*\.\s*parseColor\s*\(\s*"$/.test(line.slice(0, from)) ||
    /^"\s*\.\s*toColorInt\s*\(/.test(line.slice(to))
  );
}

/** `text` with zeros for `none`, in the unit of the other channels: older engines reject a mix of the two. */
function zeroed(text: string, format: "rgb" | "hsl"): string {
  const channels = text.split("/")[0]!;
  if (format === "rgb") return text.replace(/none/gi, channels.includes("%") ? "0%" : "0");
  const plain = /\s[-+.\d]+(?:e[-+]?\d+)?(?=\s|\)|$)/i.test(channels.replace(/\(\s*\S+/, ""));
  return text.replace(/\(\s*none/i, "(0").replace(/none/gi, plain ? "0" : "0%");
}

/**
 * The literal as CSS reads it: an alpha-first hex with its alpha moved to the end, `none` in rgb()
 * and hsl() as the zero it stands for (WebKit's computed color would keep the `none`).
 */
export function cssColor(color: ColorMatch): string {
  if (color.format === "rgb" || color.format === "hsl") return zeroed(color.text, color.format);
  if (color.format === "int")
    return `#${(Number.parseInt(color.text.slice(2), 16) & 0xffffff).toString(16).padStart(6, "0")}`;
  if (!color.argb || (color.text.length !== 5 && color.text.length !== 9)) return color.text;
  const digits = color.text.slice(1);
  const alpha = digits.length === 8 ? 2 : 1;
  return `#${digits.slice(alpha)}${digits.slice(0, alpha)}`;
}
/** Prose: `#123` is an issue, `#fab` a heading or a tag. */
const PROSE = new Set(["markdown", "mdx", "plaintext", "text", "restructuredtext", "asciidoc", "git-commit"]);

const HEX = String.raw`#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])`;
const NUMBER = String.raw`[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?`;
const ANGLE = String.raw`(?:deg|grad|rad|turn)`;
/** A component left out (`oklch(70% 0 none)`): CSS Color 4 reads it as zero. */
const NONE = "none";
const FUNCTION = String.raw`\b(?:rgba?\(\s*(?:${NUMBER}%?|${NONE})|hsla?\(\s*(?:${NUMBER}${ANGLE}?|${NONE}))(?:\s*[,\s]\s*(?:${NUMBER}%?|${NONE})){2}(?:\s*[,/]\s*(?:${NUMBER}%?|${NONE}))?\s*\)`;
/** Modern color syntaxes: `oklch()` and friends keep the three-component shape; `color()` needs a color space (or custom property) id and `color-mix()` the `in` keyword, so plain `color(…)` calls don't match. */
const MODERN_FUNCTION = String.raw`\b(?:oklch|oklab|lch|lab|hwb)\(\s*(?:${NUMBER}(?:${ANGLE}|%)?|${NONE})(?:\s*[,\s]\s*(?:${NUMBER}(?:%|${ANGLE})?|${NONE})){2}(?:\s*[,/]\s*(?:${NUMBER}%?|${NONE}))?\s*\)`;
const SPACES = String.raw`(?:srgb(?:-linear)?|display-p3|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d(?:50|65))?|--[\w-]+)`;
const COLOR_FUNCTION = String.raw`\bcolor\(\s*${SPACES}\b[^()]*\)`;
const MIX_FUNCTION = String.raw`\bcolor-mix\(\s*in\b(?:[^()]|\([^()]*\))*\)`;
// No lookbehind (WebKit before 16.4 can't parse it): a name's preceding character is checked in code.
const COLOR_RE = new RegExp(
  `${FUNCTION}|${MODERN_FUNCTION}|${COLOR_FUNCTION}|${MIX_FUNCTION}|${HEX}|[a-zA-Z]{3,20}(?![\\w(-])`,
  "gi",
);
/** Before a name, these make it part of a selector, variable or longer word (`.red`, `$white`, `off-white`). */
const NAME_PREFIX = /[\w.#$@-]/;

/** java.awt.Color's (and ColorUIResource's) `int rgb` constructor, the literal as its whole argument list. */
const JAVA_INT =
  /\bnew\s+(?:(?:java\.awt|javax\.swing\.plaf)\.)?(?:Color|ColorUIResource)\s*\(\s*(0[xX][0-9a-fA-F]{1,8})\s*\)/g;

/**
 * Whether `line` before `from` reads `property: value…` (`/:\s*(?:\S+\s+)*$/`) within one
 * declaration: a `;`, `{` or `}` after the colon starts the next one, whose property name is no value
 * (`color: var(--a); background: …` must not read `background` as WebKit's system color). Only the
 * text after the last colon is tested: a line of markup has many words, and testing the whole prefix
 * for each was quadratic.
 */
function afterPropertyColon(line: string, from: number): boolean {
  const colon = line.lastIndexOf(":", from - 1);
  if (colon < 0) return false;
  const value = line.slice(colon + 1, from);
  return !/[;{}]/.test(value) && (/^\s*(?:\S+\s+)*$/.test(value) || atColorArgument(value));
}

/** CSS functions with color arguments, and Sass's `rgba(black, 0.5)`: not `url(red.png)`, `:is(mark)` or a design token's `palette(red)`. */
const TAKES_COLORS =
  /(?:^|[\s,()/])(?:(?:-\w+-)?(?:repeating-)?(?:linear|radial|conic)-gradient|drop-shadow|light-dark|contrast-color|var|rgba)$/i;

/** Whether `value` ends right after the `(` or a `,` of a call that takes colors: `linear-gradient(`, `linear-gradient(red,`. */
function atColorArgument(value: string): boolean {
  if (!/[(,]$/.test(value)) return false;
  let closed = 0;
  for (let i = value.length - 1; i >= 0; i--) {
    if (value[i] === ")") closed++;
    else if (value[i] === "(" && closed-- === 0) return TAKES_COLORS.test(value.slice(0, i));
  }
  return false;
}

/** Global keywords and words that are valid colors but say nothing about one. */
const NOT_COLORS = new Set(["inherit", "initial", "unset", "revert", "currentcolor", "transparent"]);

/**
 * The colors on `line` of a document in `language`. Outside style sheets and markup, only quoted hex
 * values (`"#1b766c"`) and color functions count: `#add` may be a comment, `#123` an issue.
 */
export function findColors(line: string, language: string, isColorName: (word: string) => boolean): ColorMatch[] {
  if (PROSE.has(language)) return [];
  const sheet = STYLE_SHEETS.has(language);
  const looseHex = sheet || MARKUP.has(language);
  const out: ColorMatch[] = [];
  for (const m of line.matchAll(COLOR_RE)) {
    const text = m[0];
    const from = m.index;
    const format: ColorFormat = text.startsWith("#")
      ? "hex"
      : text.includes("(")
        ? /^(?:rgba?|hsla?)\(/i.test(text)
          ? /^r/i.test(text)
            ? "rgb"
            : "hsl"
          : "function"
        : "name";
    if (format === "name") {
      // A property value (`color: red`), not a property, selector or at-rule.
      if (
        !looseHex ||
        (from > 0 && NAME_PREFIX.test(line[from - 1]!)) ||
        NOT_COLORS.has(text.toLowerCase()) ||
        !afterPropertyColon(line, from)
      )
        continue;
      if (!isColorName(text)) continue;
    } else if (/^(?!color-mix).*none/i.test(text) && text.includes(",")) {
      // `none` belongs to the syntax without commas; with them the browser rejects the color.
      continue;
    } else if (format === "hex" && !looseHex && !/["'`]$/.test(line.slice(0, from))) continue;
    const argb =
      format === "hex" &&
      (ALPHA_FIRST.has(language) || (ANDROID.has(language) && isAndroidColor(line, from, from + text.length)));
    out.push(
      argb ? { from, to: from + text.length, text, format, argb } : { from, to: from + text.length, text, format },
    );
  }
  if (language === "java") {
    for (const m of line.matchAll(JAVA_INT)) {
      const text = m[1]!;
      const from = m.index + m[0].lastIndexOf(text);
      out.push({ from, to: from + text.length, text, format: "int" });
    }
    out.sort((a, b) => a.from - b.from);
  }
  return out;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round = (v: number, digits = 2) => String(Number(v.toFixed(digits)));

/** Components of the browser's computed color (`rgb(1, 2, 3)` / `rgba(1, 2, 3, 0.5)`), null for other spaces. */
export function parseComputed(color: string): Rgba | null {
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(color.trim());
  if (!m) return null;
  const a = m[4] === undefined ? 1 : m[4].endsWith("%") ? Number.parseFloat(m[4]) / 100 : Number(m[4]);
  return [Number(m[1]), Number(m[2]), Number(m[3]), a];
}

function toHsl([r, g, b]: Rgba): [number, number, number] {
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l * 100];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [(h * 60 + 360) % 360, s * 100, l * 100];
}

/**
 * `rgba` written in the original's format: hex keeps its case and whether it had alpha, a function
 * keeps its name and separators; a named color becomes hex.
 */
export function formatColor(rgba: Rgba, original: ColorMatch): string {
  if (original.format === "int") {
    // Color(int) has no alpha and reads only the low 24 bits; digits above them stay as written.
    const digits = toHex6(rgba).slice(1);
    const head = original.text.slice(0, Math.max(2, original.text.length - 6));
    return head + (/[A-F]/.test(original.text.slice(2)) ? digits.toUpperCase() : digits);
  }
  const alpha = rgba[3];
  const hasAlpha = alpha < 1;
  if (original.format === "hex" || original.format === "name") {
    const short = original.text.length === 4 || original.text.length === 5;
    const hadAlpha = original.format === "hex" && (original.text.length === 5 || original.text.length === 9);
    const a = hadAlpha || hasAlpha ? hex2(alpha * 255) : "";
    let hex = original.argb ? `#${a}${toHex6(rgba).slice(1)}` : toHex6(rgba) + a;
    // `#abc` stays short when the new color has a short form.
    if (short && /^#(?:([0-9a-f])\1)+$/.test(hex)) hex = `#${hex.slice(1).replace(/(.)\1/g, "$1")}`;
    return /[A-F]/.test(original.text) ? hex.toUpperCase() : hex;
  }
  const name = /^\w+/.exec(original.text)![0];
  const commas = original.text.includes(",");
  // The original's fourth component is its alpha.
  const withAlpha = hasAlpha || (original.text.match(new RegExp(`${NUMBER}|${NONE}`, "gi"))?.length ?? 0) > 3;
  const parts =
    original.format === "rgb"
      ? rgba.slice(0, 3).map((v) => String(Math.round(clamp(v, 0, 255))))
      : toHsl(rgba).map((v, i) => (i === 0 ? `${Number(round(v, 2)) % 360}` : `${round(v, 1)}%`));
  // Three decimals keep every 8-bit alpha from the picker's hex field distinct.
  const a = round(alpha, 3);
  if (commas) return `${name}(${parts.join(", ")}${withAlpha ? `, ${a}` : ""})`;
  return `${name}(${parts.join(" ")}${withAlpha ? ` / ${a}` : ""})`;
}

function hslToRgb([h, s, l]: readonly number[]): number[] {
  const a = (s! / 100) * Math.min(l! / 100, 1 - l! / 100);
  return [0, 8, 4].map((n) => {
    const k = (n + h! / 30) % 12;
    return (l! / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
  });
}

/** Hue, saturation and lightness with the fewest decimals that still read back as the same color. */
function shortHsl(rgba: Rgba): number[] {
  const exact = toHsl(rgba);
  for (let digits = 0; ; digits++) {
    const hsl = exact.map((v) => Number(v.toFixed(digits)));
    // Clear of .5, which readers round either way.
    if (digits === 3 || hslToRgb(hsl).every((v, i) => Math.abs(v - rgba[i]!) < 0.49))
      return [hsl[0]! % 360, hsl[1]!, hsl[2]!];
  }
}

/** The formats a color can be converted to. */
export const CONVERSIONS = ["hex", "rgb", "hsl"] as const;

/**
 * `rgba` written as `to`. A function keeps the original's separators; from a hex value or a name it
 * gets commas, which every preprocessor reads.
 */
export function convertColor(rgba: Rgba, to: (typeof CONVERSIONS)[number], original: ColorMatch): string {
  const alpha = rgba[3];
  if (to === "hex") return toHex6(rgba) + (alpha < 1 ? hex2(alpha * 255) : "");
  const rgb: Rgba = [Math.round(rgba[0]), Math.round(rgba[1]), Math.round(rgba[2]), alpha];
  const parts = to === "rgb" ? rgb.slice(0, 3) : shortHsl(rgb).map((v, i) => (i ? `${v}%` : v));
  if (original.text.includes("(") && !original.text.includes(","))
    return `${to}(${parts.join(" ")}${alpha < 1 ? ` / ${alpha}` : ""})`;
  return alpha < 1 ? `${to}a(${parts.join(", ")}, ${alpha})` : `${to}(${parts.join(", ")})`;
}
