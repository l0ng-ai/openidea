import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/app/main.py";
const TEXT = "import requests\nimport yaml\nfrom .models import Order\nimport os\n";
const line = (n: number, from: number, to: number) => ({ start: { line: n, col: from }, end: { line: n, col: to } });

async function openWithMissingImports(page: Page) {
  await page.evaluate(
    async ({ path, text }) => {
      const backend = "/src/editor/core/backend.ts";
      (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      await (await import(/* @vite-ignore */ service)).editorService().openFile(path);
    },
    { path: PATH, text: TEXT },
  );
  await expect(page.locator(".cm-content")).toContainText("import requests");
  await stubDesktop(page);
  await page.evaluate(
    async ({ path, ranges }) => {
      window.__ipc.handlers.lsp_hover = () => null;
      window.__ipc.handlers.lsp_code_actions = () => [];
      // No module of the project has these names.
      window.__ipc.handlers.fs_entry_kind = () => {
        throw { kind: "notFound", message: "not found", detail: null };
      };
      window.__ipc.handlers.sdk_python_add_package = () =>
        new Promise((resolve) => setTimeout(() => resolve(null), 200));
      const diagnostic = (message: string, range: unknown, code: string) => ({
        severity: "error",
        message,
        range,
        source: "basedpyright",
        server: "basedpyright",
        code,
      });
      const diagnostics = "/src/editor/lsp/diagnostics.ts";
      (await import(/* @vite-ignore */ diagnostics)).setFileDiagnostics(path, "basedpyright", [
        diagnostic('Import "requests" could not be resolved', ranges.requests, "reportMissingImports"),
        diagnostic('Import "yaml" could not be resolved from source', ranges.yaml, "reportMissingModuleSource"),
        diagnostic('Import ".models" could not be resolved', ranges.relative, "reportMissingImports"),
      ]);
    },
    { path: PATH, ranges: { requests: line(0, 7, 15), yaml: line(1, 7, 11), relative: line(2, 5, 12) } },
  );
}

/** PR evidence: the editor with the popup open, when `INSTALL_PACKAGE_EVIDENCE` names a folder. */
async function evidence(page: Page, name: string) {
  const dir = process.env.INSTALL_PACKAGE_EVIDENCE;
  if (dir) await page.locator(".cm-editor").screenshot({ path: `${dir}/${name}.png`, animations: "disabled" });
}

const errorOn = (page: Page, text: string) => page.locator(".cm-lintRange-error", { hasText: text });

test("an unresolved import offers Install package in the hover and in Alt+Enter", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 560 });
  await openWithMissingImports(page);

  await errorOn(page, "requests").hover();
  const hover = page.locator(".cm-lsp-hover");
  const install = hover.getByRole("button", { name: /^Install package requests/ });
  await expect(install).toBeVisible();
  await evidence(page, "hover-light");

  // The import name is mapped to the distribution that provides it.
  await page.mouse.move(0, 0);
  await expect(hover).toBeHidden();
  await errorOn(page, "yaml").click();
  await page.keyboard.press("Alt+Enter");
  const intentions = page.getByRole("dialog", { name: "Intentions", exact: true });
  await expect(intentions.getByRole("option", { name: /Install package PyYAML/ })).toBeVisible();
  await expect(intentions.getByRole("option", { name: /Install package requests/ })).toHaveCount(0);
  await evidence(page, "intentions-light");
  await page.keyboard.press("Escape");

  // A relative import has nothing to install.
  await errorOn(page, ".models").hover();
  await expect(hover.getByRole("button", { name: /^Install package/ })).toHaveCount(0);
  await page.mouse.move(0, 0);

  await page.evaluate(async () => {
    const themeModule = "/src/workbench/theme.ts";
    await (await import(/* @vite-ignore */ themeModule)).setTheme("dark");
  });
  await errorOn(page, "requests").hover();
  await expect(install).toBeVisible();
  await evidence(page, "hover-dark");
  await page.mouse.move(0, 0);
  await errorOn(page, "yaml").click();
  await page.keyboard.press("Alt+Enter");
  await expect(intentions.getByRole("option", { name: /Install package PyYAML/ })).toBeVisible();
  await evidence(page, "intentions-dark");
  await page.keyboard.press("Escape");

  await errorOn(page, "requests").hover();
  await install.click();
  await expect(page.getByText("Package requests installed")).toBeVisible();
  const calls = await page.evaluate(() => window.__ipc.calls.filter((c) => c.cmd === "sdk_python_add_package"));
  expect(calls).toHaveLength(1);
  expect(calls[0]!.args).toMatchObject({ path: PATH, name: "requests" });
});
