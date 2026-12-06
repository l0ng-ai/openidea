import { expect, openFromTree, test } from "./fixtures";
import type { Page } from "@playwright/test";

test.setTimeout(60_000);

async function applyAppearance(page: Page, theme: string, scheme: string) {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(dialog).toBeVisible();
  await dialog
    .locator('[role="treeitem"][aria-level="2"]')
    .filter({ hasText: /^Appearance$/ })
    .click();
  for (const [control, label] of [
    ["Theme", theme],
    ["Editor color scheme", scheme],
  ] as const) {
    await page.getByRole("button", { name: control, exact: true }).click();
    await page.getByRole("option", { name: label, exact: true }).click();
  }
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}

const colors = (el: Element) => {
  const style = getComputedStyle(el);
  return { bg: style.backgroundColor, fg: style.color };
};

for (const [theme, scheme] of [
  ["Islands Light", "Islands Dark"],
  ["Islands Dark", "Islands Light"],
] as const) {
  test(`${theme} with the ${scheme} scheme: source previews paint with the editor's colours`, async ({
    workbench: page,
  }, info) => {
    await page.setViewportSize({ width: 1000, height: 760 });
    await openFromTree(page, "build.gradle.kts");
    await applyAppearance(page, theme, scheme);
    await page.evaluate(async () => {
      const projectModule = "/src/platform/project.ts";
      const problemsModule = "/src/features/code-insight/problemsStore.ts";
      const { useProject } = await import(/* @vite-ignore */ projectModule);
      const { applyDiagnosticsEvent } = await import(/* @vite-ignore */ problemsModule);
      const path = `${useProject.getState().project.root}/build.gradle.kts`;
      applyDiagnosticsEvent(path, "kotlin", [
        {
          range: { start: { line: 2, col: 0 }, end: { line: 2, col: 6 } },
          severity: "error",
          source: "kotlin",
          message: "Invalid plugin configuration",
        },
      ]);
    });

    await page.getByRole("button", { name: "Problems", exact: true }).click();
    const pane = page.locator('[data-toolwindow="problems"]');
    await pane.getByRole("button", { name: "Options", exact: true }).click();
    const showPreview = page.getByRole("menuitemcheckbox", { name: "Show Preview", exact: true });
    if ((await showPreview.getAttribute("aria-checked")) !== "true") await showPreview.click();
    else await page.keyboard.press("Escape");
    await pane
      .getByRole("tree", { name: "Problems" })
      .getByRole("treeitem", { name: /Invalid plugin configuration/ })
      .click();
    const preview = pane.getByRole("region", { name: "Preview", exact: true });
    await expect(preview).toContainText("class OrderController");
    await pane.screenshot({ path: info.outputPath("problems-preview.png"), animations: "disabled" });

    const editor = await page.locator(".cm-editor").first().evaluate(colors);
    expect(await preview.evaluate(colors)).toEqual(editor);
    const gutter = await preview.locator('[data-line="0"] > span').first().evaluate(colors);
    const editorGutter = await page.locator(".cm-editor .cm-gutters").first().evaluate(colors);
    const lineNumber = await page
      .locator(".cm-editor .cm-lineNumbers .cm-gutterElement:not(.cm-activeLineGutter)")
      .filter({ hasText: /^\d+$/ })
      .first()
      .evaluate(colors);
    expect(gutter).toEqual({ bg: editorGutter.bg, fg: lineNumber.fg });
    // The diagnostic's range is painted like the editor's search results, text in the scheme's colours.
    const mark = preview.locator("mark").first();
    await expect(mark).toHaveText("import");
    const searchResult = await page
      .locator(".cm-editor")
      .first()
      .evaluate((el) => {
        const probe = el.appendChild(document.createElement("span"));
        probe.style.background = "var(--bg-search-result)";
        const bg = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return bg;
      });
    expect(await mark.evaluate(colors)).toEqual({ bg: searchResult, fg: editor.fg });
  });
}
