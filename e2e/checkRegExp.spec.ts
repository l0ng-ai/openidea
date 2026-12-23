import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/src/slug.ts";

/** Opens `text` with the caret at `|`, and Check RegExp on it. */
async function checkRegExp(page: Page, text: string) {
  await page.evaluate(
    async ({ path, text, caret }) => {
      const backend = "/src/editor/core/backend.ts";
      (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      await (
        await import(/* @vite-ignore */ service)
      )
        .editorService()
        .openFile(path, { selection: { line: 0, col: caret }, focus: true });
    },
    { path: PATH, text: text.replace("|", ""), caret: text.indexOf("|") },
  );
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  await expect(page.locator(".cm-content")).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Check RegExp" }).click();
  return page.getByRole("dialog", { name: "Check RegExp" });
}

test("checks a sample as it is typed and writes the edited expression back", async ({ workbench: page }) => {
  const popup = await checkRegExp(page, "export const slug = /^[a-z]|+$/i;\n");
  const [expression, sample, status] = [
    popup.getByRole("textbox", { name: "Regular expression" }),
    popup.getByRole("textbox", { name: "Sample text" }),
    popup.getByRole("status"),
  ];
  await expect(sample).toBeFocused();
  await expect(status).toHaveText("No match");
  await page.keyboard.type("Hello");
  await expect(status).toHaveText("Matches the whole sample");
  await page.keyboard.type("/1");
  await expect(status).toHaveText("No match");

  await page.keyboard.press("Shift+Tab");
  await expect(expression).toBeFocused();
  await expression.fill("^[a-z]+/(");
  await expect(status).toHaveText(/^Invalid expression: /);
  await expect(expression).toHaveAttribute("aria-invalid", "true");
  await expression.fill("^[a-z]+/");
  await expect(status).toHaveText("Matches part of the sample: Hello/");

  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();
  await expect(editor).toContainText("slug = /^[a-z]+\\//i;");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).toContainText("slug = /^[a-z]+$/i;");
});

test("keeps the edited expression when another tab takes over", async ({ workbench: page }) => {
  const popup = await checkRegExp(page, "export const slug = /a|b/;\n");
  await popup.getByRole("textbox", { name: "Regular expression" }).fill("abc");
  const open = (path: string) =>
    page.evaluate(async (file) => {
      const service = "/src/workbench/contributions.ts";
      await (await import(/* @vite-ignore */ service)).editorService().openFile(file, { focus: true });
    }, path);
  await open("/dev/acme-api/README.md");
  await expect(popup).toBeHidden();
  await open(PATH);
  await expect(page.locator(".cm-content")).toContainText("slug = /abc/;");
});

test("stops an expression that backtracks forever, and the popup stays usable", async ({ workbench: page }) => {
  const popup = await checkRegExp(page, "export const slow = /^(a+)+|$/;\n");
  const status = popup.getByRole("status");
  const sample = popup.getByRole("textbox", { name: "Sample text" });
  await sample.fill(`${"a".repeat(60)}!`);
  await expect(status).toHaveText("Checking…");
  await expect(status).toHaveText(/^Stopped: the match takes too long/);
  await sample.fill("aaa");
  await expect(status).toHaveText("Matches the whole sample");
});
