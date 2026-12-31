// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * On phones every button in the activity bar gets `min-height: 36px`, but the working
 * subagent chip is a 22px-tall box whose buttons fill it (`height: 100%`). Sizing the
 * buttons past the chip makes each chip's box 36px tall inside rows that the strip
 * spaces for 22px boxes with a 4px gap, so the details divider (the button's left
 * border) paints into the rows above and below.
 *
 * The test parses the shipped CSS and recomputes that overlap the way the browser
 * would: the chip keeps its desktop height unless the phone block overrides it, and
 * the strip's rows fit whatever height the chip ends up with.
 */

const css = readFileSync(fileURLToPath(new URL("../Session.module.css", import.meta.url)), "utf8");

/** Extract the body of the last `:root[data-form-factor="phone"]` block (the phone overrides). */
function phoneBlock(source: string): string {
  const opener = source.lastIndexOf(':global(:root[data-form-factor="phone"]) {');
  expect(opener, "phone form-factor block exists").toBeGreaterThanOrEqual(0);
  let depth = 0;
  for (let i = opener + ':global(:root[data-form-factor="phone"])'.length; i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(opener, i);
    }
  }
  throw new Error("unbalanced braces in phone block");
}

/** `height`/`min-height` the phone block gives the subagent chip. */
function chipPhoneHeight(block: string): number {
  const chip = block.match(/\.subagentChip\s*\{([^}]*)\}/);
  expect(chip, "phone block styles .subagentChip").toBeTruthy();
  const explicit = chip![1].match(/(?<!min-)height:\s*(\d+)px/);
  if (explicit) return Number(explicit[1]);
  const min = chip![1].match(/min-height:\s*(\d+)px/);
  expect(min, "chip keeps an explicit phone height").toBeTruthy();
  return Number(min![1]);
}

/** The `min-height` the phone block demands of buttons inside the activity bar. */
function activityBarButtonMinHeight(block: string): number {
  const rule = block.match(/\.activityBar button[\s\S]*?\{([^}]*)\}/);
  expect(rule, "phone block sizes .activityBar buttons").toBeTruthy();
  const min = rule![1].match(/min-height:\s*(\d+)px/);
  expect(min).toBeTruthy();
  return Number(min![1]);
}

/** Base (non-phone) declarations for a selector. */
function baseRule(source: string, selector: RegExp): string {
  const withoutPhone = source.slice(0, source.lastIndexOf(':global(:root[data-form-factor="phone"])'));
  const match = withoutPhone.match(new RegExp(`${selector.source}\\s*\\{([^}]*)\\}`));
  expect(match, `base rule for ${selector.source} exists`).toBeTruthy();
  return match![1];
}

const px = (declarations: string, prop: string): number | null => {
  const m = declarations.match(new RegExp(`${prop}:\\s*([\\d.]+)px`));
  return m ? Number(m[1]) : null;
};

describe("subagent chip on phones", () => {
  it("keeps the divider inside its row: buttons never outgrow the chip the strip wraps", () => {
    const phone = phoneBlock(css);
    const chipHeight = chipPhoneHeight(phone);
    const buttonMinHeight = activityBarButtonMinHeight(phone);
    const chipRule = baseRule(css, /\.subagentChip/);
    const stripRule = baseRule(css, /\.subagentStrip/);

    // The chip's buttons fill the chip (`height: 100%`), so their box is the chip's height;
    // `min-height` can only grow it.
    const buttonHeight = Math.max(px(chipRule, "height") ?? 0, buttonMinHeight, chipHeight);
    expect(buttonHeight, "buttons stay inside the chip; no row-to-row bleed").toBeLessThanOrEqual(chipHeight);
    // The strip still spaces wrapped rows apart, so chips read as separate rows.
    expect(stripRule).toMatch(/gap:\s*var\(--space-/);
  });
});
