import { expect, test } from "./fixtures";

const PATH = "/dev/acme-api/src/Prices.java";

test("Enter after /// in Java adds the tags of the method below and continues the comment", async ({
  workbench: page,
}) => {
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    (await import(/* @vite-ignore */ backend))
      .docBackend()
      .files.set(path, "interface Prices {\n    \n    int total(int price, int tax);\n}\n");
    const service = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ service)).editorService().openFile(path, { focus: true });
  }, PATH);
  await expect(page.locator(".cm-content")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.type("///");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Adds the tax.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("See [Tax].");
  await expect(page.locator(".cm-line")).toHaveText([
    "interface Prices {",
    "    /// Adds the tax.",
    "    /// See [Tax].",
    "    /// @param price",
    "    /// @param tax",
    "    /// @return",
    "    int total(int price, int tax);",
    "}",
    "",
  ]);
});
