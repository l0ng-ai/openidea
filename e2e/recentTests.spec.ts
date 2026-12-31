import { expect, test } from "./fixtures";

test("Recent Tests lists the failed tests from the keyboard and closes on Escape", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const [recentPath, testingPath] = ["/src/features/run/recentTests.ts", "/src/features/run/testing/index.ts"];
    const { recordRecentTests } = await import(recentPath);
    const { TestResults } = await import(testingPath);
    const config = (name: string) => ({
      id: name,
      name,
      kind: "npm",
      command: "npx",
      args: ["vitest", "run"],
      env: {},
      cwd: null,
      detected: false,
      isTest: true,
      debugAdapter: null,
    });
    const record = (name: string, tests: [string, string][], exitCode: number) => {
      const results = new TestResults();
      results.apply(tests.map(([test, status]) => ({ type: "result", path: ["cart.test.ts", test], status })));
      recordRecentTests({ config: config(name) }, results, { exitCode, stopped: false });
    };
    record("test:api", [["pings", "passed"]], 0);
    record(
      "test:web",
      [
        ["adds an item", "failed"],
        ["applies a discount", "failed"],
      ],
      1,
    );
  });
  await page.keyboard.press("Meta+Shift+;");

  const popup = page.getByRole("dialog", { name: "Recent Tests" });
  await expect(popup.getByRole("option")).toHaveCount(3);
  await expect(popup.getByRole("option", { name: /adds an item/ })).toHaveAttribute("aria-selected", "true");
  await expect(popup.getByRole("option", { name: /test:api/ })).toContainText("1 passed");
  await page.keyboard.press("ArrowDown");
  await expect(popup.getByRole("option", { name: /applies a discount/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.type("test:api");
  await expect(popup.getByRole("option")).toHaveCount(1);

  // Nothing is cut off: the rows fit the list, and the list fits the popup.
  const fits = await popup.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll("[role=option]")].every((o) => {
      const r = o.getBoundingClientRect();
      return r.left >= box.left && r.right <= box.right && r.bottom <= box.bottom;
    });
  });
  expect(fits).toBe(true);
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
});
