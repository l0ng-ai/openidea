import { describe, expect, it } from "vitest";
import { cssColor, findColors, formatColor, fromHex, parseComputed, toHex6, toHex8, type ColorMatch } from "./colors";

const NAMES = new Set(["red", "rebeccapurple", "white"]);
const isName = (w: string) => NAMES.has(w.toLowerCase());
const texts = (line: string, language: string) => findColors(line, language, isName).map((c) => c.text);

describe("findColors", () => {
  it("recognizes CSS color functions regardless of case and preserves the spelling when edited", () => {
    const line = "color: RGB(255, 0, 0); background: HsL(120deg 100% 50%);";
    const colors = findColors(line, "css", isName);
    expect(colors.map((c) => c.format)).toEqual(["rgb", "hsl"]);
    expect(formatColor([0, 0, 255, 1], colors[0]!)).toBe("RGB(0, 0, 255)");
    expect(formatColor([0, 0, 255, 1], colors[1]!)).toBe("HsL(240 100% 50%)");
  });

  it("keeps enough hue precision for a picked color to read back (#16124)", () => {
    const hsl = findColors("color: hsl(0 100% 50%);", "css", isName)[0]!;
    expect(formatColor([255, 0, 1, 1], hsl)).toBe("hsl(359.76 100% 50%)");
    const commas = findColors("color: hsl(0, 100%, 50%);", "css", isName)[0]!;
    expect(formatColor([255, 0, 0, 1], commas)).toBe("hsl(0, 100%, 50%)");
  });

  it("accepts hue angles in turns, radians and gradians", () => {
    const hsl = ["hsl(.5turn 100% 50%)", "hsla(3.14rad, 100%, 50%, .5)", "hsl(200grad 100% 50%)"];
    expect(texts(hsl.join("; "), "css")).toEqual(hsl);
    expect(texts("color: hsl(1foo 20% 30%); background: rgb(1turn 2 3)", "css")).toEqual([]);
  });

  it("accepts angle units in modern hue positions", () => {
    const colors = ["hwb(.5turn 0% 0%)", "lch(50% 30 2rad)", "oklch(60% .1 100grad)"];
    expect(texts(colors.join("; "), "css")).toEqual(colors);
  });

  it("accepts none for a missing component", () => {
    const colors = [
      "oklch(0.7 0 none)",
      "oklab(NONE none 0.1 / none)",
      "lch(50% 0 none/.5)",
      "lab(none 40 59.5)",
      "hwb(none 30% 40%)",
      "rgb(none 128 0)",
      "rgb(255 none 0 / none)",
      "hsl(none 0% 50%)",
      "hsla(120deg none 50% / 0.5)",
      "color-mix(in oklch, oklch(0.7 0 none), red)",
    ];
    for (const color of colors) expect(texts(`  color: ${color};`, "css")).toEqual([color]);
    // Not with commas, a unit or as part of a word.
    for (const invalid of [
      "rgb(none, 0, 0)",
      "rgb(0 0 0, none)",
      "hsl(120, none, 50%)",
      "oklch(0.7, 0, none)",
      "oklch(0.7 0 none%)",
      "oklch(0.7 0 nonedeg)",
      "rgb(0 0none 0)",
      "rgb(none)",
    ])
      expect(texts(`  color: ${invalid};`, "css"), invalid).toEqual([]);
  });

  it("reads none in rgb() and hsl() as zero", () => {
    const read = (text: string) => cssColor(findColors(`color: ${text}`, "css", isName)[0]!);
    expect(read("rgb(none 128 none / none)")).toBe("rgb(0 128 0 / 0)");
    expect(read("hsl( none None 50%)")).toBe("hsl(0 0% 50%)");
    expect(read("hsl(120 none 50% / none)")).toBe("hsl(120 0% 50% / 0%)");
    // In the unit of the other channels, not the alpha's.
    expect(read("rgb(none 50% 50%)")).toBe("rgb(0% 50% 50%)");
    expect(read("rgb(none 128 0 / 50%)")).toBe("rgb(0 128 0 / 50%)");
    expect(read("hsl(120 none 50)")).toBe("hsl(120 0 50)");
    expect(read("hsl(120 none none)")).toBe("hsl(120 0% 0%)");
    expect(read("rgb(1 2 3)")).toBe("rgb(1 2 3)");
    expect(read("oklch(0.7 0 none)")).toBe("oklch(0.7 0 none)");
  });

  it("finds every format in style sheets", () => {
    expect(texts("  background-color: #1b766c;", "css")).toEqual(["#1b766c"]);
    expect(texts("  border: 1px solid #FFF8;", "scss")).toEqual(["#FFF8"]);
    expect(texts("  color: rgba(0, 0, 0, .5); fill: hsl(210deg 40% 50% / 0.3);", "css")).toEqual([
      "rgba(0, 0, 0, .5)",
      "hsl(210deg 40% 50% / 0.3)",
    ]);
    expect(texts("  color: red; outline: 2px solid RebeccaPurple;", "less")).toEqual(["red", "RebeccaPurple"]);
    expect(findColors("a { color: #abc }", "css", isName)[0]).toMatchObject({ from: 11, to: 15, format: "hex" });
  });

  it("skips names that are no property value, keywords and non-colors", () => {
    expect(texts(".red, #main { white-space: nowrap; color: inherit }", "css")).toEqual([]);
    expect(texts("@media screen { }", "css")).toEqual([]);
    expect(texts("  color: $white; background: var(--off-white) off-white;", "scss")).toEqual([]);
    expect(texts("  color: #12345;", "css")).toEqual([]);
    // A property name after an earlier declaration on the line (WebKit takes `background` as a system color).
    expect(texts(".one { color: var(--brand); white: 0; }", "css")).toEqual([]);
    expect(texts('<p style="color: var(--a); white: 0">', "html")).toEqual([]);
    expect(texts("a:hover { white: 0 }", "css")).toEqual([]);
    expect(texts(".one { color: var(--brand); border: 1px solid white; }", "css")).toEqual(["white"]);
  });

  it("finds a name that is a function's first argument or follows a comma without a space", () => {
    const found = (value: string) => texts(`  background: ${value};`, "css");
    expect(found("linear-gradient(red, white)")).toEqual(["red", "white"]);
    expect(found("linear-gradient(90deg,red,white 50%,RebeccaPurple)")).toEqual(["red", "white", "RebeccaPurple"]);
    expect(found("url(a.png), -webkit-repeating-radial-gradient(red, white)")).toEqual(["red", "white"]);
    expect(found("linear-gradient(calc(1turn / 3),var(--a,red),white)")).toEqual(["red", "white"]);
    expect(texts("a{filter:drop-shadow(red 0 0 2px);color:light-dark(white,red)}", "css")).toEqual([
      "red",
      "white",
      "red",
    ]);
    expect(texts("a{filter:blur(2px)drop-shadow(red 0 0 2px);background:0/var(--a,white)}", "css")).toEqual([
      "red",
      "white",
    ]);
    expect(texts("  color: rgba(white, 0.5);", "scss")).toEqual(["white"]);
    expect(texts('<p style="background:linear-gradient(red,white)">', "html")).toEqual(["red", "white"]);
    expect(findColors("a{background:linear-gradient(red,white)}", "css", isName)[0]).toMatchObject({
      from: 29,
      to: 32,
      format: "name",
    });
  });

  it("takes no name from arguments that are no colors", () => {
    expect(texts("  background: url(red.png) no-repeat, url(white);", "css")).toEqual([]);
    expect(texts("li:is(red,white):not(red) { margin: 0 }", "css")).toEqual([]);
    expect(texts("  color: palette(red); fill: my-var(red); transition: all,white;", "scss")).toEqual([]);
    expect(texts("  background: linear-gradient(var(--red), $white); width: calc(1px),red", "scss")).toEqual([]);
    expect(texts('<a :class="var(red)" href="https://example.com/a,red">', "vue")).toEqual([]);
  });

  it("takes only quoted hex values in code, and no names", () => {
    expect(texts(`const accent = "#1b766c"; // see #123 and #add`, "typescript")).toEqual(["#1b766c"]);
    expect(texts("color = 'rgb(255, 0, 0)'  # red", "python")).toEqual(["rgb(255, 0, 0)"]);
    expect(texts('<div style="color: #fff">', "html")).toEqual(["#fff"]);
  });

  it("reads XAML's alpha-first hex (#AARRGGBB, #ARGB) as CSS colors", () => {
    const [wide, short, opaque] = findColors(
      '<Window Background="#FF2B5797" Fill="#8F00" Stroke="#1b766c"/>',
      "axaml",
      isName,
    );
    expect([wide!.argb, short!.argb, opaque!.argb]).toEqual([true, true, true]);
    expect([cssColor(wide!), cssColor(short!), cssColor(opaque!)]).toEqual(["#2B5797FF", "#F008", "#1b766c"]);
    // Elsewhere an eight-digit hex is CSS's #RRGGBBAA.
    const [css] = findColors('const c = "#FF2B5797";', "typescript", isName);
    expect([css!.argb, cssColor(css!)]).toEqual([undefined, "#FF2B5797"]);
  });

  it.each([
    ["kotlin", 'val c = Color.parseColor("#80FF0000")'],
    ["java", 'int c = android.graphics.Color.parseColor( "#80FF0000" );'],
    ["kotlin", 'val c = Color(AndroidColor.parseColor("#80FF0000"))'],
    ["kotlin", 'val c = "#80FF0000".toColorInt()'],
  ])("reads and writes the hex Android parses alpha first (%s: %s)", (language, line) => {
    const [color] = findColors(line, language, isName);
    expect(cssColor(color!)).toBe("#FF000080");
    expect(formatColor([0, 0, 255, 0.5], color!)).toBe("#800000FF");
  });

  it("puts a new alpha first in an opaque Android color", () => {
    const [color] = findColors('Color.parseColor("#ff0000")', "kotlin", isName);
    expect(cssColor(color!)).toBe("#ff0000");
    expect(formatColor([255, 0, 0, 0.5], color!)).toBe("#80ff0000");
  });

  it.each([
    ["kotlin", 'val c = "#80FF0000"'],
    ["java", 'Color c = Color.web("#80FF0000");'],
    ["kotlin", 'val c = theme.parseColor("#80FF0000")'],
    ["kotlin", 'pick(Color.parseColor(name), "#80FF0000")'],
    ["kotlin", 'pick("#80FF0000", name.toColorInt())'],
    ["typescript", 'Color.parseColor("#80FF0000")'],
  ])("keeps CSS's alpha-last hex elsewhere (%s: %s)", (language, line) => {
    const [color] = findColors(line, language, isName);
    expect(color!.argb).toBeUndefined();
    expect(cssColor(color!)).toBe("#80FF0000");
  });

  it("tells an Android color from another color on the same line", () => {
    const colors = findColors('mix("#80FF0000", Color.parseColor("#80FF0000"))', "kotlin", isName);
    expect(colors.map(cssColor)).toEqual(["#80FF0000", "#FF000080"]);
  });

  it("reads java.awt.Color's int constructor as RGB", () => {
    const [color, ui, sevenDigits] = findColors(
      "c = new Color(0xFF00FF); d = new javax.swing.plaf.ColorUIResource( 0x0be881 ); e = new ColorUIResource(0xfffbe7c);",
      "java",
      isName,
    );
    expect([color, ui, sevenDigits].map((c) => c && [c.text, c.format, cssColor(c)])).toEqual([
      ["0xFF00FF", "int", "#ff00ff"],
      ["0x0be881", "int", "#0be881"],
      // Color(int) reads the low 24 bits.
      ["0xfffbe7c", "int", "#ffbe7c"],
    ]);
    expect(texts('new Color(0x112233); // "#fff"', "java")).toEqual(["0x112233", "#fff"]);
    // Other overloads, other literals and other classes or languages are not this constructor.
    expect(
      texts(
        "new Color(0x10, 0x20, 0x30); new Color(0x80ff0000, true); new Color(0xFF_00_FF); new Color(0xFFL); new Font(0x10); int x = 0xFF00FF; new com.badlogic.gdx.graphics.Color(0x00ff00ff);",
        "java",
      ),
    ).toEqual([]);
    expect(texts("val c = Color(0xFF00FF); new Color(0xFF00FF)", "kotlin")).toEqual([]);
  });

  it("leaves prose alone", () => {
    expect(texts("Fixed in #123, color `#fff`", "markdown")).toEqual([]);
  });

  it("detects modern color function syntaxes as non-editable swatches", () => {
    expect(texts("  color: oklch(0.7 0.1 200);", "css")).toEqual(["oklch(0.7 0.1 200)"]);
    expect(texts("  color: oklch(70%, 0.1, 200);", "css")).toEqual(["oklch(70%, 0.1, 200)"]);
    expect(texts("  color: oklab(0.5 0.1 0.2 / 0.5);", "css")).toEqual(["oklab(0.5 0.1 0.2 / 0.5)"]);
    expect(texts("  color: lch(52.2% 72.2 50);", "css")).toEqual(["lch(52.2% 72.2 50)"]);
    expect(texts("  color: lab(52.2% 40.1 59.5);", "css")).toEqual(["lab(52.2% 40.1 59.5)"]);
    expect(texts("  color: hwb(120deg 30% 40%);", "css")).toEqual(["hwb(120deg 30% 40%)"]);
    expect(texts("  background: color(srgb 1 0 0);", "css")).toEqual(["color(srgb 1 0 0)"]);
    expect(texts("  background: color(--accent 1 0 0);", "css")).toEqual(["color(--accent 1 0 0)"]);
    expect(texts("  color: color-mix(in srgb, red 50%, blue);", "css")).toEqual(["color-mix(in srgb, red 50%, blue)"]);
    expect(texts("  color: color-mix(in oklab, var(--a) 70%, white);", "scss")).toEqual([
      "color-mix(in oklab, var(--a) 70%, white)",
    ]);
    expect(findColors("  color: oklch(0.7 0.1 200);", "css", isName)[0]).toMatchObject({ format: "function" });
    // No plain `color(` calls, no malformed values, no `color-mix` without `in`:
    expect(texts("const c = color(x);", "typescript")).toEqual([]);
    expect(texts("  color: oklch(garbage);", "css")).toEqual([]);
    expect(texts("  color: color();", "css")).toEqual([]);
    expect(texts("  color: color-mix(red, blue);", "css")).toEqual([]);
  });
});

describe("formatColor", () => {
  const match = (text: string, format: ColorMatch["format"]): ColorMatch => ({
    from: 0,
    to: text.length,
    text,
    format,
  });

  it("keeps hex case, length and alpha", () => {
    expect(formatColor([255, 0, 0, 1], match("#abc", "hex"))).toBe("#f00");
    expect(formatColor([18, 52, 86, 1], match("#ABC", "hex"))).toBe("#123456");
    expect(formatColor([18, 52, 86, 1], match("#1B766C", "hex"))).toBe("#123456".toUpperCase());
    expect(formatColor([18, 52, 86, 0.5], match("#1b766c80", "hex"))).toBe("#12345680");
    expect(formatColor([18, 52, 86, 1], match("red", "name"))).toBe("#123456");
  });

  it("adds alpha in the language's hex order when the original is opaque", () => {
    for (const input of ["#112233", "#123"]) {
      for (const [language, expected] of [
        ["axaml", "#80112233"],
        ["css", "#11223380"],
      ] as const) {
        const [original] = findColors('Fill="' + input + '"', language, isName);
        expect(cssColor(original!)).toBe(input);
        const written = formatColor([17, 34, 51, 0.5], original!);
        expect(written).toBe(expected);
        const [reopened] = findColors('Fill="' + written + '"', language, isName);
        expect(cssColor(reopened!)).toBe("#11223380");
      }
    }
  });

  it("writes an alpha-first hex back with the alpha first", () => {
    const argb = (text: string): ColorMatch => ({ ...match(text, "hex"), argb: true });
    expect(formatColor([18, 52, 86, 1], argb("#FF2B5797"))).toBe("#FF123456");
    expect(formatColor([18, 52, 86, 0.5], argb("#ff2b5797"))).toBe("#80123456");
    expect(formatColor([255, 0, 0, 0.6], argb("#8F00"))).toBe("#9F00");
  });

  it("writes a Java int color back as 0x hex in its case, dropping alpha", () => {
    expect(formatColor([18, 52, 86, 1], match("0xFF00FF", "int"))).toBe("0x123456");
    expect(formatColor([171, 205, 239, 1], match("0XFF00FF", "int"))).toBe("0XABCDEF");
    expect(formatColor([171, 205, 239, 0.5], match("0xff00ff", "int"))).toBe("0xabcdef");
    // Digits above the low 24 bits are not read by Color(int) and stay as written.
    expect(formatColor([18, 52, 86, 1], match("0xfffbe7c", "int"))).toBe("0xf123456");
  });

  it("preserves the picker's alpha byte when writing CSS functions", () => {
    const rgb = match("rgba(0, 0, 0, 1)", "rgb");
    const hsl = match("hsl(0 0% 0%)", "hsl");
    expect(formatColor(fromHex("#ff000001")!, rgb)).toBe("rgba(255, 0, 0, 0.004)");
    expect(formatColor(fromHex("#ff0000fe")!, hsl)).toBe("hsl(0 100% 50% / 0.996)");
  });

  it("keeps a function's name and separators", () => {
    expect(formatColor([1, 2, 3, 1], match("rgb(0, 0, 0)", "rgb"))).toBe("rgb(1, 2, 3)");
    expect(formatColor([1, 2, 3, 0.5], match("rgba(0, 0, 0, .5)", "rgb"))).toBe("rgba(1, 2, 3, 0.5)");
    expect(formatColor([1, 2, 3, 1], match("rgb(0 0 0 / 50%)", "rgb"))).toBe("rgb(1 2 3 / 1)");
    expect(formatColor([255, 0, 0, 1], match("hsl(0, 0%, 0%)", "hsl"))).toBe("hsl(0, 100%, 50%)");
    expect(formatColor([1, 2, 3, 1], match("rgb(none 0 0)", "rgb"))).toBe("rgb(1 2 3)");
    expect(formatColor([1, 2, 3, 1], match("rgb(none 0 0 / 50%)", "rgb"))).toBe("rgb(1 2 3 / 1)");
  });
});

describe("conversions", () => {
  it("round-trips opaque and alpha hex and reads computed colors", () => {
    expect(toHex6([27, 118, 108, 1])).toBe("#1b766c");
    expect(toHex8([27, 118, 108, 0.5])).toBe("#1b766c80");
    expect(fromHex("#1b766c")).toEqual([27, 118, 108, 1]);
    expect(fromHex("1B766C80")).toEqual([27, 118, 108, 128 / 255]);
    expect(fromHex("#1b766c8")).toBeNull();
    expect(fromHex("#gg766c80")).toBeNull();
    expect(parseComputed("rgb(27, 118, 108)")).toEqual([27, 118, 108, 1]);
    expect(parseComputed("rgba(0, 0, 0, 0.25)")).toEqual([0, 0, 0, 0.25]);
    expect(parseComputed("color(display-p3 1 0 0)")).toBeNull();
  });
});
