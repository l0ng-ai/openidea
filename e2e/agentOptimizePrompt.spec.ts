import type { AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const task: AgentTask = {
  id: "optimize-prompt",
  title: "Optimize prompt",
  provider: "codex",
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
  config: [],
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
        store.useAgents.setState({
          loaded: true,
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
  });
}
