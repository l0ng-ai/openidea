import type { AgentProvider } from "../src/bindings";
import { expect, stubDesktop, test } from "./fixtures";

const shots = process.env.OPENIDEA_AGENT_VISIBILITY_SHOTS;

for (const theme of ["light", "dark"]) {
  test(`hides an installed agent from new tasks and restores it in ${theme}`, async ({ workbench: page }) => {
    await stubDesktop(page);
    await page.evaluate(async (theme) => {
      const themePath = "/src/workbench/theme.ts";
      (await import(/* @vite-ignore */ themePath)).previewTheme(theme);
      const providers = ["Gemini CLI", "Codex", "Claude Code"].map((name): AgentProvider => {
        const id = name.split(" ")[0]!.toLowerCase();
        return {
          name,
          id,
          command: id,
          program: id,
          args: [],
          defaultProgram: id,
          defaultArgs: [],
          loginHint: null,
          commandOverridden: false,
          commandEditable: true,
          commandReadOnlyReason: null,
          installed: true,
          env: {},
          config: [],
          commands: [],
          source: { kind: "builtin" },
        };
      });
      Object.assign(window.__ipc.handlers, {
        settings_get_global: () => ({}),
        agent_registry_list: () => ({ agents: [], warning: null }),
        agent_subscribe: () => [],
        agent_providers: () => providers,
        agent_probe: () => null,
        agent_commands: () => [],
        agent_model_services: () => ({ revision: "", services: [], bindings: {} }),
      });
      const storePath = "/src/features/agents/store.ts";
      const store = await import(/* @vite-ignore */ storePath);
      await store.connect();
      store.updateDraft({ provider: "gemini", config: { model: "gemini-only" } });
      store.openHome("Keep this draft");
    }, theme);
    const settingsPath = "/src/features/settings/model/staging.ts";
    const open = () =>
      page.evaluate(async (path) => (await import(/* @vite-ignore */ path)).openSettings("agents.list"), settingsPath);
    const settings = page.getByRole("dialog", { name: "Settings", exact: true });
    const checkbox = settings.getByRole("checkbox", { name: "Show in agent pickers" });
    const picker = page.getByRole("button", { name: "Agent", exact: true });
    const gemini = page.getByRole("option", { name: "Gemini CLI" });
    const shot = async (step: string) => {
      if (shots) await page.screenshot({ path: `${shots}/${theme}-${step}.png`, animations: "disabled" });
    };
    await picker.click();
    await expect(gemini).toBeVisible();
    await shot("picker");
    await page.keyboard.press("Escape");
    await open();
    await expect(settings.getByRole("region", { name: "Gemini CLI" })).toBeVisible();
    await shot("settings");
    await expect(checkbox).toBeChecked();
    await checkbox.focus();
    await page.keyboard.press("Space");
    await expect(checkbox).not.toBeChecked();
    await shot("hidden");
    await settings.getByRole("button", { name: "OK", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveText("Keep this draft");
    await picker.click();
    await expect(page.getByRole("option", { name: "Codex" })).toHaveAttribute("aria-selected", "true");
    await expect(gemini).toHaveCount(0);
    await shot("filtered");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Choose Agent", exact: true }).click();
    await expect(page.getByRole("menuitemcheckbox", { name: "Codex" })).toBeChecked();
    await expect(page.getByRole("menuitemcheckbox", { name: "Gemini CLI" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 820, height: 760 });
    await open();
    await expect(checkbox).not.toBeChecked();
    await shot("narrow");
    await checkbox.check();
    await settings.getByRole("button", { name: "Cancel", exact: true }).click();
    await open();
    await expect(checkbox).not.toBeChecked();
    await checkbox.check();
    await settings.getByRole("button", { name: "OK", exact: true }).click();
    await picker.click();
    await expect(gemini).toBeVisible();
  });
}
