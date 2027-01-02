import type { Page } from "@playwright/test";
import { expect, openFromTree, test } from "./fixtures";

const file = "/dev/acme-api/src/prices.ts";
const source = [
  "export function total(prices: number[]): number {",
  "  let sum = 0;",
  "  for (const price of prices) sum += price;",
  "  return sum;",
  "}",
  "",
].join("\n");

const long = `export const long = "${"0123456789".repeat(60)}";`;

async function openPrices(page: Page, text = source) {
  await page.evaluate(
    async ({ file, source }) => {
      const backend = "/src/editor/core/backend.ts";
      const contributions = "/src/workbench/contributions.ts";
      const agents = "/src/features/agents/store.ts";
      const { docBackend } = await import(/* @vite-ignore */ backend);
      const { editorService } = await import(/* @vite-ignore */ contributions);
      const { useAgents } = await import(/* @vite-ignore */ agents);
      useAgents.setState({ loaded: true, providers: [], tasks: new Map(), composers: new Map() });
      docBackend().files.set(file, source);
      await editorService().openFile(file);
    },
    { file, source: text },
  );
  await expect(page.locator(".cm-content")).toContainText("total");
}

/** Selects from the start of line `from` to `column` of line `to` (1-based lines). */
async function select(page: Page, from: number, to: number, column: number) {
  await page.evaluate(
    async ({ from, to, column }) => {
      const editorApi = "/src/editor/api.ts";
      const { activeEditor } = await import(/* @vite-ignore */ editorApi);
      const { view } = activeEditor();
      const { doc } = view.state;
      view.focus();
      view.dispatch({ selection: { anchor: doc.line(from).from, head: doc.line(to).from + column } });
    },
    { from, to, column },
  );
}

const box = async (page: Page, selector: string, index = 0) => (await page.locator(selector).nth(index).boundingBox())!;

test("a button after the selection sends it to the agent", async ({ workbench: page }) => {
  await openPrices(page);
  const button = page.locator(".cm-scroller").getByRole("button", { name: "Send to Agent" });
  await expect(button).toHaveCount(0);

  // Whole lines 1–4: the caret is at the start of line 5, the button on line 4, after its text.
  await select(page, 1, 5, 0);
  await expect(button).toBeVisible();
  const line = await box(page, ".cm-line", 3);
  const at = (await button.boundingBox())!;
  expect(Math.abs(at.y + at.height / 2 - (line.y + line.height / 2))).toBeLessThanOrEqual(1.5);
  const textRight = await page
    .locator(".cm-line")
    .nth(3)
    .evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().right;
    });
  expect(at.x - textRight).toBeGreaterThanOrEqual(6);
  expect(at.x - textRight).toBeLessThanOrEqual(10);

  await button.click();
  const message = page.getByRole("textbox", { name: "Message", exact: true }).filter({ visible: true });
  await expect(message).toBeFocused();
  await expect(message).toContainText("prices.ts");
  await expect(message).toContainText("1–4");
  await expect(button).toHaveCount(0);
});

test("the button stays left of the error stripe and the inspection widget on a long line", async ({
  workbench: page,
}) => {
  await openPrices(page, `${long}\n${source}${long}\n`);
  const button = page.locator(".cm-scroller").getByRole("button", { name: "Send to Agent" });
  const gap = async (overlay: string) => {
    const at = (await button.boundingBox())!;
    return Math.round((await box(page, overlay)).x - (at.x + at.width));
  };
  const scrollTo = (left: number) =>
    page
      .locator(".cm-scroller")
      .first()
      .evaluate((el, left) => {
        el.scrollLeft = left;
        return el.scrollLeft;
      }, left);

  await select(page, 7, 7, 5);
  await expect(button).toBeVisible();
  await expect.poll(() => gap(".cm-openidea-overview")).toBe(8);
  // Scrolled sideways, it keeps its place at the edge instead of moving with the text.
  expect(await scrollTo(700)).toBe(700);
  await expect.poll(() => gap(".cm-openidea-overview")).toBe(8);

  await scrollTo(0);
  await select(page, 1, 1, 5);
  await expect(button).toBeVisible();
  await expect.poll(() => gap(".cm-openidea-corner")).toBe(8);
});

test("Send to Agent is near the top of the editor and Project view menus", async ({ workbench: page }) => {
  await openPrices(page);
  await select(page, 1, 4, 5);
  await page.locator(".cm-line").nth(1).click({ button: "right" });
  const items = page.getByRole("menu", { name: "Context menu" }).getByRole("menuitem");
  await expect(items.nth(0)).toHaveAccessibleName(/^Show Context Actions/);
  await expect(items.nth(1)).toHaveAccessibleName(/^Send to Agent/);
  await expect(items.filter({ hasText: "Send to Agent" })).toHaveCount(1);
  await page.keyboard.press("Escape");

  await openFromTree(page, "README.md");
  await page.getByRole("treeitem", { name: "README.md" }).click({ button: "right" });
  await expect(items.nth(0)).toHaveAccessibleName(/^New/);
  await expect(items.nth(1)).toHaveAccessibleName(/^Send to Agent/);
  await expect(items.filter({ hasText: "Send to Agent" })).toHaveCount(1);
});
