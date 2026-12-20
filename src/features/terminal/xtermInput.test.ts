// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const css = (file: string) => readFileSync(resolve(import.meta.dirname, file), "utf8");

it("hides xterm's DOM cell-measure span, drawn over the first row otherwise", () => {
  const rule = /\.xterm-char-measure-element\s*\{([^}]*)\}/.exec(css("xtermInput.css"))?.[1] ?? "";
  expect(rule).toMatch(/visibility:\s*hidden/);
  expect(rule).toMatch(/position:\s*absolute/);
});
