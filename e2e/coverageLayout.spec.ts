import type { Page } from "@playwright/test";
import { expect, PROJECT, stubDesktop, test } from "./fixtures";

async function importCoverage(page: Page, width: number) {
  await page.setViewportSize({ width: 1050, height: 550 });
  await expect(page.getByRole("tree", { name: "Project" }).getByRole("treeitem", { name: PROJECT })).toBeVisible();
  await expect(page.locator("#splash")).toHaveCount(0);
  await stubDesktop(page);
  await page.evaluate(async (width) => {
    const projectModule = "/src/platform/project.ts";
    const actionsModule = "/src/platform/actions.ts";
    const layoutModule = "/src/workbench/toolwindows/store.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    const { setToolWindowSize } = await import(/* @vite-ignore */ layoutModule);
    const root = useProject.getState().project.root;
    const files = Array.from({ length: 36 }, (_, i) => ({
      path: root + (i === 0 ? "/src/Ready.ts" : i === 1 ? "/src/Uncovered.ts" : "/src/settlement/Report" + i + ".ts"),
      lines: [],
      linesCovered: i === 0 ? 20 : i,
      linesTotal: i === 0 ? 20 : 60,
      branchesCovered: i === 0 ? 4 : 1,
      branchesTotal: 4,
    }));
    window.__ipc.handlers.coverage_import = ({ path }) => ({
      runner: "lcov",
      hasBranches: path === "/tmp/coverage.lcov",
      files,
    });
    setToolWindowSize("right", width);
    await executeAction("coverage.importReport", "/tmp/coverage.lcov");
  }, width);
}

test("Coverage keeps sortable statistics aligned next to the file tree at sidebar widths", async ({
  workbench: page,
}) => {
  await importCoverage(page, 280);
  const coverage = page.getByRole("region", { name: "Coverage", exact: true });
  const tree = coverage.getByRole("tree", { name: "Coverage" });
  const line = coverage.getByRole("columnheader", { name: "Line, %" });
  const branch = coverage.getByRole("columnheader", { name: "Branch, %" });
  const folder = tree.getByRole("treeitem", { name: /^settlement/ });
  const ready = tree.getByRole("treeitem", { name: /^Ready\.ts/ });
  await expect(ready).toBeVisible();
  await expect(branch).toBeInViewport({ ratio: 1 });
  await expect.poll(() => tree.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);

  const lineLeft = (await line.boundingBox())!.x;
  const branchLeft = (await branch.boundingBox())!.x;
  for (const row of [ready, folder]) {
    const cells = await row.getByTitle(/% \(/).all();
    expect(cells).toHaveLength(2);
    expect((await cells[0]!.boundingBox())!.x).toBeCloseTo(lineLeft, 0);
    expect((await cells[1]!.boundingBox())!.x).toBeCloseTo(branchLeft, 0);
  }

  await branch.click();
  await expect(branch).toHaveAttribute("aria-sort", "descending");
  await expect(tree.getByRole("treeitem").nth(1)).toHaveAccessibleName(/^Ready\.ts/);
  await folder.locator("[data-tree-toggle]").click();
  const nested = tree.getByRole("treeitem", { name: /^Report/ }).first();
  await expect(nested).toBeVisible();
  expect(await tree.evaluate((element) => element.scrollHeight)).toBeGreaterThan(
    await tree.evaluate((element) => element.clientHeight),
  );
  expect((await nested.getByTitle("25% (1/4)").boundingBox())!.x).toBeCloseTo((await branch.boundingBox())!.x, 0);
  expect((await nested.getByTitle(/^Report/).boundingBox())!.width).toBeGreaterThan(30);

  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("coverage.importReport", "/tmp/lines.lcov");
  });
  await expect(branch).toHaveCount(0);
  await expect(line).toBeVisible();
  expect((await ready.getByTitle("100% (20/20)").boundingBox())!.x).toBeCloseTo((await line.boundingBox())!.x, 0);
});

test("Coverage column widths follow the dividers and survive a narrower dock and reload", async ({
  workbench: page,
}) => {
  await importCoverage(page, 460);
  const coverage = page.getByRole("region", { name: "Coverage", exact: true });
  const line = coverage.getByRole("columnheader", { name: "Line, %" });
  const branch = coverage.getByRole("columnheader", { name: "Branch, %" });
  const lineDivider = coverage.getByRole("separator", { name: "Resize Line, % column" });
  const branchDivider = coverage.getByRole("separator", { name: "Resize Branch, % column" });
  const ready = coverage.getByRole("treeitem", { name: /^Ready\.ts/ });
  const nameHeader = coverage.getByRole("columnheader", { name: "Element" });
  await expect(lineDivider).toBeVisible();
  const width = async (loc: typeof line) => (await loc.boundingBox())!.width;
  const originalLine = await width(line);
  const originalBranch = await width(branch);
  const originalName = await width(nameHeader);
  const drag = (await lineDivider.boundingBox())!;
  await page.mouse.move(drag.x + drag.width / 2, drag.y + drag.height / 2);
  await page.mouse.down();
  await page.mouse.move(drag.x + drag.width / 2 + 32, drag.y + drag.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => width(line)).toBeCloseTo(originalLine - 32, 0);
  await expect.poll(() => width(nameHeader)).toBeCloseTo(originalName + 32, 0);
  await expect.poll(() => width(branch)).toBeCloseTo(originalBranch, 0);
  await expect(line).toHaveAttribute("aria-sort", "none");

  await branchDivider.press("ArrowRight");
  await expect.poll(() => width(branch)).toBeCloseTo(originalBranch - 10, 0);
  await expect.poll(() => width(line)).toBeCloseTo(originalLine - 22, 0);
  expect((await ready.getByTitle("100% (20/20)").boundingBox())!.x).toBeCloseTo((await line.boundingBox())!.x, 0);

  const resizeDock = (size: number) =>
    page.evaluate(async (size) => {
      const layoutModule = "/src/workbench/toolwindows/store.ts";
      const { setToolWindowSize } = await import(/* @vite-ignore */ layoutModule);
      setToolWindowSize("right", size);
    }, size);
  await resizeDock(240);
  await expect.poll(() => width(line)).toBeLessThan(originalLine - 22);
  const tree = coverage.getByRole("tree", { name: "Coverage" });
  await expect.poll(() => tree.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await expect(branchDivider).toBeInViewport({ ratio: 1 });
  await resizeDock(460);
  await expect.poll(() => width(line)).toBeCloseTo(originalLine - 22, 0);
  await expect.poll(() => width(branch)).toBeCloseTo(originalBranch - 10, 0);

  await page.reload();
  await importCoverage(page, 460);
  await expect.poll(() => width(line)).toBeCloseTo(originalLine - 22, 0);
  await expect.poll(() => width(branch)).toBeCloseTo(originalBranch - 10, 0);
  await branchDivider.dblclick();
  await expect.poll(() => width(line)).toBeCloseTo(originalLine, 0);
  await expect.poll(() => width(branch)).toBeCloseTo(originalBranch, 0);
});

test("Coverage follows the active editor tab and opens the selected file from its ⋮ options", async ({
  workbench: page,
}) => {
  await importCoverage(page, 380);
  await page.evaluate(async () => {
    const backendModule = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    for (const name of ["Ready", "Uncovered", "settlement/Report30", "settlement/Report31", "settlement/Report32"])
      docBackend().files.set(`/dev/acme-api/src/${name}.ts`, `// ${name}\n`);
  });
  const openFile = (path: string) =>
    page.evaluate(async (path) => {
      const services = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ services);
      await editorService().openFile(path);
    }, path);
  const coverage = page.getByRole("region", { name: "Coverage", exact: true });
  const tree = coverage.getByRole("tree", { name: "Coverage" });
  const selected = tree.getByRole("treeitem", { selected: true });
  const tab = page.getByRole("tab", { selected: true });
  const toggle = async (name: string) => {
    await coverage.hover();
    await coverage.getByRole("button", { name: "Options", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name }).click();
  };

  await toggle("Always Select Opened File");
  await openFile("/dev/acme-api/src/settlement/Report30.ts");
  await expect(selected).toHaveAccessibleName(/^Report30\.ts/);
  await expect(selected).toBeInViewport({ ratio: 1 });

  await toggle("Navigate with Single Click");
  await selected.click();
  await tree.press("ArrowDown");
  await tree.press("ArrowDown");
  await expect(tab.filter({ hasText: "Report32.ts" })).toBeVisible();
  await expect(selected).toHaveAccessibleName(/^Report32\.ts/);
  await expect(tree).toBeFocused();
});

test("Generate Coverage Report saves the shown suite from a narrow tool window", async ({ workbench: page }) => {
  await importCoverage(page, 280);
  const coverage = page.getByRole("region", { name: "Coverage", exact: true });
  const button = coverage.getByRole("button", { name: /^Generate Coverage Report/ });
  await expect(button).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => {
    window.__ipc.handlers.coverage_write_report = ({ name, dir }) => {
      document.title = `${name} ${dir}`;
      return `${dir}/index.html`;
    };
  });
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Generate Coverage Report" });
  const directory = dialog.getByRole("textbox", { name: "Output directory:" });
  await expect(directory).toBeFocused();
  await expect(directory).toHaveValue(/\/htmlReport$/);
  await directory.fill("/tmp/report");
  await dialog.getByRole("checkbox", { name: "Open generated HTML in browser" }).uncheck();
  await directory.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveTitle("coverage.lcov /tmp/report");
  await expect(page.getByText("Coverage report generated")).toBeVisible();
});

test("A click on a coverage stripe opens a popup that steps to lines covered differently", async ({
  workbench: page,
}) => {
  await importCoverage(page, 280);
  await page.evaluate(async () => {
    const backendModule = "/src/editor/core/backend.ts";
    const servicesModule = "/src/workbench/contributions.ts";
    const actionsModule = "/src/platform/actions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    const { editorService } = await import(/* @vite-ignore */ servicesModule);
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    const path = "/dev/acme-api/src/steps.ts";
    const text = Array.from({ length: 80 }, (_, i) => `export const step${i + 1} = ${i + 1};`).join("\n");
    docBackend().files.set(path, text);
    const line = (n: number, hits: number, branchesCovered = 0, branchesTotal = 0) => ({
      line: n - 1,
      hits,
      branchesCovered,
      branchesTotal,
    });
    const lines = [line(1, 4), line(2, 4), line(4, 0), line(70, 3, 1, 2)];
    window.__ipc.handlers.coverage_import = () => ({
      runner: "lcov",
      hasBranches: true,
      files: [{ path, lines, linesCovered: 3, linesTotal: 4, branchesCovered: 1, branchesTotal: 2 }],
    });
    await executeAction("coverage.importReport", "/tmp/steps.lcov");
    await editorService().openFile(path);
  });
  const caretLine = page.locator(".cm-lineNumbers .cm-activeLineGutter");
  await page.locator(".cm-openidea-laneBar[title='Hits: 4']").first().click();
  const popup = page.getByRole("dialog", { name: "Coverage" });
  await expect(popup).toContainText("Hits: 4");
  const next = popup.getByRole("button", { name: /^Next/ });
  await expect(next).toBeFocused();
  await expect(next).toHaveAccessibleName("Next Uncovered");
  await page.keyboard.press("Enter");
  await expect(popup).toContainText("Not covered");
  await expect(caretLine).toHaveText("4");
  await page.keyboard.press("Enter");
  await expect(popup).toContainText("Hits: 3, 1/2 branches covered");
  await expect(caretLine).toHaveText("70");
  // The popup hangs under the line it is about, also after the editor has scrolled there.
  const row = (await caretLine.boundingBox())!;
  await expect.poll(async () => (await popup.boundingBox())!.y - (row.y + row.height)).toBeCloseTo(2, 0);
  await page.keyboard.press("Escape");
  await expect(popup).toHaveCount(0);
  await page.keyboard.type("x");
  await expect(page.locator(".cm-activeLine")).toHaveText("xexport const step70 = 70;");
});
