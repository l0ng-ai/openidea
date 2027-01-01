import type { Page } from "@playwright/test";
import type { AgentProvider, AiCatalog } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

async function openAgents(page: Page) {
  const settings = "/src/features/settings/model/staging.ts";
  await page.evaluate(async (path) => (await import(/* @vite-ignore */ path)).openSettings("agents.list"), settings);
  return page.getByRole("dialog", { name: "Settings", exact: true });
}

for (const theme of ["light", "dark"] as const) {
  test(`stages, tests and edits a provider from the keyboard in ${theme}, also in a narrow window`, async ({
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
      let saved: AiCatalog = { revision: "", services: [], bindings: {} };
      Object.assign(window.__ipc.handlers, {
        settings_get_global: () => ({}),
        agent_registry_list: () => ({ agents: [], warning: null }),
        agent_providers: () => [claude],
        agent_model_services: () => saved,
        agent_test_model: () => null,
        agent_test_model_service: () => ["demo-model", "second-model"],
        agent_set_model_services: ({ services }: { services: AiCatalog }) => {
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
    const shots = process.env.OPENIDEA_MODEL_SERVICE_SHOTS;
    const capture = async (step: string) => {
      if (shots) await settings.screenshot({ path: shots + "/" + step + "-" + theme + ".png", animations: "disabled" });
    };
    const gear = launch.getByRole("button", { name: "Manage Providers" });
    await expect(gear).toBeVisible();
    await launch.getByRole("textbox", { name: "Environment variables" }).scrollIntoViewIfNeeded();
    await capture("agent");
    await gear.click();
    const add = settings.getByRole("button", { name: "Add Provider", exact: true }).first();
    const intro = settings.getByText("Connect a provider once, then choose a model for each coding agent.");
    await expect.poll(() => intro.evaluate((el) => el.clientWidth)).toBeGreaterThan(200);
    await capture("empty");
    await add.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Add Provider" });
    await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(add).toBeFocused();
    await page.keyboard.press("Enter");
    await dialog.getByLabel("Name", { exact: true }).fill("Team gateway");
    const json = dialog.getByLabel("New API connection JSON (optional)");
    await json.fill(
      JSON.stringify({ _type: "newapi_channel_conn", url: "https://gateway.example.org/v1", key: "example-only" }),
    );
    await expect(json).toHaveAttribute("type", "password");
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    const url = settings.getByLabel("Base URL", { exact: true });
    await expect(url).toHaveValue("https://gateway.example.org");
    const testConnection = settings.getByRole("button", { name: "Test Connection" });
    await testConnection.click();
    await expect(settings.getByRole("status").filter({ hasText: "Models found: 2" })).toBeVisible();
    // The fetched models are listed to pick from; Model ID takes one by hand.
    const listed = settings.getByRole("checkbox", { name: "demo-model", exact: true });
    await listed.focus();
    await page.keyboard.press("Space");
    await expect(listed).toBeChecked();
    await settings.getByRole("button", { name: "Add selected (1)", exact: true }).click();
    const model = settings.getByRole("textbox", { name: "Model ID" });
    const addModel = settings.getByRole("button", { name: "Add model", exact: true });
    await settings.getByRole("button", { name: "Protocol for demo-model" }).click();
    await page.getByRole("option", { name: "Anthropic Messages (API key)" }).click();
    await model.fill("manual-model");
    await addModel.click();
    await expect(settings.getByRole("checkbox", { name: "manual-model" })).toBeChecked();
    expect(await ipcCalls(page, "agent_test_model")).toEqual([]);
    await capture("models");
    const probe = settings.getByRole("button", { name: "Test model", exact: true }).first();
    await probe.click();
    const confirmation = page.getByRole("dialog", { name: "Test model", exact: true });
    await expect(confirmation).toContainText("may charge");
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    expect(await ipcCalls(page, "agent_test_model")).toEqual([]);
    await probe.click();
    await confirmation.getByRole("button", { name: "Test model" }).click();
    await expect(settings.getByText("Model responded: demo-model")).toBeVisible();
    expect(await ipcCalls(page, "agent_test_model")).toHaveLength(1);
    await page.setViewportSize({ width: 520, height: 760 });
    await expect.poll(() => settings.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await capture("narrow");
    await page.setViewportSize({ width: 1400, height: 900 });
    await settings.getByText("Coding Agents", { exact: true }).first().click();
    await launch.getByRole("button", { name: "Provider", exact: true }).click();
    await page.getByRole("option", { name: "Team gateway" }).click();
    await expect(launch.getByRole("button", { name: "Model", exact: true })).toContainText("demo-model");
    expect(await ipcCalls(page, "agent_set_model_services")).toEqual([]);
    const apply = settings.getByRole("button", { name: "Apply", exact: true });
    await apply.click();
    await expect(apply).toBeDisabled();
    expect(await ipcCalls(page, "agent_set_model_services")).toMatchObject([
      {
        services: {
          services: [
            {
              name: "Team gateway",
              apiKey: "example-only",
              openaiPath: "/v1",
              models: [
                { id: "demo-model", protocol: "anthropic" },
                { id: "manual-model", protocol: "chatCompletions" },
              ],
            },
          ],
          bindings: { "agent/claude": { model: "demo-model", protocol: "anthropic" } },
        },
      },
    ]);
    await expect(launch.getByRole("textbox", { name: "Environment variables" })).toHaveValue("");
    await capture("assigned");
    await gear.click();
    await expect(settings.getByLabel("API key", { exact: true })).toHaveValue("");
    await expect(settings.getByRole("checkbox", { name: "demo-model" })).toBeDisabled();
    await settings.getByRole("button", { name: "Remove Provider" }).click();
    const remove = page.getByRole("dialog", { name: "Remove Provider" });
    await expect(remove).toContainText("Claude Code");
    await remove.getByRole("button", { name: "Cancel" }).click();
    await url.fill("https://other.example.org");
    await expect(testConnection).toBeDisabled();
    // Adding a LAN HTTP provider accepts private-network HTTP URLs and rejects public HTTP URLs.
    await settings.getByRole("button", { name: "Add Provider", exact: true }).click();
    await dialog.getByRole("button", { name: "Preset" }).click();
    await page.getByRole("option", { name: "vLLM" }).click();
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    await url.fill("http://external.example:8000/v1");
    await expect(settings.getByRole("alert")).toContainText("Use HTTPS or local/LAN HTTP");
    await expect(testConnection).toBeDisabled();
    await url.fill("http://192.168.1.100:8000/v1");
    await expect(settings.getByRole("alert")).toHaveCount(0);
    await expect(testConnection).toBeEnabled();
  });
}
