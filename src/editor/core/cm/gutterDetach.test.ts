import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// WebKitGTK paints a reinserted sticky gutter one frame late. On macOS WebKit,
// keep overlapping rows attached while scrolling. Preserve the 80% rule elsewhere.
const patch = readFileSync(resolve(import.meta.dirname, "../../../../patches/@codemirror__view.patch"), "utf8");

const distSection = (file: string) => {
  const start = patch.indexOf(`diff --git a/dist/${file} b/dist/${file}`);
  const next = patch.indexOf("diff --git ", start + 1);
  return patch.slice(start, next < 0 ? patch.length : next);
};

describe("@codemirror/view gutter detach patch", () => {
  for (const file of ["index.js", "index.cjs"]) {
    it(`skips gutter detachment on Linux and when reusing macOS WebKit rows in ${file}`, () => {
      const section = distSection(file);
      const detach = "vpOverlap < (vpB.to - vpB.from) * 0.8";
      expect(section).toContain(`-            this.syncGutters(${detach});`);
      expect(section).toContain(
        "let reuse = browser.mac && browser.safari && !browser.ios && !update.docChanged && vpOverlap > 0 && vpA.from != vpB.from;",
      );
      expect(section).toContain(`+            this.syncGutters(!reuse && !browser.linux && ${detach}, reuse);`);
      expect(section).not.toContain("+            this.syncGutters(false);");
    });
  }
});
