// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

/**
 * The shown kept text editor (a keep-alive kind such as Markdown) must not sit in
 * a transformed ancestor: a transform (or `will-change: transform`) makes that
 * ancestor the containing block for the background image's
 * `background-attachment: fixed`, re-anchoring the image to the pane instead of
 * the window — the image then draws repeated and offset (#10680). Only the hidden
 * page (`keptHidden`) may be transformed; it is moved offscreen anyway.
 */
const css = readFileSync(resolve(import.meta.dirname, "EditorArea.module.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

it("keeps the shown kept text wrapper untransformed for fixed background anchoring", () => {
  const keptText = css.match(/\.keptText\s*{([^}]*)}/)?.[1] ?? "";
  expect(keptText).not.toMatch(/transform|will-change/);
});

it("keeps the hidden kept text page transformed offscreen", () => {
  const keptHidden = css.match(/\.keptText\.keptHidden\s*{([^}]*)}/)?.[1] ?? "";
  expect(keptHidden).toContain("transform");
});
