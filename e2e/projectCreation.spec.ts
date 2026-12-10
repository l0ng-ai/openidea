import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

for (const theme of ["light", "dark"] as const) {
  test(`module and Web creation in ${theme}`, async ({ workbench: page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await stubDesktop(page);
    await page.evaluate(async (theme) => {
      const projectModule = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ projectModule);
      const root = useProject.getState().project!.root;
      let settings = { ...useProject.getState().settings, projectStructure: { sourceRoots: ["src"] } };
      useProject.setState({ settings });
      document.documentElement.dataset.theme = theme;
      const handlers = window.__ipc.handlers;
      handlers.fs_read_dir = ({ path }) =>
        (path === root ? ["src"] : ["pom.xml", "src"]).map((name) => ({
          name,
          path: `${path}/${name}`,
          kind: name.endsWith(".xml") ? "file" : "dir",
        }));
      handlers.settings_get_global = () => settings;
      handlers.settings_get = () => settings;
      handlers.settings_set = ({ key, value }) => {
        const next = structuredClone(settings) as Record<string, unknown>;
        const parts = (key as string).split(".");
        let target = next;
        for (const part of parts.slice(0, -1)) {
          if (!target[part]) target[part] = {};
          target = target[part] as Record<string, unknown>;
        }
        target[parts[parts.length - 1]!] = JSON.parse(value as string);
        settings = next as typeof settings;
        return settings;
      };
      handlers.scaffold_catalog = () => [
        {
          id: "empty",
          name: "Empty Project",
          group: "New Project",
          icon: "folder",
          order: 0,
          description: "An empty folder to add files to.",
          platforms: [],
          section: "",
          namePattern: null,
          git: true,
          fields: [],
          directory: null,
          dynamic: false,
        },
      ];
      handlers.scaffold_free_name = () => "untitled";
      handlers.scaffold_target_taken = () => false;
      handlers.scaffold_requirements = () => [];
      handlers.scaffold_create = ({ req }) => {
        const { location, name } = req as { location: string; name: string };
        return `${location}/${name}`;
      };
      handlers.fs_read_text = () => {
        throw { kind: "notFound", message: "missing" };
      };
      handlers.fs_create_dir = () => null;
      handlers.fs_create_file_bytes = () => null;
      const rootsModule = "/src/platform/projectRoots.ts";
      const { useProjectRoots } = await import(/* @vite-ignore */ rootsModule);
      useProjectRoots.setState({ root, detected: [] });
    }, theme);

    await page
      .getByRole("tree", { name: "Project", exact: true })
      .getByRole("treeitem", { name: "src", exact: true })
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "New", exact: true }).hover();
    await expect(page.getByRole("menuitem", { name: "Package", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "New Module…", exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("00-new-package-and-module.png"), animations: "disabled" });
    await page.getByRole("menuitem", { name: "New Module…", exact: true }).click();
    const contextWizard = page.getByRole("dialog", { name: "New Module", exact: true });
    await expect(contextWizard.getByLabel("Location:", { exact: true })).toHaveValue("/dev/acme-api/src");
    await contextWizard.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.evaluate(async () => {
      const actionsModule = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ actionsModule)).executeAction("file.projectStructure", "modules");
    });

    const dialog = page.getByRole("dialog", { name: "Project Structure", exact: true });
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    for (const label of ["Groovy", "Hibernate", "JPA", "JavaEE Application", "Kotlin", "Spring", "Web"])
      await expect(page.getByRole("menuitem", { name: label, exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("01-module-menu.png"), animations: "disabled" });
    await page.getByRole("menuitem", { name: "New Module…", exact: true }).click();
    const wizard = page.getByRole("dialog", { name: "New Module", exact: true });
    await wizard.getByLabel("Name:", { exact: true }).fill("api");
    await expect(wizard.getByLabel("Create Git repository")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("02-new-module.png"), animations: "disabled" });
    await wizard.getByRole("button", { name: "Create", exact: true }).click();
    await expect(wizard).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /^api\s*custom$/ })).toBeVisible();
    expect(await ipcCalls(page, "settings_set")).toEqual([]);

    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("menuitem", { name: "Web", exact: true }).click();
    await expect(dialog.getByLabel("Web resource directory", { exact: true })).toHaveValue("web");
    await expect(dialog.getByLabel("Deployment descriptor", { exact: true })).toHaveValue("web/WEB-INF/web.xml");
    const version = dialog.getByLabel("Deployment descriptor version", { exact: true });
    await expect(version).toContainText("6.1");
    await version.click();
    await page.screenshot({ path: testInfo.outputPath("03-web-versions.png"), animations: "disabled" });
    await page.getByRole("option", { name: "4.0", exact: true }).click();
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect.poll(() => ipcCalls(page, "fs_create_file_bytes")).toHaveLength(1);
    const writes = await ipcCalls(page, "fs_create_file_bytes");
    expect(String(writes[0]!.path).endsWith("/api/web/WEB-INF/web.xml")).toBe(true);
    expect(Buffer.from(writes[0]!.data as string, "base64").toString()).toContain('version="4.0"');
    await expect(dialog.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
    await page.setViewportSize({ width: 800, height: 650 });
    await expect(version).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("04-web-narrow.png"), animations: "disabled" });
  });
}
