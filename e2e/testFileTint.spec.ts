import { expect, test } from "./fixtures";

for (const theme of ["light", "dark"] as const) {
  test(`test roots tint usage and changed-file rows in ${theme}`, async ({ workbench: page }) => {
    await page.setViewportSize({ width: theme === "dark" ? 820 : 1080, height: 720 });
    await page.evaluate(async (theme) => {
      const themes = "/src/workbench/theme.ts";
      await (await import(themes)).setTheme(theme);
      const roots = "/src/platform/projectRoots.ts";
      (await import(roots)).useProjectRoots.setState({
        root: "/dev/acme-api",
        detected: [
          { path: "orders/qa", kind: "test", detectedFrom: null },
          { path: "orders/src/main/java", kind: "source", detectedFrom: null },
        ],
      });
      const popup = "/src/features/code-insight/UsagesPopup.tsx";
      (await import(popup)).setUsagesPopupPreview(false);
      const mod = "/src/features/code-insight/usages.ts";
      const symbol = "findOrders";
      const files = [
        ["orders/src/main/java/OrderService.java", "return findOrders(context, type);"],
        ["orders/qa/OrderFixture.java", "var result = findOrders(context, type);"],
        ["orders/qa/RestContract.java", "assertNotNull(findOrders(ctx, type));"],
        ["orders/src/main/java/RestApi.java", "return findOrders(ctx, type);"],
      ] as const;
      (await import(mod)).useUsagesPopup.setState({
        open: true,
        anchor: { x: 180, y: 180 },
        symbol,
        note: null,
        loading: false,
        scope: null,
        groups: files.map(([file, text], i) => {
          const path = "/dev/acme-api/" + file;
          const col = text.indexOf(symbol);
          return { path, usages: [{ path, line: 18 + i * 7, col, endCol: col + symbol.length, text }] };
        }),
      });
    }, theme);
    const usages = page.getByRole("dialog", { name: "Usages", exact: true });
    const fixture = usages.getByRole("option").filter({ hasText: "OrderFixture.java" });
    const api = usages.getByRole("option").filter({ hasText: "RestApi.java" });
    await expect(fixture).toBeVisible();
    await expect(fixture).toHaveCSS("--row-tint", /.+/);
    expect(await api.evaluate((el) => getComputedStyle(el).getPropertyValue("--row-tint"))).toBe("");
    const green = await fixture.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(green).not.toEqual(await api.evaluate((el) => getComputedStyle(el).backgroundColor));
    await usages.screenshot({ path: test.info().outputPath(`usages-${theme}.png`), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(usages).toBeHidden();
    await page.evaluate(async () => {
      const input = "/src/features/vcs/diffInput.ts";
      const { openDiff, withChain } = await import(input);
      const files = [
        "orders/src/main/java/OrderService.java",
        "orders/qa/OrderFixture.java",
        "orders/qa/RestContract.java",
        "orders/src/main/java/RestApi.java",
      ].map((name) => ({
        path: "/dev/acme-api/" + name,
        left: { type: "text", text: "same\nbefore\ntail\n", label: "HEAD" },
        right: { type: "text", text: "same\nafter\ntail\n", label: "Working tree" },
      }));
      await openDiff(withChain(files, 0), { preview: true });
    });
    await page.getByRole("button", { name: "1/4 files" }).click();
    const changed = page.getByRole("dialog", { name: "Changed files" });
    const testRow = changed.getByRole("treeitem", { name: /OrderFixture\.java/ });
    await expect(testRow).toBeVisible();
    expect(await testRow.evaluate((el) => getComputedStyle(el, "::before").backgroundColor)).toEqual(green);
    const normal = changed.getByRole("treeitem", { name: /RestApi\.java/ });
    expect(await normal.evaluate((el) => getComputedStyle(el).getPropertyValue("--row-tint"))).toBe("");
    await changed.screenshot({ path: test.info().outputPath(`diff-${theme}.png`), animations: "disabled" });
  });
}
