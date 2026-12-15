import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// WebKitGTK paints a reinserted sticky gutter one frame late. Other platforms should
// keep CodeMirror's faster detached update when viewport overlap drops below 80%.
const patch = readFileSync(resolve(import.meta.dirname, "../../../../patches/@codemirror__view.patch"), "utf8");

const distSection = (file: string) => {
  const start = patch.indexOf(`diff --git a/dist/${file} b/dist/${file}`);
  const next = patch.indexOf("diff --git ", start + 1);
  return patch.slice(start, next < 0 ? patch.length : next);
};

describe("@codemirror/view gutter detach patch", () => {
  for (const file of ["index.js", "index.cjs"]) {
    it(`skips gutter detachment only on Linux in ${file}`, () => {
      const section = distSection(file);
      const detach = "vpOverlap < (vpB.to - vpB.from) * 0.8";
      expect(section).toContain(`-            this.syncGutters(${detach});`);
      expect(section).toContain(`+            this.syncGutters(browser.linux ? false : ${detach});`);
      expect(section).not.toContain("+            this.syncGutters(false);");
    });
  }
});
