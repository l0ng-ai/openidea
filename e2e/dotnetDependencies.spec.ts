/**
 * The Dependencies node under a .NET project in the Project view (#7429), from a stubbed
 * workspace model; `src/features/dotnet/tree.test.ts` covers the tree contributions.
 */
import { expect, selectProjectView, stubDesktop, test } from "./fixtures";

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
            references: ["/dev/acme-api/Core/Core.csproj", "/dev/acme-api/Shared/Core.csproj"],
            frameworkReferences: ["Microsoft.AspNetCore.App"],
            analyzers: ["Microsoft.AspNetCore.Analyzers.dll"],
          }),
          project("/dev/acme-api/Core/Core.csproj", "Core"),
          project("/dev/acme-api/Shared/Core.csproj", "Core"),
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
  await selectProjectView(page, "Solution");
  const tree = page.getByRole("tree", { name: "Project" });
  await tree.getByRole("treeitem", { name: /^Acme\b/ }).click();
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
  // The solution's Core and each distinct reference with that same display name (the nested
  // Shared/Core.csproj outside the solution is not a top-level root).
  await expect(tree.getByRole("treeitem", { name: "Core", exact: true })).toHaveCount(3);
  await expect(tree.getByRole("treeitem", { name: /Newtonsoft\.Json/ })).toContainText("13.0.3");
  await expect(tree.getByRole("treeitem", { name: "Microsoft.AspNetCore.App", exact: true })).toBeVisible();
  await expect(tree.getByRole("treeitem", { name: "Microsoft.AspNetCore.Analyzers.dll", exact: true })).toBeVisible();
  // Core has no dependencies: no node.
  await expect(tree.getByRole("treeitem", { name: "Dependencies" })).toHaveCount(1);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/b2-dependencies.png`, animations: "disabled" });
  // The project node lists the project's folder; its project file opens from the context menu.
  const editorTabs = page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab");
  await expect(editorTabs).toHaveCount(0);
  await app.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Edit 'App.csproj'" }).click();
  await expect(editorTabs).toHaveText(["App.csproj"]);
  await tree.getByRole("treeitem", { name: /Newtonsoft\.Json/ }).dblclick();
  await expect(editorTabs).toHaveText(["App.csproj"]);
  // Opening a project reference selects the project it names, as in Rider (the solution's Core
  // is the last "Core" row; the reference is the first).
  const cores = tree.getByRole("treeitem", { name: "Core", exact: true });
  await cores.first().dblclick();
  await expect(cores.last()).toHaveAttribute("aria-selected", "true");
  await expect(cores.first()).toHaveAttribute("aria-selected", "false");
  await expect(editorTabs).toHaveText(["App.csproj"]);
});
