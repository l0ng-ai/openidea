import type { AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const task: AgentTask = {
  id: "optimize-prompt",
  title: "Optimize prompt",
  provider: "codex",
  status: "ready",
  isolation: "local",
  model: "smart",
  cwd: "/dev/acme-api",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: ["model", "mode"].map((category) => {
    const value = category === "model" ? "smart" : "read-only";
    return {
      id: category,
      category,
      name: category,
      description: null,
      current: value,
      values: [{ value, name: value, description: null }],
      via: "option" as const,
    };
  }),
  commands: [],
  usage: null,
  queue: [],
};

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: Optimize Prompt sits left of Send and follows the draft`, async ({ workbench: page }, testInfo) => {
    await page.evaluate(
      async ({ task, theme }) => {
        const storePath = "/src/features/agents/store.ts";
        const themePath = "/src/workbench/theme.ts";
        const store = await import(storePath);
        await (await import(themePath)).setTheme(theme);
        const ipcPath = "/src/platform/ipc.ts";
        const { commands } = await import(ipcPath);
        const provider = {
          id: task.provider,
          name: "Codex",
          installed: true,
          config: task.config,
          source: { kind: "builtin" },
          commands: [],
          thoughtLevels: {},
          command: "codex",
          program: "codex",
          args: [],
          env: {},
        };
        const ok = (data: unknown) => ({ status: "ok", data });
        commands.agentProviders = async () => ok([provider]);
        commands.agentProbe = async () => ok(null);
        commands.agentChanges = async () => ok([]);
        commands.agentCreate = async (request: unknown) => {
          document.documentElement.dataset.optimizeRequest = JSON.stringify(request);
          return ok({ ...task, id: "rewrite", status: "running" });
        };
        commands.agentCancel = async () => ok(null);
        commands.agentDelete = async () => ok(null);
        commands.agentEntries = async (id: string) =>
          ok(id === "rewrite" ? [{ type: "agent", text: "Add a logout button in Settings." }] : []);
        store.useAgents.setState({
          loaded: true,
          providers: [provider],
          error: null,
          tasks: new Map([[task.id, task]]),
          entries: new Map([[task.id, []]]),
          sessionLocation: "editor",
        });
        store.openTask(task.id);
      },
      { task, theme },
    );

    const box = page.getByRole("textbox", { name: "Message", exact: true });
    const send = page.getByRole("button", { name: "Send" });
    const optimize = page.getByRole("button", { name: "Optimize Prompt" });
    await expect(optimize).toBeVisible();
    await expect(optimize).toBeDisabled();
    // The user finds it next to the send button, on its left.
    const sendBox = await send.boundingBox();
    const optimizeBox = await optimize.boundingBox();
    expect(sendBox && optimizeBox && optimizeBox.x < sendBox.x).toBe(true);

    await box.fill("add logout to the settings page");
    await expect(optimize).toBeEnabled();
    await page
      .locator("[data-agent-composer]")
      .screenshot({ path: testInfo.outputPath(`optimize-${theme}.png`), animations: "disabled" });
    await optimize.click();
    const cancel = page.getByRole("button", { name: "Cancel Prompt Optimization" });
    await expect(cancel).toHaveAttribute("aria-busy", "true");
    const request = await page.locator("html").getAttribute("data-optimize-request");
    expect(JSON.parse(request!)).toMatchObject({
      provider: "codex",
      ephemeral: true,
      promptOptimization: true,
      config: [
        { id: "model", value: "smart" },
        { id: "mode", value: "read-only" },
      ],
    });
    await cancel.click();
    await expect(optimize).toBeEnabled();
    await expect(box).toHaveText("add logout to the settings page");
    await optimize.click();
    await expect(cancel).toBeVisible();
    await page.evaluate(async () => {
      const storePath = "/src/features/agents/store.ts";
      const { useAgents } = await import(storePath);
      const tasks = new Map(useAgents.getState().tasks);
      useAgents.setState({
        tasks: tasks.set("rewrite", { ...useAgents.getState().tasks.get("rewrite"), status: "ready" }),
      });
    });
    await expect(box).toHaveText("Add a logout button in Settings.");
    await page.getByRole("button", { name: "Undo Prompt Optimization" }).click();
    await expect(box).toHaveText("add logout to the settings page");
  });
}
