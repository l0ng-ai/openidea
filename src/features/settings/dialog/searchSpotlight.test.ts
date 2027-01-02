// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(import.meta.dirname, "SettingsDialog.module.css"), "utf8");

describe("settings search spotlight", () => {
  it("dims only pages with a matching option and keeps the match above a click-through scrim", () => {
    const scrim = css.match(/(?:^|\n)\.searchScrim\s*\{([^}]*)\}/)?.[1];
    expect(scrim).toBeDefined();
    expect(scrim).toMatch(/background:\s*var\(--bg-scrim\)/);
    expect(scrim).toMatch(/pointer-events:\s*none/);
    expect(scrim).toMatch(/display:\s*none/);

    const visible = css.match(/\.searching:has\(\[data-search-match\]\)\s+\.searchScrim\s*\{([^}]*)\}/)?.[1];
    expect(visible).toMatch(/display:\s*block/);

    const match = css.match(
      /\.searching:has\(\[data-search-match\]\)\s+\.pageBody\s+\[data-search-match\]\s*\{([^}]*)\}/,
    )?.[1];
    expect(match).toBeDefined();
    expect(match).toMatch(/position:\s*relative/);
    expect(match).toMatch(/z-index:\s*2/);
    expect(match).toMatch(/outline:\s*1px solid var\(--accent\)/);
  });

  it("starts the page header at the same 7px offset as the sidebar search field", () => {
    const search = css.match(/(?:^|\n)\.search\s*\{([^}]*)\}/)?.[1];
    expect(search).toMatch(/margin:\s*7px 8px 9px/);
    const header = css.match(/(?:^|\n)\.pageHeader\s*\{([^}]*)\}/)?.[1];
    expect(header).toMatch(/padding:\s*7px 12px 0 16px/);
  });
});
