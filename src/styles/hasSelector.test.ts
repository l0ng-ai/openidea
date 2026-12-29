// @vitest-environment node
/**
 * An engine without `:has()` (Chromium before 105) drops a whole rule when one selector of its list
 * uses it, so `:has()` never shares a list with selectors that would work there.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const SRC = resolve(import.meta.dirname, "..");

it("keeps `:has()` out of lists with other selectors", () => {
  const mixed: string[] = [];
  for (const file of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".css")) continue;
    const css = readFileSync(join(SRC, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, prelude] of css.matchAll(/([^{};]+)\{/g)) {
      const selectors = prelude!.split(/,(?![^()]*\))/);
      const having = selectors.filter((selector) => selector.includes(":has("));
      if (having.length && having.length < selectors.length) mixed.push(`${file}: ${prelude!.trim()}`);
    }
  }
  expect(mixed).toEqual([]);
});
