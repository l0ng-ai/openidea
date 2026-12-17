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
  id: "goal-provider",
  name: "Goal Provider",
  command: "goal",
  program: "goal",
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
  id: "goal-task",
  title: "Goal task",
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
  test(`${theme}: goal mode starts, continues across turns, completes, and keeps the plan-card entry`, async ({
    workbench: page,
  }, testInfo) => {
    await stubDesktop(page);
    await page.evaluate(
      async ({ provider, task, theme }) => {
        const storePath = "/src/features/agents/store.ts";
        const themePath = "/src/workbench/theme.ts";
        const store = await import(storePath);
        await (await import(themePath)).setTheme(theme);
        const tasks = new Map([[task.id, task]]);
        let channel: unknown;
        const handlers = window.__ipc.handlers;
        handlers.agent_subscribe = ({ onEvent }) => {
          channel = onEvent;
          Object.assign(window, { __agentChannel: channel });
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
        handlers.agent_prompt = () => null;
        handlers.agent_interrupt = () => null;
        await store.connect();
        store.useAgents.setState({
          composers: new Map(),
          goals: new Map(),
          entries: new Map([[task.id, []]]),
          unread: new Set(),
          docked: null,
          homeOpen: false,
          sessionLocation: "editor",
        });
        store.openTask(task.id);
      },
      { provider, task, theme },
    );

    const box = page.getByRole("textbox", { name: "Message", exact: true });
    await expect(box).toBeVisible();
    await page.getByRole("button", { name: "Add Context" }).click();
    const menu = page.getByRole("menu", { name: "Add Context" });
    await menu.getByRole("menuitemcheckbox", { name: /^Goal/ }).click();
    await expect(page.getByRole("button", { name: "Turn off goal mode" })).toBeVisible();

    await box.fill("Ship the release");
    await box.press("Enter");
    await expect.poll(async () => (await ipcCalls(page, "agent_prompt")).length).toBe(1);
    const started = (await ipcCalls(page, "agent_prompt")).at(-1)?.prompt as { text: string };
    expect(started.text).toContain("You are in goal mode.");
    expect(started.text).toContain("Ship the release");

    const card = page.getByTestId("goal-card");
    await expect(card).toBeVisible();
    await expect(card.getByText("Ship the release")).toBeVisible();
    await expect(card.getByText("In progress")).toBeVisible();
    await expect(card.getByText("1/20")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`goal-active-${theme}.png`), animations: "disabled" });

    // A finished turn without the completion marker continues the goal.
    await page.evaluate(
      async ({ task, startedText }) => {
        const storePath = "/src/features/agents/store.ts";
        const store = (await import(storePath)) as typeof import("../src/features/agents/store");
        const channel = (window as unknown as { __agentChannel: (event: unknown) => void }).__agentChannel;
        const running = { ...task, status: "running" as const };
        store.useAgents.setState((s) => ({
          tasks: new Map(s.tasks).set(task.id, running),
          entries: new Map(s.entries).set(task.id, [
            { type: "user", text: startedText, attachments: [], images: [], sentMs: 1, doneMs: 2, steered: false },
            { type: "agent", text: "Working on it." },
          ]),
        }));
        window.__ipc.send(channel, { type: "task", task: { ...task, status: "ready" } });
      },
      { task, startedText: started.text },
    );
    await expect.poll(async () => (await ipcCalls(page, "agent_prompt")).length).toBe(2);
    const continued = (await ipcCalls(page, "agent_prompt")).at(-1)?.prompt as { text: string };
    expect(continued.text).toContain("Continue working toward the goal:");
    expect(continued.text).toContain("Ship the release");
    await expect(card.getByText("2/20")).toBeVisible();

    // The completion marker ends the loop.
    await page.evaluate(
      async ({ task }) => {
        const storePath = "/src/features/agents/store.ts";
        const store = (await import(storePath)) as typeof import("../src/features/agents/store");
        const channel = (window as unknown as { __agentChannel: (event: unknown) => void }).__agentChannel;
        const running = { ...task, status: "running" as const };
        store.useAgents.setState((s) => {
          const entries = [...(s.entries.get(task.id) ?? [])];
          entries.push({ type: "agent", text: "Done.\n\n<!-- openidea:goal-complete -->" });
          return {
            tasks: new Map(s.tasks).set(task.id, running),
            entries: new Map(s.entries).set(task.id, entries),
          };
        });
        window.__ipc.send(channel, { type: "task", task: { ...task, status: "ready" } });
      },
      { task },
    );
    await expect(card.getByText("Completed")).toBeVisible();
    expect((await ipcCalls(page, "agent_prompt")).length).toBe(2);
    await page.screenshot({ path: testInfo.outputPath(`goal-complete-${theme}.png`), animations: "disabled" });

    // Editing and deleting the goal from the panel.
    await card.getByRole("button", { name: "Edit goal" }).click();
    await card.getByRole("textbox", { name: "Goal objective" }).fill("Ship the release safely");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByText("Ship the release safely")).toBeVisible();
    await card.getByRole("button", { name: "Delete goal" }).click();
    await expect(card).toBeHidden();
  });
}

test("Execute in goal mode from the plan card starts a real goal", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ provider, task }) => {
      const storePath = "/src/features/agents/store.ts";
      const store = await import(storePath);
      const modelPath = "/src/features/agents/composerModel.ts";
      const { PLAN_MODE_PROMPT } = await import(modelPath);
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
        { type: "agent", text: "# Plan\n\n1. Edit README.md.\n2. Run tests." },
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
            {
              targetProvider: undefined,
              targetConfig: undefined,
              text: "",
              files: [],
              images: [],
              planMode: true,
            },
          ],
        ]),
        goals: new Map(),
        entries: new Map([[task.id, entries]]),
        unread: new Set(),
        docked: null,
        homeOpen: false,
        sessionLocation: "editor",
      });
      store.openTask(task.id);
    },
    { provider, task },
  );

  const card = page.getByTestId("plan-card");
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: /Execute in goal mode/ }).click();
  await expect.poll(async () => (await ipcCalls(page, "agent_prompt")).length).toBe(1);
  const prompt = (await ipcCalls(page, "agent_prompt")).at(-1)?.prompt as { text: string };
  expect(prompt.text).toContain("You are in goal mode.");
  expect(prompt.text).toContain("Execute the plan you just created.");
  const goal = page.getByTestId("goal-card");
  await expect(goal).toBeVisible();
  await expect(goal.getByText("Execute the plan you just created.")).toBeVisible();
  await expect(goal.getByText("1/20")).toBeVisible();
});

test("paused goal controls resume, pause and delete", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ provider, task }) => {
      const storePath = "/src/features/agents/store.ts";
      const store = await import(storePath);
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
      handlers.agent_entries = () => [];
      handlers.agent_changes = () => [];
      handlers.agent_grouped_changes = () => ({ uncommitted: [], commits: [] });
      handlers.vcs_branch_info = () => ({ head: "main" });
      handlers.vcs_branches = () => [];
      handlers.agent_prompt = () => null;
      handlers.agent_interrupt = () => null;
      await store.connect();
      store.useAgents.setState({
        composers: new Map(),
        goals: new Map([
          [
            task.id,
            {
              objective: "Initial goal",
              status: "paused",
              rounds: 2,
              maxRounds: 20,
              startedAtMs: Date.now() - 60_000,
              updatedAtMs: Date.now(),
            },
          ],
        ]),
        entries: new Map([[task.id, []]]),
        unread: new Set(),
        docked: null,
        homeOpen: false,
        sessionLocation: "editor",
      });
      store.openTask(task.id);
    },
    { provider, task },
  );

  const card = page.getByTestId("goal-card");
  await expect(card).toBeVisible();
  await expect(card.getByText("Paused")).toBeVisible();
  await card.getByRole("button", { name: "Resume goal" }).click();
  await expect.poll(async () => (await ipcCalls(page, "agent_prompt")).length).toBe(1);
  const resumed = (await ipcCalls(page, "agent_prompt")).at(-1)?.prompt as { text: string };
  expect(resumed.text).toContain("Continue working toward the goal:");
  await expect(card.getByText("In progress")).toBeVisible();
  await expect(card.getByText("3/20")).toBeVisible();

  await card.getByRole("button", { name: "Pause goal" }).click();
  await expect(card.getByText("Paused")).toBeVisible();
  await card.getByRole("button", { name: "Delete goal" }).click();
  await expect(card).toBeHidden();
});
