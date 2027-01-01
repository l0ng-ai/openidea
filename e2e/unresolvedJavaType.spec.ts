import { expect, test } from "@playwright/test";

const GREY = { dark: "rgb(140, 143, 149)", light: "rgb(108, 112, 126)" } as const;
const TYPE = "rgb(135, 16, 148)";

for (const scheme of ["dark", "light"] as const) {
  test(`an unresolved Java type reference greys out over its type colour and recovers with the import (${scheme})`, async ({
    page,
  }) => {
    await page.goto(`/e2e/unresolvedJavaType.html?${scheme}`);
    const tokens = page.locator(".cm-sem-type");
    await expect(tokens).toHaveCount(2);
    await expect(tokens.nth(0)).toHaveText("List");
    await expect(tokens.nth(1)).toHaveText("Map");
    await expect(tokens.nth(0)).toHaveCSS("color", TYPE);
    await expect(tokens.nth(1)).toHaveCSS("color", TYPE);
    await page.screenshot({ path: `test-results/unresolved-${scheme}-before.png`, animations: "disabled" });

    // jdtls reports `List` as unresolved (its import is missing); `Map` resolves.
    await page.evaluate(() => window.showUnresolved(true));
    await expect(tokens.nth(0)).toHaveCSS("color", GREY[scheme]);
    await expect(tokens.nth(1)).toHaveCSS("color", TYPE);
    // The unresolved-type error keeps its underline.
    const error = page.locator(".cm-lintRange-error");
    await expect(error).toHaveCount(1);
    await expect(error).toHaveText("List");
    await expect(error).toHaveCSS("text-decoration-line", "underline");
    await page.screenshot({ path: `test-results/unresolved-${scheme}-after.png`, animations: "disabled" });

    // Adding the import resolves the type: its own colour returns.
    await page.evaluate(() => window.showUnresolved(false));
    await expect(tokens.nth(0)).toHaveCSS("color", TYPE);
    await expect(tokens.nth(1)).toHaveCSS("color", TYPE);
  });
}
