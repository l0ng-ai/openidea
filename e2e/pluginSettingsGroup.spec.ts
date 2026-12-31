import { expect, test } from "./fixtures";

const EVIDENCE = process.env.PLUGIN_SETTINGS_GROUP_EVIDENCE;

test("places plugin settings in the declared group (languages, tools, or default plugins) and reaches them via openPluginSettings and search", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1200, height: 800 });

  await page.evaluate(async () => {
    const pluginsBackendPath = "/src/features/plugins/backend.ts";
    const pluginsStorePath = "/src/features/plugins/store.ts";
    const settingsPath = "/src/features/plugins/settings.tsx";

    const { createMemoryPluginsBackend } = await import(/* @vite-ignore */ pluginsBackendPath);
    const { usePlugins } = await import(/* @vite-ignore */ pluginsStorePath);
    const { openPluginSettings } = await import(/* @vite-ignore */ settingsPath);

    const template = (await createMemoryPluginsBackend().list()).plugins[0]!;
    const makePlugin = (id: string, name: string) => ({
      ...template,
      id,
      name,
      description: `${name} support`,
      status: "active" as const,
      enabled: true,
    });

    const perl = makePlugin("acme.perl", "Perl");
    const docker = makePlugin("acme.docker-cli", "Docker CLI");
    const helper = makePlugin("acme.helper", "Helper");

    const ui = [
      {
        pluginId: perl.id,
        point: "settings",
        key: "settings",
        decl: {
          title: "Perl",
          group: "languages",
          properties: [
            {
              key: "perlPath",
              type: "string",
              title: "Perl executable",
              description: "Path to the perl binary used for syntax checks.",
              default: "/usr/bin/perl",
            },
            {
              key: "indentSize",
              type: "integer",
              title: "Indent size",
              default: 4,
            },
          ],
          pages: [
            {
              id: "general",
              title: "General",
              properties: [
                {
                  key: "perlPath",
                  type: "string",
                  title: "Perl executable",
                  description: "Path to the perl binary used for syntax checks.",
                  default: "/usr/bin/perl",
                },
              ],
            },
            {
              id: "formatting",
              title: "Formatting",
              properties: [
                {
                  key: "indentSize",
                  type: "integer",
                  title: "Indent size",
                  default: 4,
                },
              ],
            },
          ],
        },
      },
      {
        pluginId: docker.id,
        point: "settings",
        key: "settings",
        decl: {
          title: "Docker CLI",
          group: "tools",
          properties: [
            {
              key: "context",
              type: "string",
              title: "Docker context",
              default: "default",
            },
          ],
          pages: [],
        },
      },
      {
        pluginId: helper.id,
        point: "settings",
        key: "settings",
        decl: {
          title: "Helper",
          properties: [
            {
              key: "enabled",
              type: "boolean",
              title: "Enable helper",
              default: true,
            },
          ],
          pages: [],
        },
      },
    ];

    usePlugins.setState({ plugins: [perl, docker, helper], ui });
    openPluginSettings("acme.perl", "general", false);
  });

  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();

  const breadcrumbs = dialog.getByLabel("Breadcrumb");
  await expect(breadcrumbs).toContainText("Languages & Frameworks");
  await expect(breadcrumbs).toContainText("Perl");
  await expect(breadcrumbs).toContainText("General");

  const tree = dialog.getByRole("tree", { name: "Settings pages" });
  await expect(tree.getByRole("treeitem", { name: "General" })).toHaveAttribute("aria-selected", "true");
  await expect(tree.getByRole("treeitem", { name: "Formatting" })).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Perl executable" })).toHaveValue("/usr/bin/perl");

  if (EVIDENCE) {
    await dialog.screenshot({ path: `${EVIDENCE}/after-light.png` });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      const { setTheme } = await import(/* @vite-ignore */ themePath);
      await setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await dialog.screenshot({ path: `${EVIDENCE}/after-dark.png` });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      const { setTheme } = await import(/* @vite-ignore */ themePath);
      await setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // Verify settings search finds the tools-grouped plugin and shows Tools › Docker CLI.
  const search = dialog.getByLabel("Search settings");
  await search.fill("Docker CLI");
  await expect(tree.getByRole("treeitem", { name: "Tools" })).toBeVisible();
  await tree.getByRole("treeitem", { name: "Docker CLI" }).click();
  await expect(breadcrumbs).toContainText("Tools");
  await expect(breadcrumbs).toContainText("Docker CLI");
  await expect(dialog.getByRole("textbox", { name: "Docker context" })).toHaveValue("default");

  // Verify omitted group stays under Settings › Plugins.
  await search.fill("Helper");
  await expect(tree.getByRole("treeitem", { name: "Plugins" })).toBeVisible();
  await tree.getByRole("treeitem", { name: "Helper" }).click();
  await expect(breadcrumbs).toContainText("Plugins");
  await expect(breadcrumbs).toContainText("Helper");

  // Verify project scope switch still works on a language-grouped plugin page.
  await search.fill("");
  await page.evaluate(async () => {
    const settingsPath = "/src/features/plugins/settings.tsx";
    const { openPluginSettings } = await import(/* @vite-ignore */ settingsPath);
    openPluginSettings("acme.perl", "formatting", false);
  });
  await expect(breadcrumbs).toContainText("Languages & Frameworks");
  await expect(breadcrumbs).toContainText("Formatting");
  await expect(dialog.getByRole("radio", { name: "This project" })).toBeVisible();
});
