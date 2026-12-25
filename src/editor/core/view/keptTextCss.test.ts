// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "EditorArea.module.css"), "utf8");

describe("kept text editor layer", () => {
  it("drops will-change on Windows while keeping the 3D transform on other platforms", () => {
    const base = css.match(/(?:^|\n)\.keptText\s*\{([^}]*)\}/)?.[1];
    expect(base).toBeDefined();
    expect(base).toMatch(/transform:\s*translateZ\(0\)/);
    expect(base).toMatch(/will-change:\s*transform/);

    const windows = css.match(/:global\(:root\[data-os="windows"\]\)\s*\.keptText\s*\{([^}]*)\}/)?.[1];
    expect(windows).toBeDefined();
    expect(windows).toMatch(/will-change:\s*auto/);
    expect(windows).not.toMatch(/transform:/);
  });
});
