// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "BackgroundImage.module.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

function supportsBlocks(source: string) {
  const blocks: { condition: string; body: string }[] = [];
  for (let at = source.indexOf("@supports"); at !== -1; at = source.indexOf("@supports", at + 1)) {
    const open = source.indexOf("{", at);
    let depth = 0;
    let close = -1;
    for (let i = open; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}" && --depth === 0) {
        close = i;
        break;
      }
    }
    blocks.push({
      condition: source
        .slice(at + "@supports".length, open)
        .replace(/\s+/g, " ")
        .trim(),
      body: source
        .slice(open + 1, close)
        .replace(/\s+/g, " ")
        .trim(),
    });
  }
  return blocks;
}

const filterFallbacks = supportsBlocks(css).filter(({ condition }) => condition.includes("-webkit-filter"));

it("keeps the -webkit-filter() fallback only for WebKit without color-mix() support", () => {
  expect(filterFallbacks).toHaveLength(1);
  expect(filterFallbacks[0]!.condition).toBe(
    '(background-image: -webkit-filter(url(""), opacity(0.5))) and (not (color: color-mix(in srgb, red 50%, blue)))',
  );
});

it("keeps the -webkit-filter() fallback declarations intact", () => {
  const body = filterFallbacks[0]!.body;
  expect(body).toContain(
    "background-image: -webkit-filter(var(--workbench-background-image), opacity(var(--background-image-opacity, 0)));",
  );
  expect(body).toContain("background-size: var(--background-image-size, cover);");
  expect(body).toContain("background-repeat: var(--background-image-repeat, no-repeat);");
  expect(body).toContain("background-position: var(--background-image-position, center);");
  expect(body).toContain("background-attachment: fixed;");
});
