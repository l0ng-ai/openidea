import type { AgentConfigOption, AgentProvider, AgentTask } from "../src/bindings";
import { expect, stubDesktop, test } from "./fixtures";

const mode: AgentConfigOption = {
  id: "mode",
  name: "Mode",
  description: null,
  category: "mode",
  current: "acceptEdits",
  via: "option",
  values: [
    { value: "default", name: "Default", description: null },
    { value: "acceptEdits", name: "Accept Edits", description: null },
    { value: "plan", name: "Plan", description: "Plan before making changes" },
  ],
};

const provider: AgentProvider = {
  id: "plan-provider",
  name: "Plan Provider",
  command: "plan",
  program: "plan",
  args: [],
  defaultProgram: null,
  defaultArgs: [],
  loginHint: null,
  commandOverridden: false,
  commandEditable: true,
  commandReadOnlyReason: null,
  installed: true,
  env: {},
  commands: [],
  source: { kind: "custom" },
  config: [mode],
  thoughtLevels: {},
};

const task: AgentTask = {
  id: "plan-mode",
  title: "Plan mode",
  provider: provider.id,
  status: "ready",
  isolation: "local",
  model: null,
  cwd: "/dev/acme-api",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: [mode],
  commands: [],
  usage: null,
  queue: [],
};

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: Plan in the Add Context menu toggles plan mode and offers turning it off`, async ({
    workbench: page,
  }, testInfo) => {
    await stubDesktop(page);
    await page.evaluate(
      async ({ theme, provider, task }) => {
        const storePath = "/src/features/agents/store.ts";
        const themePath = "/src/workbench/theme.ts";
        const store = await import(storePath);
        await (await import(themePath)).setTheme(theme);
        const tasks = new Map([[task.id, task]]);
        let channel: unknown;
        const handlers = window.__ipc.handlers;
        handlers.agent_subscribe = ({ onEvent }) => {
          channel = onEvent;
          return [...tasks.values()];
        };
        handlers.agent_providers = () => [provider];
        handlers.agent_refresh_models = () => ({
          provider: provider.id,
          config: provider.config,
          thoughtLevels: {},
          refreshing: false,
          refreshedAtMs: Date.now(),
          retryAtMs: null,
          error: null,
        });
        handlers.agent_probe = () => null;
        handlers.agent_commands = () => [];
        handlers.agent_entries = () => [];
        handlers.agent_changes = () => [];
        handlers.agent_grouped_changes = () => ({ uncommitted: [], commits: [] });
        handlers.vcs_branch_info = () => ({ head: "main" });
        handlers.vcs_branches = () => [];
        handlers.agent_set_config = async ({ task: id, option, value }) => {
          const previous = tasks.get(String(id))!;
          const updated = {
            ...previous,
            config: previous.config.map((entry) =>
              entry.id === option ? { ...entry, current: String(value) } : entry,
            ),
          };
          tasks.set(updated.id, updated);
          window.__ipc.send(channel, { type: "task", task: updated });
          return null;
        };
        handlers.agent_prompt = () => null;
        handlers.agent_interrupt = () => null;
        await store.connect();
        store.useAgents.setState({
          composers: new Map(),
          unread: new Set(),
          docked: null,
          homeOpen: false,
          sessionLocation: "editor",
        });
        store.openTask(task.id);
      },
      { theme, provider, task },
    );

    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Turn off plan mode" })).toBeHidden();

    await page.getByRole("button", { name: "Add Context" }).click();
    const menu = page.getByRole("menu", { name: "Add Context" });
    await menu.getByRole("menuitemcheckbox", { name: /^Plan/ }).click();
    await expect(page.getByRole("button", { name: "Turn off plan mode" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Turn off plan mode" })).toHaveCSS("color", /rgb/);
    await page
      .locator("[data-agent-composer]")
      .screenshot({ path: testInfo.outputPath(`plan-${theme}.png`), animations: "disabled" });

    await page.getByRole("button", { name: "Add Context" }).click();
    const activeMenu = page.getByRole("menu", { name: "Add Context" });
    const activePlan = activeMenu.getByRole("menuitemcheckbox", { name: /^Plan/ });
    await expect(activePlan).toHaveAttribute("aria-checked", "true");
    await page.screenshot({ path: testInfo.outputPath(`plan-menu-${theme}.png`), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(activeMenu).toBeHidden();
    await page.getByRole("button", { name: "Turn off plan mode" }).hover();
    await page
      .locator("[data-agent-composer]")
      .screenshot({ path: testInfo.outputPath(`plan-hover-${theme}.png`), animations: "disabled" });

    await page.getByRole("button", { name: "Turn off plan mode" }).click();
    await expect(page.getByRole("button", { name: "Turn off plan mode" })).toBeHidden();
    const current = await page.evaluate(async (id) => {
      const storePath = "/src/features/agents/store.ts";
      const store = await import(storePath);
      return store.useAgents
        .getState()
        .tasks.get(id)
        ?.config.find((o: AgentConfigOption) => o.category === "mode")?.current;
    }, task.id);
    expect(current).toBe("acceptEdits");
  });
}
