import type { Locator, Page } from "@playwright/test";
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

/** Opens the sample with the server's lenses `titles` above its first line, at editor font `fontSize`. */
async function lensRow(page: Page, fontSize: number, titles: string[]): Promise<{ editor: Locator; row: Locator }> {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(
    async ({ fontSize, titles }) => {
      const projectPath = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ projectPath);
      const settings = useProject.getState().settings;
      useProject.setState({ settings: { ...settings, editor: { ...settings?.editor, fontSize } } });
      const at = { line: 0, col: 0 };
      window.__ipc.handlers.lsp_code_lens = () =>
        titles.map((title) => ({ range: { start: at, end: at }, command: { title, command: "noop", arguments: [] } }));
    },
    { fontSize, titles },
  );
  // An edit asks the server for its lenses again.
  await editor.locator(".cm-line").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" ");
  const row = editor.locator(".cm-openidea-lens");
  await expect(row).toContainText(titles[0]!);
  return { editor, row };
}

test("a Code Vision row fits CJK hints at a large editor font", async ({ workbench: page }) => {
  const { editor, row } = await lensRow(page, 20, ["10 个用法", "无用法"]);
  const overflow = await row.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll(".cm-openidea-lensItem")].map((item) => {
      const range = document.createRange();
      range.selectNodeContents(item);
      const text = range.getBoundingClientRect();
      return Math.max(box.top - text.top, text.bottom - box.bottom);
    });
  });
  expect(overflow).toHaveLength(2);
  for (const px of overflow) expect(px).toBeLessThanOrEqual(0);
  // The editor measured the taller row: the lines below it still sit beside their numbers.
  const line = editor.locator(".cm-line", { hasText: "class OrderController" });
  const number = editor.locator(".cm-lineNumbers .cm-gutterElement", { hasText: /^8$/ });
  await expect
    .poll(async () => {
      const [lineBox, numberBox] = await Promise.all([line.boundingBox(), number.boundingBox()]);
      return Math.abs(lineBox!.y - numberBox!.y);
    })
    .toBeLessThanOrEqual(1);
});

test("a Code Vision row keeps its height at the default editor font", async ({ workbench: page }) => {
  const { row } = await lensRow(page, 13, ["3 usages"]);
  expect((await row.boundingBox())!.height).toBe(16);
});

test("opening a Java class holds its Code Vision rows: the code stays put when the counts arrive", async ({
  workbench: page,
}) => {
  const source = [
    "package com.acme.orders;",
    "",
    "public class InvoiceService {",
    "    private int issued;",
    "",
    "    public int issue() {",
    "        return ++issued;",
    "    }",
    "}",
    "",
  ].join("\n");
  await stubDesktop(page);
  await page.evaluate(async (source) => {
    const at = (line: number, col: number, length: number) => ({
      start: { line, col },
      end: { line, col: col + length },
    });
    const item = (name: string, kind: string, line: number, col: number, children: unknown[] = []) => ({
      name,
      kind,
      detail: null,
      range: at(line, col, name.length),
      selection_range: at(line, col, name.length),
      children,
    });
    window.__ipc.handlers.doc_outline = () => [
      item("InvoiceService", "class", 2, 13, [item("issued", "field", 3, 16), item("issue", "method", 5, 15)]),
    ];
    // The counts wait until the test lets them through.
    const released = new Promise<void>((resolve) => ((window as unknown as { release: () => void }).release = resolve));
    window.__ipc.handlers.lsp_references = async () => {
      await released;
      return { locations: [{ path: "/dev/acme-api/Other.java", range: at(0, 0, 1) }], incomplete: null };
    };
    const backendPath = "/src/editor/core/backend.ts";
    const servicesPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicesPath);
    // The browser workbench has no Java server; the app holds rows only where one is configured.
    const languagesPath = "/src/editor/core/cm/languages.ts";
    const { languageInfo } = await import(/* @vite-ignore */ languagesPath);
    languageInfo("java").languageServers = ["java-analyzer"];
    const path = "/dev/acme-api/InvoiceService.java";
    docBackend().files.set(path, source);
    await editorService().openFile(path);
  }, source);
  const editor = page.locator('.cm-editor[data-language="Java"]');
  const method = editor.locator(".cm-line", { hasText: "public int issue()" });
  await expect(method).toBeVisible();
  await expect(editor.locator(".cm-openidea-lensPlaceholder")).toHaveCount(3);
  const before = (await method.boundingBox())!.y;

  await page.evaluate(() => (window as unknown as { release: () => void }).release());
  await expect(editor.locator(".cm-openidea-lens", { hasText: "1 usage" })).toHaveCount(3);
  await expect(editor.locator(".cm-openidea-lensPlaceholder")).toHaveCount(0);
  expect((await method.boundingBox())!.y).toBe(before);
});
