import { expect, test } from "@playwright/test";

const GREY = "rgb(111, 115, 122)";

test("unused code is greyed over every Java field colour and keeps an error or warning underline (#9321)", async ({
  page,
}) => {
  await page.goto("/e2e/unusedSymbolStyle.html");
  const field = (kind: string) => page.locator(`.cm-sem-java-${kind}`);
  await expect(field("constant")).toHaveText("MAX");
  await expect(field("instance-field")).toHaveCSS("color", "rgb(135, 16, 148)");

  await page.evaluate(() => window.showUnused(true));
  for (const kind of ["instance-field", "instance-final-field", "static-field", "constant"])
    await expect(field(kind)).toHaveCSS("color", GREY);
  // The warning spans two lines: both keep its underline (a dark scheme draws warnings as one).
  const warning = page.locator(".cm-lintRange-warning");
  await expect(warning).toHaveCount(2);
  for (const mark of await warning.all()) await expect(mark).toHaveCSS("text-decoration-line", "underline");
  await expect(page.locator(".cm-lintRange-error", { hasText: "MAX" })).toHaveCSS("text-decoration-line", "underline");

  // Once the code is used, its own colours come back.
  await page.evaluate(() => window.showUnused(false));
  await expect(field("instance-field")).toHaveCSS("color", "rgb(135, 16, 148)");
  await expect(field("instance-final-field")).toHaveCSS("color", "rgb(204, 120, 50)");
  await expect(field("static-field")).toHaveCSS("color", "rgb(135, 16, 148)");
});
