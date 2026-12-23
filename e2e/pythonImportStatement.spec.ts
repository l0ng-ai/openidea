import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const PRICING = "/dev/acme-api/src/shop/pricing.py";
const APP = "/dev/acme-api/src/shop/app.py";
const PRICING_TEXT = 'def total(price: float, rate: float) -> float:\n    """Price with tax."""\n';
const APP_TEXT = "from .pricing import total\n\nprint(total(10, 0.2))\n";

async function openApp(page: Page) {
  await page.setViewportSize({ width: 900, height: 560 });
  await page.evaluate(
    async ({ files, app }) => {
      const backend = "/src/editor/core/backend.ts";
      const { docBackend } = await import(/* @vite-ignore */ backend);
      for (const [path, text] of files) docBackend().files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      await (await import(/* @vite-ignore */ service)).editorService().openFile(app);
    },
    {
      files: [
        [PRICING, PRICING_TEXT],
        [APP, APP_TEXT],
      ] as const,
      app: APP,
    },
  );
  await expect(page.locator(".cm-content")).toContainText("from .pricing import total");
  await stubDesktop(page);
  await page.evaluate(
    ({ pricing, text }) => {
      const hover = {
        contents: {
          kind: "markdown",
          value: "```python\n(function) def total(price: float, rate: float) -> float\n```\n---\nPrice with tax.",
        },
        range: null,
      };
      Object.assign(window.__ipc.handlers, {
        lsp_hover: () => hover,
        lsp_mouse_hover: () => [hover, null],
        lsp_goto: () => [{ path: pricing, range: { start: { line: 0, col: 4 }, end: { line: 0, col: 9 } } }],
        fs_read_text: () => text,
        nav_python_module: () => "shop.pricing",
        clipboard_write_text: () => null,
      });
    },
    { pricing: PRICING, text: PRICING_TEXT },
  );
}

const statement = "from shop.pricing import total";
const call = (page: Page) => page.locator(".cm-line", { hasText: "print(total" }).getByText("total", { exact: true });

test("Quick Documentation shows and copies the import statement of a Python function", async ({ workbench: page }) => {
  await openApp(page);
  await call(page).click();
  await page.keyboard.press("F1");
  const popup = page.getByRole("dialog", { name: "Documentation", exact: true });
  await expect(popup.getByText(statement)).toBeVisible();
  expect(await ipcCalls(page, "nav_python_module")).toEqual([{ path: PRICING }]);
  await popup.getByRole("button", { name: "Copy Import Statement" }).click();
  expect(await ipcCalls(page, "clipboard_write_text")).toEqual([{ text: statement }]);
  await expect(popup).toBeVisible();
});

test("the hover shows the import statement within its bounds, cut when it is too long", async ({ workbench: page }) => {
  await openApp(page);
  const module = `shop.${"very_long_package_name.".repeat(6)}pricing`;
  await page.evaluate((name) => {
    window.__ipc.handlers.nav_python_module = () => name;
  }, module);
  const hover = page.locator(".cm-lsp-hover-doc");
  // The first hover can come before the editor is ready for it.
  await expect(async () => {
    await page.mouse.move(0, 0);
    await call(page).hover();
    await expect(hover.getByText(`from ${module} import total`)).toBeVisible({ timeout: 3_000 });
  }).toPass();
  const right = async (name: string) => {
    const box = (await hover.getByRole("button", { name }).boundingBox())!;
    return box.x + box.width;
  };
  const bounds = (await hover.boundingBox())!;
  expect(await right("Copy Import Statement")).toBeLessThan(await right("Show in Documentation Tool Window"));
  expect(await right("Show in Documentation Tool Window")).toBeLessThanOrEqual(bounds.x + bounds.width);
  expect(await hover.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});
