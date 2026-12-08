// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("keeps application regexes parseable in pre-16.4 WebKit", () => {
  const root = resolve(import.meta.dirname, "../..");
  const offenders: string[] = [];
  for (const dir of ["src", "public"]) {
    for (const file of readdirSync(resolve(root, dir), { recursive: true, encoding: "utf8" })) {
      if (!/\.[cm]?[jt]sx?$/.test(file) || /\.test\.[jt]sx?$/.test(file)) continue;
      const source = readFileSync(resolve(root, dir, file), "utf8");
      if (source.includes("(?<" + "=") || source.includes("(?<" + "!")) offenders.push(`${dir}/${file}`);
    }
  }
  expect(offenders).toEqual([]);
});

it("keeps custom highlight styles pane-scoped and registration in the shared registry", () => {
  const src = resolve(import.meta.dirname, "..");
  const offenders: string[] = [];
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" })) {
    if (file.endsWith(".css")) {
      const css = readFileSync(resolve(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      if (/(?:^|[{},])\s*(?:\*\s*)?::highlight\(/.test(css)) offenders.push(file);
    } else if (
      /\.tsx?$/.test(file) &&
      !/\.test\.tsx?$/.test(file) &&
      resolve(src, file) !== resolve(src, "ui/paneHighlights.ts")
    ) {
      const code = readFileSync(resolve(src, file), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
      if (/\bCSS\s*\??\.\s*highlights\b/.test(code)) offenders.push(file);
    }
  }
  expect(offenders).toEqual([]);
});
