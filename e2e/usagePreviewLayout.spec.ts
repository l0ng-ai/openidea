import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

async function setEditorMetrics(page: Page, fontSize: number, lineHeight: number) {
  await page.evaluate(
    async ({ fontSize, lineHeight }) => {
      const projectModule = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ projectModule);
      const { settings, project } = useProject.getState();
      const current = settings ?? project?.settings;
      if (!current) throw new Error("Expected project settings");
      useProject.setState({ settings: { ...current, editor: { ...current.editor, fontSize, lineHeight } } });
    },
    { fontSize, lineHeight },
  );
}

async function openResults(page: Page) {
  await page.setViewportSize({ width: 1120, height: 720 });
  await stubDesktop(page);
  await setEditorMetrics(page, 20, 34);
  await page.evaluate(async () => {
    const lines = Array.from({ length: 1240 }, () => "");
    lines[999] = "  record(orderTotal);";
    lines[1003] = "  return orderTotal;";
    const backend = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backend);
    docBackend().files.set("/dev/acme-api/src/orderTotals.ts", lines.join("\n"));
    window.__ipc.handlers.fs_read_text = () => lines.join("\n");
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("find.showUsageResults", {
      symbol: "orderTotal",
      locations: [
        {
          path: "/dev/acme-api/src/orderTotals.ts",
          range: { start: { line: 999, col: 9 }, end: { line: 999, col: 19 } },
        },
        {
          path: "/dev/acme-api/src/orderTotals.ts",
          range: { start: { line: 1003, col: 9 }, end: { line: 1003, col: 19 } },
        },
      ],
    });
  });
  const view = page.getByRole("region", { name: "Find Usages", exact: true });
  await view.getByRole("treeitem").filter({ hasText: "1000" }).click();
  const preview = view.getByRole("region", { name: "Preview", exact: true });
  await expect(preview.locator(".cm-openidea-searchResult")).toHaveCount(2);
  return { view, preview };
}

test("Find Usages preview follows editor line height and fits long line numbers", async ({ workbench: page }) => {
  const { preview } = await openResults(page);
  await expect(preview.locator(".cm-content")).toHaveCSS("font-size", "20px");
  await expect(preview.locator(".cm-content")).toHaveCSS("line-height", "34px");

  const number = preview.getByText("1000", { exact: true });
  const gutter = await number.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return { textInset: text.left - box.left, width: box.width };
  });
  expect(gutter.textInset).toBeGreaterThanOrEqual(1);
  await expect(number).toBeInViewport({ ratio: 0.98 });
  await expect(preview.getByText("999", { exact: true })).toBeVisible();
  expect((await preview.getByText("999", { exact: true }).boundingBox())!.width).toBeCloseTo(gutter.width, 0);

  await page.setViewportSize({ width: 560, height: 720 });
  await setEditorMetrics(page, 20, 39);
  await expect(preview.locator(".cm-content")).toHaveCSS("line-height", "39px");
  await expect(number).toBeInViewport({ ratio: 0.98 });
});

test("Find Usages starts with equal panes and keeps a separate saved size for each orientation", async ({
  workbench: page,
}) => {
  const { view } = await openResults(page);
  const divider = view.locator('[id="usages-preview-split"]').getByRole("separator");
  await expect(divider).toHaveAttribute("aria-valuenow", "50");
  await divider.press("ArrowRight");
  await expect(divider).not.toHaveAttribute("aria-valuenow", "50");
  const horizontal = (await divider.getAttribute("aria-valuenow"))!;

  await page.setViewportSize({ width: 560, height: 720 });
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal");
  await expect(divider).toHaveAttribute("aria-valuenow", "50");
  await divider.press("ArrowDown");
  await expect(divider).not.toHaveAttribute("aria-valuenow", "50");
  const vertical = (await divider.getAttribute("aria-valuenow"))!;

  await page.setViewportSize({ width: 1120, height: 720 });
  await expect(divider).toHaveAttribute("aria-orientation", "vertical");
  await expect(divider).toHaveAttribute("aria-valuenow", horizontal);
  await page.setViewportSize({ width: 560, height: 720 });
  await expect(divider).toHaveAttribute("aria-valuenow", vertical);
});

test("Find Usages preview offers the gutter menu and jumps to a declaration on Cmd-click", async ({
  workbench: page,
}) => {
  const { preview } = await openResults(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_goto = () => [
      {
        path: "/dev/acme-api/settings.gradle.kts",
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 3 } },
      },
    ];
  });
  await preview.getByText("1000", { exact: true }).click({ button: "right" });
  await expect(page.getByText("Configure Gutter Icons…", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await preview
    .locator(".cm-openidea-searchResult")
    .first()
    .click({ modifiers: ["Meta"] });
  const tabs = page.getByRole("tablist", { name: "Editor tabs" });
  await expect(tabs.getByRole("tab", { name: "settings.gradle.kts" })).toHaveAttribute("aria-selected", "true");
});
