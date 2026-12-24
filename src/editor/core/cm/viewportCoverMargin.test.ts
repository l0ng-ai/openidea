import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Guards our `@codemirror/view` patch (patches/@codemirror__view.patch): viewportIsAppropriate must
// keep the rendered range covered well past the largest single wheel step. Upstream's 10 px
// MinCoverMargin only matches the smallest steps, so a larger step after a smaller one lands past
// the rendered lines and the uncovered strip paints blank for one frame — in a diff that strip
// cuts through the change tint. The frame-level check needs a wheel session, so this pins the
// deterministic part of the fix CI can see.
const patch = readFileSync(resolve(import.meta.dirname, "../../../../patches/@codemirror__view.patch"), "utf8");

const distSection = (file: string) => {
  const start = patch.indexOf(`diff --git a/dist/${file} b/dist/${file}`);
  const next = patch.indexOf("diff --git ", start + 1);
  return patch.slice(start, next < 0 ? patch.length : next);
};

describe("@codemirror/view viewport cover margin patch", () => {
  for (const file of ["index.js", "index.cjs"]) {
    it(`limits smaller batches to steady macOS WebKit scrolling in ${file}`, () => {
      const section = distSection(file);
      expect(section).toContain("browser.mac && browser.safari && !browser.ios && !this.scrollTarget");
      expect(section).toContain("dTop == dBottom && step > 0 && step <= 150");
      expect(section).toContain("compact ? Math.max(390, 2 * (150 + step)) : 1000");
    });

    it(`keeps ${file}'s cover margin above the largest wheel step`, () => {
      const section = distSection(file);
      expect(section.match(/^\+.*Math\.max\(150 \/\* VP\.MinCoverMargin \*\//gm)?.length ?? 0).toBe(2);
      expect(section.match(/^-.*Math\.max\(10 \/\* VP\.MinCoverMargin \*\//gm)?.length ?? 0).toBe(2);
      expect(section).toContain("Math.min(bias, 250 /* VP.MaxCoverMargin */)");
    });
  }
});
