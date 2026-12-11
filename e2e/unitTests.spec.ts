import type { Page } from "@playwright/test";
import { expect, PROJECT, stubDesktop, test } from "./fixtures";

/** Two .NET test projects; `Broken.Tests` does not build. The real CLI runs in `dotnet_tests_cli.rs`. */
async function openUnitTests(page: Page) {
  await expect(page.getByRole("tree", { name: "Project" }).getByRole("treeitem", { name: PROJECT })).toBeVisible();
  await expect(page.locator("#splash")).toHaveCount(0);
  await stubDesktop(page);
  await page.evaluate(async () => {
    const runStore = "/src/features/run/store.ts";
    const contributions = "/src/workbench/contributions.ts";
    const { useRun } = await import(/* @vite-ignore */ runStore);
    const { toolWindowService } = await import(/* @vite-ignore */ contributions);
    const dll = "/dev/acme/XUnit.Tests/bin/Debug/net10.0/XUnit.Tests.dll";
    const test = (className: string, method: string, testCase: string | null = null) => ({
      className,
      method,
      case: testCase,
      file: null,
      line: null,
    });
    window.__ipc.handlers.run_dotnet_discover_tests = async ({ project }) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (String(project).startsWith("Broken"))
        return {
          targetPath: "",
          error: "Broken.Tests/BrokenTests.cs(9,40): error CS0103: The name 'MissingType' does not exist",
          tests: [],
        };
      return {
        targetPath: dll,
        error: null,
        tests: [
          test("Shop.Tests.CartTests", "SumsPrices"),
          test("Shop.Tests.CartTests", "KeepsPositiveTotals"),
          test("Shop.Tests.CartTests+Discounts", "TakesTenPercentFromHundred"),
        ],
      };
    };
    const config = (project: string) => ({
      id: `dotnet:${project}:test:`,
      name: project,
      kind: "dotnet-test",
      command: "dotnet",
      args: ["test", project],
      cwd: null,
      env: {},
      detected: true,
      isTest: true,
      debugAdapter: "netcoredbg",
      params: { project, framework: "net10.0" },
    });
    useRun.setState({
      loaded: true,
      configs: [config("XUnit.Tests/XUnit.Tests.csproj"), config("Broken.Tests/Broken.Tests.csproj")],
    });
    toolWindowService().show("unitTests", true);
  });
  return page.getByRole("tree", { name: "Unit Tests" });
}

test("Unit Tests lists each project's tests before running them, from the keyboard too", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1100, height: 650 });
  const tree = await openUnitTests(page);
  await expect(tree.getByRole("treeitem", { name: "SumsPrices" })).toBeVisible();
  // Projects, namespaces and classes start expanded; a nested class sits under its class.
  // A row is named by its status, then its name.
  const row = (name: string) => tree.getByRole("treeitem", { name: `Pending ${name}`, exact: true });
  for (const name of ["XUnit.Tests", "Shop.Tests", "CartTests", "Discounts", "KeepsPositiveTotals"])
    await expect(row(name)).toBeVisible();
  const broken = tree.getByRole("treeitem", { name: "Failed Broken.Tests build failed", exact: true });
  await expect(broken).toContainText("build failed");

  // The build error shows next to the tree when its project is selected.
  await broken.click();
  await expect(page.getByLabel("Test output")).toContainText("error CS0103");

  await row("SumsPrices").click();
  await page.keyboard.press("ArrowUp");
  await expect(row("KeepsPositiveTotals")).toHaveAttribute("aria-selected", "true");

  await row("CartTests").click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Run 'CartTests'", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Debug 'CartTests'" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Run 'CartTests' with Coverage" })).toBeVisible();
  await page.keyboard.press("Escape");

  // The toolbar's actions have their own names.
  const window = page.getByRole("region", { name: "Unit Tests", exact: true });
  for (const name of ["Run Unit Tests", "Debug Unit Tests", "Run Unit Tests with Coverage", "Refresh Unit Tests"])
    await expect(window.getByRole("button", { name, exact: true })).toBeVisible();
});

test("Unit Tests stacks its output under the tree in a narrow window", async ({ workbench: page }) => {
  const tree = await openUnitTests(page);
  await page.setViewportSize({ width: 520, height: 700 });
  await expect(tree.getByRole("treeitem", { name: "SumsPrices" })).toBeVisible();
  const empty = page.getByText("Select a test to see its output");
  await expect(empty).toBeVisible();
  expect((await empty.boundingBox())!.y).toBeGreaterThan((await tree.boundingBox())!.y + 40);
  const window = page.getByRole("region", { name: "Unit Tests", exact: true });
  await expect.poll(() => window.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
});
