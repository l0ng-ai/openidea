import { expect, stubDesktop, test } from "./fixtures";

test("member models pick a model and effort and go back to the default", async ({ workbench: page }, info) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const model = {
      id: "model",
      name: "Model",
      category: "model",
      description: null,
      current: "gpt-5",
      via: "option",
      values: [
        { value: "gpt-5", name: "GPT-5", description: null },
        { value: "gpt-5-mini", name: "GPT-5 Mini", description: null },
      ],
    };
    const effort = {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "thought_level",
      description: null,
      current: "medium",
      via: "option",
      values: ["low", "medium", "high"].map((v) => ({
        value: v,
        name: v[0]!.toUpperCase() + v.slice(1),
        description: null,
      })),
    };
    const codex = {
      id: "codex",
      name: "Codex",
      installed: true,
      config: [model],
      thoughtLevels: { "gpt-5": [effort] },
    };
    window.__ipc.handlers.agent_swarm_machines = () => [];
    window.__ipc.handlers.agent_providers = () => [
      codex,
      { id: "claude", name: "Claude Code", installed: true, config: [] },
    ];
    window.__ipc.handlers.agent_refresh_models = ({ provider }) => ({
      provider,
      config: provider === "codex" ? codex.config : [],
      thoughtLevels: provider === "codex" ? codex.thoughtLevels : {},
      refreshing: false,
      refreshedAtMs: Date.now(),
      retryAtMs: null,
      error: null,
    });
    const module = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ module);
    await executeAction("file.settings", "agents.swarm");
  });
  const staged = (key: string) =>
    page.evaluate(async (key) => {
      const module = "/src/features/settings/model/staging.ts";
      const { useSettingsDialog } = await import(/* @vite-ignore */ module);
      return (useSettingsDialog.getState().staged as Record<string, { value: unknown }>)[`global|${key}`]?.value;
    }, key);
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settings.getByText("No models reported by this agent yet")).toBeVisible();
  const modelChip = settings.getByRole("button", { name: "Model", exact: true });
  await expect(modelChip).toHaveText("Default");
  await modelChip.click();
  const modelPopup = page.getByRole("dialog", { name: "Model", exact: true });
  await modelPopup.getByRole("option", { name: "GPT-5", exact: true }).click();
  await expect(modelChip).toHaveText("GPT-5");
  expect(await staged("agents.swarm.memberModels")).toEqual({ codex: "gpt-5" });

  await settings.getByRole("button", { name: /^Model settings/ }).click();
  await page.getByRole("option", { name: "High", exact: true }).click();
  expect(await staged("agents.swarm.memberEfforts")).toEqual({ codex: "high" });
  await expect(settings.getByRole("button", { name: /^Model settings/ })).toHaveText("High");
  await settings.screenshot({ path: info.outputPath("01-chosen.png"), animations: "disabled" });

  await modelChip.click();
  await modelPopup.getByRole("option", { name: "Default", exact: true }).click();
  await expect(modelChip).toHaveText("Default");
  // Back to the saved (empty) value: nothing left staged.
  expect(await staged("agents.swarm.memberModels")).toBeUndefined();
  await settings.getByRole("button", { name: /^Model settings/ }).click();
  await page.getByRole("option", { name: "Default", exact: true }).click();
  expect(await staged("agents.swarm.memberEfforts")).toBeUndefined();
});
