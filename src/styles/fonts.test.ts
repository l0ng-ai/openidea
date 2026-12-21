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
