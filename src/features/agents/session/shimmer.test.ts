// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "../Session.module.css"), "utf8");

/** Extracts the body of `@keyframes <name> { ... }`, supporting nested frame blocks. */
function keyframesBody(source: string, name: string): string {
  const start = source.indexOf(`@keyframes ${name}`);
  if (start === -1) throw new Error(`Missing @keyframes ${name} in Session.module.css`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(open + 1, i);
  }
  throw new Error(`Unterminated @keyframes ${name} in Session.module.css`);
}

describe("shimmer animation", () => {
  it("animates only compositor-friendly properties without background-position repainting", () => {
    const body = keyframesBody(css, "shimmer");
    const properties = [...body.matchAll(/([\w-]+)\s*:/g)].map((m) => m[1]);
    expect(properties.length).toBeGreaterThan(0);
    for (const prop of properties) {
      expect(["opacity", "transform"]).toContain(prop);
    }
    const rule = css.match(/(?:^|\n)\.shimmer\s*\{([^}]*)\}/)?.[1];
    expect(rule).toBeDefined();
    expect(rule).not.toMatch(/background-clip|background-position/);
  });
});
