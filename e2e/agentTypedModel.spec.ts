import type { Page } from "@playwright/test";
import type { AgentConfigOption, AgentProvider } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const model: AgentConfigOption = {
  id: "model",
  name: "Model",
  description: null,
  category: "model",
  current: "gpt-astra",
  via: "option",
  values: [
    ["gpt-astra", "GPT Astra"],
    ["gpt-sol", "GPT Sol"],
    ["gpt-luna", "GPT Luna"],
  ].map(([value, name]) => ({ value: value!, name: name!, description: null })),
};
const codex: AgentProvider = {
  id: "codex",
  name: "Codex",
  command: "codex app-server",
  program: "codex",
  args: ["app-server"],
  defaultProgram: "codex",
  defaultArgs: ["app-server"],
  loginHint: null,
  commandOverridden: false,
  commandEditable: true,
  commandReadOnlyReason: null,
  installed: true,
  acceptsAnyModel: true,
  env: {},
  config: [model],
  thoughtLevels: { "gpt-astra": [], "gpt-sol": [], "gpt-luna": [] },
  commands: [],
  source: { kind: "builtin" },
};
const PLACEHOLDER = "Search or enter a model ID";

async function seed(page: Page, theme: string) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ codex, theme }) => {
      const themePath = "/src/workbench/theme.ts";
      (await import(/* @vite-ignore */ themePath)).previewTheme(theme);
      const projectPath = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ projectPath);
      let agents: Record<string, unknown> = {};
      Object.assign(window.__ipc.handlers, {
        settings_get_global: () => ({ agents }),
        settings_set: ({ key, value }: { key: string; value: string }) => {
          agents = { ...agents, [key.replace("agents.", "")]: JSON.parse(value) };
          const next = { ...useProject.getState().settings, agents };
          useProject.setState({ settings: next });
          return next;
        },
        agent_registry_list: () => ({ agents: [], warning: null }),
        agent_subscribe: () => [],
        agent_providers: () => [codex],
        agent_refresh_models: () => ({
          provider: codex.id,
          config: codex.config,
          thoughtLevels: codex.thoughtLevels,
          refreshing: false,
          refreshedAtMs: Date.now(),
          retryAtMs: null,
          error: null,
        }),
        agent_model_services: () => ({ revision: "", services: [], bindings: {} }),
        agent_probe: () => null,
        agent_commands: () => [],
        vcs_branch_info: () => ({ head: "main" }),
        vcs_branches: () => [],
      });
    },
    { codex, theme },
  );
}

const shots = process.env.OPENIDEA_TYPED_MODEL_SHOTS;

for (const theme of ["light", "dark"] as const) {
  test(`a model ID can be typed on the New Task page in ${theme}`, async ({ workbench: page }) => {
    await seed(page, theme);
    await page.evaluate(async () => {
      const storePath = "/src/features/agents/store.ts";
      const store = await import(/* @vite-ignore */ storePath);
      await store.connect();
      store.useAgents.setState({
        docked: null,
        homeOpen: false,
        sessionLocation: "editor",
        draft: store.savedDraft({ provider: "codex", config: {} }),
      });
      store.openHome();
    });
    const chip = page.getByRole("button", { name: "Model", exact: true });
    await chip.click();
    const popup = page.getByRole("dialog", { name: "Model", exact: true });
    await expect(popup.getByRole("option", { name: "GPT Sol" })).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/composer-list-${theme}.png`, animations: "disabled" });
    const search = popup.getByPlaceholder(PLACEHOLDER);
    await expect(search).toBeFocused();
    await page.keyboard.type("relay-glm-6");
    await expect(popup.getByRole("option", { name: 'Use "relay-glm-6"' })).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/composer-typed-${theme}.png`, animations: "disabled" });
    await page.keyboard.press("Enter");
    await expect(popup).toHaveCount(0);
    await expect(chip).toHaveText("relay-glm-6");
    const saved = (await ipcCalls(page, "settings_set")).filter((c) => c.key === "agents.customModels");
    expect(saved).toEqual([
      expect.objectContaining({ scope: "global", value: JSON.stringify({ codex: ["relay-glm-6"] }) }),
    ]);
    await chip.click();
    await expect(popup.getByRole("option", { name: "relay-glm-6" })).toHaveAttribute("aria-selected", "true");
    await expect(popup.getByRole("alert")).toHaveCount(0);
    if (shots) await page.screenshot({ path: `${shots}/composer-chosen-${theme}.png`, animations: "disabled" });
  });

  test(`a model ID can be typed as the default for new tasks in ${theme}`, async ({ workbench: page }) => {
    await seed(page, theme);
    await page.evaluate(async () => {
      const settings = "/src/features/settings/model/staging.ts";
      (await import(/* @vite-ignore */ settings)).openSettings("agents.list");
    });
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    const field = dialog.getByRole("region", { name: "New Tasks" }).getByRole("button", { name: "Model" });
    await field.scrollIntoViewIfNeeded();
    await field.click();
    await expect(page.getByRole("option", { name: "GPT Sol" })).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/settings-list-${theme}.png`, animations: "disabled" });
    const search = page.getByPlaceholder(PLACEHOLDER);
    await expect(search).toBeFocused();
    await page.keyboard.type("relay-glm-6");
    if (shots) await page.screenshot({ path: `${shots}/settings-typed-${theme}.png`, animations: "disabled" });
    await page.keyboard.press("Enter");
    await expect(field).toHaveText("relay-glm-6");
    await expect(field).toBeFocused();
    if (shots) await page.screenshot({ path: `${shots}/settings-chosen-${theme}.png`, animations: "disabled" });
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect
      .poll(async () =>
        Object.fromEntries((await ipcCalls(page, "settings_set")).map((c) => [c.key, JSON.parse(String(c.value))])),
      )
      .toMatchObject({
        "agents.defaults": { codex: { model: "relay-glm-6" } },
        "agents.customModels": { codex: ["relay-glm-6"] },
      });
    await expect(field).toHaveText("relay-glm-6");
  });
}
