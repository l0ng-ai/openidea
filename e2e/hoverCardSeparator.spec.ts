/** Regression: #1053 — CodeMirror's light base theme painted a hardcoded `#bbb` separator at
 * the top of the hover card, because lint's suppressed tooltip (`tooltipFilter: () => []`) is
 * truthy and still mounted an empty zero-height section, making the real hover section
 * `:not(:first-child)`. The filter now returns null and the separator is themed. */
import { expect, stubDesktop, test } from "./fixtures";

test("the hover card has no stray empty section or light separator", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  const path = "/dev/acme-api/Settlement.ts";
  await page.evaluate(async (path) => {
    const backend = "/src/editor/core/backend.ts";
    (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, "repush('plan');\n");
    const service = "/src/workbench/contributions.ts";
    await (await import(/* @vite-ignore */ service)).editorService().openFile(path);
    // Plain-browser mode has no settings backend: set what the theme picker would store.
    const projectPath = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ projectPath);
    const settings = useProject.getState().settings;
    useProject.setState({
      settings: { ...settings, appearance: { ...settings?.appearance, theme: "dark", syncWithOs: false } },
    });
  }, path);
  await expect(page.locator(".cm-content")).toContainText("repush");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await stubDesktop(page);
  await page.evaluate(async (path) => {
    window.__ipc.handlers.lsp_hover = () => ({
      contents: {
        kind: "markdown",
        value: "public Boolean republishPlan(Long id)\n\nRepublishes the plan for the given id.",
      },
      range: null,
    });
    window.__ipc.handlers.lsp_code_actions = () => [];
    const diagnostic = "/src/editor/lsp/diagnostics.ts";
    (await import(/* @vite-ignore */ diagnostic)).setFileDiagnostics(path, "settlement-lint", [
      {
        severity: "error",
        message: "Typo: In word 'repush'",
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: 6 } },
        source: "settlement-lint",
        code: "typo",
      },
    ]);
  }, path);

  await page.locator(".cm-lintRange-error").hover();
  const hover = page.locator(".cm-lsp-hover");
  await expect(hover).toBeVisible();
  await expect(hover).toContainText("Typo: In word 'repush'");
  const separators = await page.evaluate(() =>
    [...document.querySelectorAll(".cm-tooltip-hover > .cm-tooltip-section")].map((s) => ({
      empty: s.textContent === "" && s.getBoundingClientRect().height === 0,
      borderTop: getComputedStyle(s).borderTopStyle === "solid" ? getComputedStyle(s).borderTopColor : null,
    })),
  );
  // The hover card hosts exactly one section (the card itself): lint's tooltip is suppressed
  // for real, and no hardcoded `#bbb` separator from CodeMirror's light base theme remains.
  expect(separators).toEqual([{ empty: false, borderTop: null }]);
});
