// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync(new URL("./fonts.css", import.meta.url), "utf8");

it.each(["Inter Variable", "JetBrains Mono Variable"])("covers Vietnamese text in %s", (family) => {
  const faces = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)]
    .map((match) => match[1]!)
    .filter((face) => face.includes(`font-family: "${family}"`));
  const ranges = faces.flatMap((face) => {
    const value = /unicode-range:\s*([^;]+);/.exec(face)?.[1] ?? "";
    return [...value.matchAll(/U\+([0-9A-F]+)(?:-([0-9A-F]+))?/gi)].map((range) => [
      Number.parseInt(range[1]!, 16),
      Number.parseInt(range[2] ?? range[1]!, 16),
    ]);
  });

  // Project paths aren't limited to the selected UI locale.
  const sample = "Tiếng Việt – Quyền truy cập – Đối tác – Hướng dẫn sử dụng – Ắ Ằ Ẳ Ẵ Ặ Ỹ ₫";
  // The subset declares the Vietnamese tone marks as well as precomposed letters.
  const missing = [...sample.normalize("NFC"), ..."\u0300\u0301\u0303\u0309\u0323"].filter((char) => {
    const code = char.codePointAt(0)!;
    return !ranges.some(([start, end]) => code >= start! && code <= end!);
  });
  expect(missing).toEqual([]);
});

it("covers the signs of Powerline prompts in the bundled mono font", () => {
  const face = [...css.matchAll(/@font-face\s*\{([^}]+)\}/g)].map((m) => m[1]!).find((f) => f.includes("U+E0B0-E0B3"));
  expect(face).toContain('font-family: "JetBrains Mono Variable"');
  const file = /url\("([^"]+)"\)/.exec(face!)![1]!;
  expect(
    readFileSync(new URL(file, import.meta.url))
      .subarray(0, 4)
      .toString(),
  ).toBe("wOF2");
});

it("names a CJK font for code on Windows, after one with monospaced Latin letters", () => {
  const tokens = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");
  const windows = /html\[data-os="windows"\]\s*\{([^}]+)\}/.exec(tokens)![1]!;
  const families = /--font-mono:([^;]+);/
    .exec(windows)![1]!
    .split(",")
    .map((name) => name.trim());
  expect(families.indexOf("Consolas")).toBeGreaterThan(-1);
  expect(families.indexOf('"Microsoft YaHei"')).toBeGreaterThan(families.indexOf("Consolas"));
  expect(families.at(-1)).toBe("monospace");
});
