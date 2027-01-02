// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "../decorations.module.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

/** The last declaration of each property in the top-level rule with exactly `selector`. */
function declarations(selector: string): Map<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`Missing ${selector} rule in decorations.module.css`);
  const found = new Map<string, string>();
  for (const part of match[1]!.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    found.set(part.slice(0, colon).trim(), part.slice(colon + 1).trim());
  }
  return found;
}

describe("plugin decoration font style", () => {
  it.each([
    ["error", "--wave-error"],
    ["warning", "--wave-warning"],
    ["typo", "--wave-typo"],
  ])("follows the color scheme's bold and italic for %s marks", (style, base) => {
    const mark = declarations(`.${style}`);
    expect(mark.get("font-weight")).toBe(`var(${base}-bold, inherit)`);
    expect(mark.get("font-style")).toBe(`var(${base}-italic, inherit)`);
    const after = declarations(`.after .${style}`);
    expect(after.get("font-weight")).toBe("inherit");
    expect(after.get("font-style")).toBe("inherit");
  });

  it.each([
    ".highlight",
    ".search",
    ".added",
    ".modified",
    ".removed",
    ".info",
    ".weak",
    ".underline",
    ".strikethrough",
    ".muted",
  ])("leaves %s typography to the surrounding text", (selector) => {
    const rule = declarations(selector);
    expect(rule.has("font-weight")).toBe(false);
    expect(rule.has("font-style")).toBe(false);
  });

  it("keeps highlighted labels and inline labels on their fixed emphasis", () => {
    const highlight = declarations(".after .highlight");
    expect(highlight.get("font-weight")).toBe("600");
    expect(highlight.has("font-style")).toBe(false);
    const label = declarations(".label::before");
    expect(label.get("font-weight")).toBe("var(--label-font-weight, 600)");
    expect(label.get("font-style")).toBe("var(--label-font-style, normal)");
    expect(label.get("font-family")).toBe("var(--label-font-family, inherit)");
    expect(label.get("font-size")).toBe("var(--label-font-size, inherit)");
  });
});
