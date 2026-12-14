import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Guards our `@codemirror/view` patch (patches/@codemirror__view.patch): gutterView.update must never
// detach the sticky gutter when the viewport changes a lot. @codemirror/view 6.44.2 detaches and
// re-inserts it below 80% viewport overlap; WebKitGTK paints the re-inserted gutter one frame late,
// so a side-by-side diff flashes a blank right-pane gutter while scrolling. The frame-count check
// needs a WebKitGTK/X11 session, so this pins the deterministic part of the fix CI can see.
const patch = readFileSync(resolve(import.meta.dirname, "../../../../patches/@codemirror__view.patch"), "utf8");

const distSection = (file: string) => {
  const start = patch.indexOf(`diff --git a/dist/${file} b/dist/${file}`);
  const next = patch.indexOf("diff --git ", start + 1);
  return patch.slice(start, next < 0 ? patch.length : next);
};

describe("@codemirror/view gutter detach patch", () => {
  for (const file of ["index.js", "index.cjs"]) {
    it(`keeps ${file}'s gutter attached on every viewport update`, () => {
      const section = distSection(file);
      expect(section).toContain("-            this.syncGutters(vpOverlap < (vpB.to - vpB.from) * 0.8);");
      expect(section).toContain("+            this.syncGutters(false);");
      expect(section).not.toContain("+            this.syncGutters(vpOverlap");
    });
  }
});
