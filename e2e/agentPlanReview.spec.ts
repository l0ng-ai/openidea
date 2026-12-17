import type { AgentConfigOption, AgentProvider, AgentTask } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const mode: AgentConfigOption = {
  id: "mode",
  name: "Mode",
  description: null,
  category: "mode",
  current: "default",
  via: "option",
  values: [
    { value: "default", name: "Default", description: null },
    { value: "acceptEdits", name: "Accept Edits", description: null },
  ],
};

const provider: AgentProvider = {
  id: "plan-review-provider",
  name: "Plan Review Provider",
  command: "plan-review",
  program: "plan-review",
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
  id: "plan-review",
  title: "Plan review",
  provider: provider.id,
  status: "ready",
  isolation: "local",
  model: "hy4",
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
  test(`${theme}: the plan card opens the plan document and refines or executes the plan`, async ({
    workbench: page,
  }, testInfo) => {
    await stubDesktop(page);
    await page.evaluate(
      async ({ theme, provider, task }) => {
        const storePath = "/src/features/agents/store.ts";
        const themePath = "/src/workbench/theme.ts";
        const modelPath = "/src/features/agents/composerModel.ts";
        const store = await import(storePath);
        const { PLAN_MODE_PROMPT } = await import(modelPath);
        await (await import(themePath)).setTheme(theme);
        const entries = [
          {
            type: "user",
            text: `${PLAN_MODE_PROMPT}\n\nUpdate the README`,
            attachments: [],
            images: [],
            sentMs: 1,
            doneMs: 2,
            steered: false,
          },
          { type: "agent", text: "# Context\n\nUpdate the README.\n\n# Steps\n\n1. Edit README.md.\n2. Run tests." },
        ];
        const tasks = new Map([[task.id, task]]);
        const handlers = window.__ipc.handlers;
        handlers.agent_subscribe = () => [...tasks.values()];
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
        handlers.agent_entries = () => entries;
        handlers.agent_changes = () => [];
        handlers.agent_grouped_changes = () => ({ uncommitted: [], commits: [] });
        handlers.vcs_branch_info = () => ({ head: "main" });
        handlers.vcs_branches = () => [];
        handlers.agent_prompt = () => null;
        handlers.agent_interrupt = () => null;
        await store.connect();
        store.useAgents.setState({
          composers: new Map([
            [
              task.id,
              { targetProvider: undefined, targetConfig: undefined, text: "", files: [], images: [], planMode: true },
            ],
          ]),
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
    const card = page.getByTestId("plan-card");
    await expect(card).toBeVisible();
    await expect(card.getByText("Implement this plan?")).toBeVisible();
    await expect(card.getByText("Execute the plan")).toBeVisible();
    await expect(card.getByText("Execute in goal mode")).toBeVisible();

    const planDoc = page.getByTestId("plan-document");
    await expect(planDoc).toBeVisible();
    await expect(planDoc.getByRole("heading", { name: "Context" })).toBeVisible();
    await expect(planDoc.getByText("Edit README.md.")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`plan-review-${theme}.png`), animations: "disabled" });

    await card.getByPlaceholder("Tell the agent how the plan should change…").fill("Also update CHANGELOG");
    await card.getByRole("button", { name: "Send plan changes" }).click();
    await expect.poll(async () => (await ipcCalls(page, "agent_prompt")).length).toBeGreaterThan(0);
    const refined = (await ipcCalls(page, "agent_prompt")).at(-1)?.prompt as { text: string };
    expect(refined.text).toContain("Also update CHANGELOG");
    expect(refined.text).toContain("You are in plan mode.");

    await card.getByRole("button", { name: /Execute the plan/ }).click();
    await expect.poll(async () => (await ipcCalls(page, "agent_prompt")).length).toBeGreaterThan(1);
    const executed = (await ipcCalls(page, "agent_prompt")).at(-1)?.prompt as { text: string };
    expect(executed.text).toBe("Execute the plan you just created.");
    await expect(card).toBeHidden();
  });
}
