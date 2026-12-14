import type { Page } from "@playwright/test";
import type { AgentProvider, AgentModelServices } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

async function openAgents(page: Page) {
  const settings = "/src/features/settings/model/staging.ts";
  await page.evaluate(async (path) => (await import(/* @vite-ignore */ path)).openSettings("agents.list"), settings);
  return page.getByRole("dialog", { name: "Settings", exact: true });
}

for (const theme of ["light", "dark"] as const) {
  test(`stages, tests and edits an agent model service from the keyboard in ${theme}, also in a narrow window`, async ({
    workbench: page,
  }) => {
    await stubDesktop(page);
    await page.evaluate(async (theme) => {
      const themePath = "/src/workbench/theme.ts";
      (await import(/* @vite-ignore */ themePath)).previewTheme(theme);
      const claude: AgentProvider = {
        id: "claude",
        name: "Claude Code",
        command: "claude",
        program: "claude",
        args: [],
        defaultProgram: "claude",
        defaultArgs: [],
        loginHint: null,
        commandOverridden: false,
        commandEditable: true,
        commandReadOnlyReason: null,
        installed: true,
        canSignIn: true,
        canCheckCliUpdate: false,
        canDuplicate: true,
        env: {},
        config: [],
        thoughtLevels: {},
        commands: [],
        source: { kind: "builtin" },
      };
      let saved: AgentModelServices = { revision: "", services: [] };
      Object.assign(window.__ipc.handlers, {
        settings_get_global: () => ({}),
        agent_registry_list: () => ({ agents: [], warning: null }),
        agent_providers: () => [claude],
        agent_model_services: () => saved,
        agent_test_model_service: () => ["demo-model", "second-model"],
        agent_set_model_services: ({ services }: { services: AgentModelServices }) => {
          saved = {
            ...services,
            revision: "1",
            services: services.services.map((item) => ({ ...item, apiKey: null, hasKey: true })),
          };
          return saved;
        },
      });
    }, theme);

    const settings = await openAgents(page);
    const launch = settings.getByRole("region", { name: "Launch" });
    const add = launch.getByRole("button", { name: "Add model service" });
    const shots = process.env.OPENIDEA_MODEL_SERVICE_SHOTS;
    await expect(add).toBeVisible();
    await launch.getByRole("textbox", { name: "Environment variables" }).scrollIntoViewIfNeeded();
    if (shots) await settings.screenshot({ path: shots + "/after-1-" + theme + ".png", animations: "disabled" });
    await add.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Add model service" });
    await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(add).toBeFocused();
    await page.keyboard.press("Enter");
    await dialog.getByLabel("Name", { exact: true }).fill("Team gateway");
    const url = dialog.getByLabel("Base URL");
    await url.fill("https://user@example.org");
    const testConnection = dialog.getByRole("button", { name: "Test Connection" });
    await expect(testConnection).toBeDisabled();
    await url.fill("https://gateway.example.org");
    await dialog.getByLabel("API key", { exact: true }).fill("example-only");
    await testConnection.click();
    await expect(dialog.getByRole("status")).toContainText("Models found: 2");
    const model = dialog.getByRole("combobox", { name: "Model ID" });
    await model.focus();
    await page.keyboard.press("ArrowDown");
    await page.getByRole("option", { name: "demo-model", exact: true }).click();
    await expect(model).toHaveValue("demo-model");
    if (shots) await dialog.screenshot({ path: shots + "/after-2-" + theme + ".png", animations: "disabled" });
    await page.setViewportSize({ width: 520, height: 760 });
    await expect.poll(() => dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (shots) await dialog.screenshot({ path: shots + "/narrow-" + theme + ".png", animations: "disabled" });
    await dialog.getByRole("button", { name: "OK", exact: true }).click();
    expect(await ipcCalls(page, "agent_set_model_services")).toEqual([]);
    await page.setViewportSize({ width: 1400, height: 900 });
    await settings.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(settings.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
    expect(await ipcCalls(page, "agent_set_model_services")).toMatchObject([
      {
        services: {
          services: [
            {
              name: "Team gateway",
              agents: ["claude"],
              model: "demo-model",
              protocol: "anthropic",
              apiKey: "example-only",
            },
          ],
        },
      },
    ]);
    await expect(launch.getByRole("textbox", { name: "Environment variables" })).toHaveValue("");
    if (shots) await settings.screenshot({ path: shots + "/after-3-" + theme + ".png", animations: "disabled" });
    await launch.getByRole("button", { name: "Edit model service" }).click();
    const edit = page.getByRole("dialog", { name: "Edit model service" });
    await expect(edit.getByLabel("API key", { exact: true })).toHaveValue("");
    await edit.getByLabel("Base URL").fill("https://other.example.org");
    await expect(edit.getByRole("button", { name: "Test Connection" })).toBeDisabled();
    await expect(edit.getByRole("button", { name: "OK", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
  });
}
