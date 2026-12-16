import type { Page } from "@playwright/test";
import type { AgentTask } from "../src/bindings";
import { expect, openFromTree, test } from "./fixtures";

const task: AgentTask = {
  id: "send-key-task",
  title: "Send key task",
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

async function seed(page: Page, placement: "editor" | "toolWindow", preset: string) {
  await page.evaluate(
    async ({ task, placement, preset }) => {
      // These modules must load in the browser's Vite realm, not Playwright's Node process.
      const storePath = "/src/features/agents/store.ts";
      const ipcPath = "/src/platform/ipc.ts";
      const keymapPath = "/src/platform/keymap.ts";
      const store = await import(storePath);
      const { commands } = await import(ipcPath);
      commands.agentChanges = async () => ({ status: "ok", data: [] });
      document.documentElement.dataset.agentPromptCount = "0";
      commands.agentPrompt = async () => {
        const root = document.documentElement;
        root.dataset.agentPromptCount = String(Number(root.dataset.agentPromptCount) + 1);
        return { status: "ok", data: null };
      };
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([[task.id, []]]),
        composers: new Map(),
        unread: new Set(),
        docked: null,
        homeOpen: false,
        sessionLocation: placement,
      });
      store.openTask(task.id);
      (await import(keymapPath)).applyKeymapSettings(preset, {});
    },
    { task, placement, preset },
  );
}

const messageBox = (page: Page) =>
  page.getByRole("textbox", { name: "Message", exact: true }).filter({ visible: true });

for (const [preset, send] of [
  ["intellij-windows", "Control+Enter"],
  ["intellij-macos", "Meta+Enter"],
] as const) {
  for (const placement of ["toolWindow", "editor"] as const) {
    test(`${preset} (${placement}): ${send} in the composer after Send to Agent sends, the editor keeps its text`, async ({
      workbench: page,
    }) => {
      const editor = await openFromTree(page, "README.md");
      await seed(page, placement, preset);
      const tab = page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab", { name: "README.md" });
      await tab.click();
      const content = editor.locator(".cm-content");
      const before = await content.innerText();
      const line = editor.locator(".cm-line").first();
      await line.click({ clickCount: 3 });
      await line.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Send to Agent" }).click();

      const box = messageBox(page);
      // The reference chip is clickable and can occupy the middle of the field.
      await box.focus();
      await expect(box).toBeFocused();
      await page.keyboard.insertText(" explain this");
      await page.keyboard.press(send);

      await expect(page.locator("html")).toHaveAttribute("data-agent-prompt-count", "1");
      if (placement === "editor") await tab.click();
      expect(await content.innerText()).toBe(before);
    });
  }
}

test("open file context follows the editor and can be removed by keyboard", async ({ workbench: page }) => {
  await openFromTree(page, "README.md");
  await seed(page, "toolWindow", "intellij-windows");
  const remove = page.getByRole("button", { name: "Remove Open File" });
  const box = messageBox(page);
  await expect(remove).toBeVisible();
  await expect(remove.locator("..")).toHaveAttribute("title", "README.md");
  await box.focus();
  await page.keyboard.press("Backspace");
  await expect(remove).toHaveCount(0);
  await page.keyboard.insertText("explain");
  await page.keyboard.press("Control+Enter");
  await expect(page.locator("html")).toHaveAttribute("data-agent-prompt-count", "1");
  await expect(remove).toHaveCount(0);
  await openFromTree(page, "App.tsx");
  await expect(remove.locator("..")).toHaveAttribute("title", "App.tsx");
  await remove.focus();
  await page.keyboard.press("Enter");
  await expect(remove).toHaveCount(0);
  await expect(box).toBeFocused();
});
