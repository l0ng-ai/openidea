/**
 * The Dependencies node under a .NET project in the Project view (#7429), from a stubbed
 * workspace model; `src/features/dotnet/tree.test.ts` covers the tree contributions.
 */
import { expect, stubDesktop, test } from "./fixtures";

const SHOTS = process.env.E2E_SHOTS;

test("a project lists its packages, projects, frameworks and analyzers under Dependencies", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const storeModule = "/src/features/dotnet/store.ts";
    const { useDotnet } = await import(/* @vite-ignore */ storeModule);
    const project = (path: string, name: string, extra: object = {}) => ({
      path,
      name,
      frameworks: ["net9.0"],
      configurations: ["Debug"],
      references: [],
      packages: [],
      test: false,
      runner: "vstest",
      adapter: "mstest",
      trx: false,
      ...extra,
    });
    useDotnet.setState({
      model: {
        projects: [
          project("/dev/acme-api/App/App.csproj", "App", {
            packages: [{ id: "Newtonsoft.Json", version: "13.0.3" }],
            references: ["/dev/acme-api/Core/Core.csproj"],
            frameworkReferences: ["Microsoft.AspNetCore.App"],
            analyzers: ["Microsoft.AspNetCore.Analyzers.dll"],
          }),
          project("/dev/acme-api/Core/Core.csproj", "Core"),
        ],
        solutions: [
          {
            path: "/dev/acme-api/Acme.sln",
            projects: ["/dev/acme-api/App/App.csproj", "/dev/acme-api/Core/Core.csproj"],
          },
        ],
      },
    });
  });
  const tree = page.getByRole("tree", { name: "Project" });
  await tree.getByRole("treeitem", { name: /Solution 'Acme'/ }).click();
  await page.keyboard.press("ArrowRight");
  const app = tree.getByRole("treeitem", { name: "App", exact: true });
  await app.click();
  await page.keyboard.press("ArrowRight");
  await tree.getByRole("treeitem", { name: "Dependencies", exact: true }).click();
  await page.keyboard.press("ArrowRight");
  for (const group of ["Packages", "Projects", "Frameworks", "Analyzers"]) {
    await tree.getByRole("treeitem", { name: group, exact: true }).click();
    await page.keyboard.press("ArrowRight");
  }
  await expect(tree.getByRole("treeitem", { name: /Newtonsoft\.Json/ })).toContainText("13.0.3");
  await expect(tree.getByRole("treeitem", { name: "Microsoft.AspNetCore.App", exact: true })).toBeVisible();
  await expect(tree.getByRole("treeitem", { name: "Microsoft.AspNetCore.Analyzers.dll", exact: true })).toBeVisible();
  // Core has no dependencies: no node.
  await expect(tree.getByRole("treeitem", { name: "Dependencies" })).toHaveCount(1);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/b2-dependencies.png`, animations: "disabled" });
  // A package row is not a file: activating it opens no editor tab.
  await tree.getByRole("treeitem", { name: /Newtonsoft\.Json/ }).dblclick();
  await expect(page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab")).toHaveCount(0);
});
