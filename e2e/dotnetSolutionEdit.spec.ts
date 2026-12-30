/**
 * Solution and project-reference edits from the Project view (#7421). The host is stubbed at the IPC
 * layer (no `dotnet` runs; `src/features/dotnet/edit.test.ts` runs the real CLI): the spec checks
 * the menus and the exact `dotnet` commands they start.
 */
import type { Page } from "@playwright/test";
import { expect, selectProjectView, stubDesktop, test } from "./fixtures";

const SHOTS = process.env.E2E_SHOTS;

/** Stubs the process host: records the `dotnet` argument lists and answers `sln list` with `listed`. */
async function stubHost(page: Page, listed: string[]) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ listed }) => {
      const h = window.__ipc.handlers;
      const runs: string[][] = [];
      (window as unknown as { __runs: string[][] }).__runs = runs;
      let id = 100;
      h.run_start = (args) => {
        const config = args.config as { args: string[] };
        runs.push(config.args);
        const run = ++id;
        setTimeout(() => {
          const text = config.args[2] === "list" ? `Project(s)\n----------\n${listed.join("\n")}\n` : "ok\n";
          window.__ipc.send(args.onOutput, { kind: "stdout", text });
          window.__ipc.send(args.onOutput, { kind: "system", text: "\nProcess finished with exit code 0\n" });
          window.__ipc.emit({ type: "runExited", run, code: 0 });
        }, 20);
        return { id: run, configId: "x", name: "dotnet", pid: 1, running: true, pty: false };
      };
      h["plugin:dialog|open"] = () => ["/dev/acme-api/Lib/Lib.csproj"];
      const storeModule = "/src/features/dotnet/store.ts";
      const { useDotnet } = await import(/* @vite-ignore */ storeModule);
      const project = (path: string, name: string, references: string[] = []) => ({
        path,
        name,
        frameworks: ["net9.0"],
        configurations: ["Debug"],
        references,
        packages: [],
        test: false,
        runner: "vstest",
        adapter: "mstest",
        trx: false,
      });
      useDotnet.setState({
        model: {
          projects: [
            project("/dev/acme-api/App/App.csproj", "App", ["/dev/acme-api/Core/Core.csproj"]),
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
    },
    { listed },
  );
  await selectProjectView(page, "Solution");
}

const runs = (page: Page) => page.evaluate(() => (window as unknown as { __runs: string[][] }).__runs);

test("the solution node adds an existing project with dotnet sln add", async ({ workbench: page }) => {
  await stubHost(page, ["Lib/Lib.csproj"]);
  const solution = page.getByRole("treeitem", { name: /^Acme\b/ });
  await solution.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Build .NET Project" })).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/b1-solution-menu.png`, animations: "disabled" });
  await page.getByRole("menuitem", { name: "Add Existing Project…" }).click();
  await expect
    .poll(() => runs(page))
    .toContainEqual(["sln", "/dev/acme-api/Acme.sln", "add", "/dev/acme-api/Lib/Lib.csproj"]);
  // The project is listed afterwards, so no warning balloon.
  await expect(page.getByText("was not added")).toHaveCount(0);
});

test("the solution and its folders add a new project from a .NET template", async ({ workbench: page }) => {
  await stubHost(page, ["Lib/Lib.csproj"]);
  await page.evaluate(async () => {
    const storeModule = "/src/features/dotnet/store.ts";
    const { useDotnet } = await import(/* @vite-ignore */ storeModule);
    const { model } = useDotnet.getState();
    const folders = [{ path: ["src", "libs"], files: [], projects: ["/dev/acme-api/Core/Core.csproj"] }];
    useDotnet.setState({ model: { ...model, solutions: [{ ...model.solutions[0], folders }] } });
    const field = (id: string, label: string, kind: unknown, value: string) => ({
      id,
      label,
      kind,
      default: value,
      visible: {},
      hint: "",
      remember: false,
    });
    const options = [
      { value: "console", label: "Console App" },
      { value: "classlib", label: "Class Library" },
    ];
    const h = window.__ipc.handlers;
    h.scaffold_catalog = () => [
      {
        id: "dotnet",
        name: ".NET",
        group: ".NET",
        icon: "project-dotnet",
        order: 0,
        description: "A .NET project from dotnet new.",
        platforms: [],
        section: "",
        namePattern: null,
        git: true,
        directory: null,
        dynamic: false,
        fields: [
          field("template", "Template:", { type: "choice", options, segmented: false }, "classlib"),
          field("solution", "Create solution", { type: "checkbox" }, "true"),
        ],
      },
    ];
    h.scaffold_free_name = () => "untitled";
    h.scaffold_target_taken = () => false;
    h.scaffold_requirements = () => [];
    h.scaffold_create = ({ req }) => {
      const { location, name } = req as { location: string; name: string };
      return `${location}/${name}`;
    };
    h.fs_read_dir = ({ path }) =>
      path === "/dev/acme-api/Lib" ? [{ name: "Lib.csproj", path: `${path}/Lib.csproj`, kind: "file" }] : [];
  });
  const solution = page.getByRole("treeitem", { name: /^Acme\b/ });
  await solution.click({ button: "right" });
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/1-solution-menu.png`, animations: "disabled" });
  await page.getByRole("menuitem", { name: "Add New Project…" }).click();
  const wizard = page.getByRole("dialog", { name: "Add New Project", exact: true });
  await expect(wizard.getByLabel("Location:", { exact: true })).toHaveValue("/dev/acme-api");
  await expect(wizard.getByLabel("Name:", { exact: true })).toBeFocused();
  await expect(wizard.getByText("Class Library")).toBeVisible();
  await expect(wizard.getByText("Create solution")).toHaveCount(0);
  await wizard.getByLabel("Name:", { exact: true }).fill("Lib");
  if (SHOTS) {
    await page.screenshot({ path: `${SHOTS}/2-dialog-light.png`, animations: "disabled" });
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    await page.screenshot({ path: `${SHOTS}/3-dialog-dark.png`, animations: "disabled" });
  }
  await wizard.getByRole("button", { name: "Cancel", exact: true }).click();

  await solution.click();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("treeitem", { name: "src 1 project", exact: true }).click();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("treeitem", { name: "libs 1 project", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add New Project…" }).click();
  await wizard.getByLabel("Name:", { exact: true }).fill("Lib");
  await wizard.getByRole("button", { name: "Create", exact: true }).click();
  await expect(wizard).toHaveCount(0);
  await expect
    .poll(() => runs(page))
    .toContainEqual([
      "sln",
      "/dev/acme-api/Acme.sln",
      "add",
      "--solution-folder",
      "src/libs",
      "/dev/acme-api/Lib/Lib.csproj",
    ]);
});

test("a same-named project the CLI skipped gets a warning", async ({ workbench: page }) => {
  await stubHost(page, ["Other/Lib.csproj"]);
  await page.getByRole("treeitem", { name: /^Acme\b/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add Existing Project…" }).click();
  await expect(page.getByText("The project was not added to the solution")).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/b1-same-name-warning.png`, animations: "disabled" });
});

test("a project node offers reference and solution edits", async ({ workbench: page }) => {
  await stubHost(page, []);
  await page.getByRole("treeitem", { name: /^Acme\b/ }).click();
  await page.keyboard.press("ArrowRight");
  const app = page.getByRole("treeitem", { name: "App", exact: true });
  await app.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Add Project Reference…" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Remove Project Reference" })).toBeVisible();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/b1-project-menu.png`, animations: "disabled" });
  await page.getByRole("menuitem", { name: "Remove from Solution" }).click();
  await expect
    .poll(() => runs(page))
    .toContainEqual(["sln", "/dev/acme-api/Acme.sln", "remove", "/dev/acme-api/App/App.csproj"]);
});

// The model reloads after each edit (the stubbed workspace has no solution), so each edit gets a test.
test("Remove Project Reference removes the chosen reference", async ({ workbench: page }) => {
  await stubHost(page, []);
  await page.getByRole("treeitem", { name: /^Acme\b/ }).click();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("treeitem", { name: "App", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove Project Reference" }).hover();
  await page.getByRole("menuitem", { name: "Core.csproj" }).click();
  await expect
    .poll(() => runs(page))
    .toContainEqual(["remove", "/dev/acme-api/App/App.csproj", "reference", "/dev/acme-api/Core/Core.csproj"]);
});
