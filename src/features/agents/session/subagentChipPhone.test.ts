// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "../Session.module.css"), "utf8");
const phone = css.slice(css.lastIndexOf(':global(:root[data-form-factor="phone"]) {'));

/** The buttons fill the chip: taller than it, they reach into the rows above and below. */
it("makes the subagent chip as tall as its buttons on phones", () => {
  const button = /\.activityBar button[^{]*\{[^}]*min-height: (\d+px)/.exec(phone)?.[1];
  const chip = /\.subagentChip \{[^}]*height: (\d+px)/.exec(phone)?.[1];
  expect(button).toBeDefined();
  expect(chip).toBe(button);
});
