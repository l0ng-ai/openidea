import type { AgentTask } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const task: AgentTask = {
  id: "tool-paste-history",
  title: "Clipboard history",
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
  test(`${theme}: terminal and agent use the same clipboard history without changing ordinary paste`, async ({
    workbench: page,
  }, info) => {
    await stubDesktop(page);
    await page.evaluate(
      async ({ theme, task }) => {
        const commandsPath = "/src/platform/ipc.ts";
        const { commands } = await import(commandsPath);
        const handlers = window.__ipc.handlers;
        handlers.term_default_shell = () => "/bin/zsh";
        handlers.term_available_shells = () => ["/bin/zsh"];
        handlers.term_spawn = () => ({ id: 51, title: "zsh", pid: 51 });
        handlers.term_resize = () => null;
        handlers.term_write = () => null;
        handlers.term_is_busy = () => false;
        handlers.term_kill = () => null;
        handlers.clipboard_write_text = () => null;
        handlers.clipboard_file_list = () => [];
        commands.agentChanges = async () => ({ status: "ok", data: [] });
        const storePath = "/src/features/agents/store.ts";
        const agent = await import(storePath);
        agent.useAgents.setState({
          loaded: true,
          error: null,
          providers: [],
          tasks: new Map([[task.id, task]]),
          entries: new Map([[task.id, [{ type: "agent", text: "Reply" }]]]),
          composers: new Map(),
          unread: new Set(),
          docked: null,
          homeOpen: false,
          sessionLocation: "editor",
        });
        const themePath = "/src/workbench/theme.ts";
        await (await import(themePath)).setTheme(theme);
        agent.openTask(task.id);
        const layout = "/src/workbench/toolwindows/store.ts";
        (await import(layout)).showToolWindow("terminal", true);
      },
      { theme, task },
    );
    const terminal = page.getByRole("region", { name: "Terminal", exact: true });
    const input = terminal.locator(".xterm-helper-textarea");
    await expect(input).toBeFocused();
    await page.evaluate(async () => {
      const path = "/src/features/terminal/runtime.ts";
      const { activeSession } = await import(path);
      const term = activeSession().term;
      await new Promise<void>((resolve) => term.write("sample command", resolve));
      term.select(0, 0, "sample command".length);
    });
    await page.keyboard.press("Meta+c");
    await terminal
      .getByRole("tabpanel")
      .locator(".xterm")
      .click({ button: "right", position: { x: 80, y: 45 } });
    const menu = page.getByRole("menu", { name: "Context menu" });
    const history = menu.getByRole("menuitem", { name: /^Paste from History/ });
    const baseline = process.env.OPENIDEA_CAPTURE_BEFORE === "1";
    if (baseline) {
      await expect(history).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("terminal-before.png"), animations: "disabled" });
    } else {
      await expect(history).toBeEnabled();
      await page.screenshot({ path: info.outputPath("terminal-menu.png"), animations: "disabled" });
      await history.click();
      const dialog = page.getByRole("dialog", { name: "Choose Content to Paste" });
      await expect(dialog.getByRole("option", { name: /sample command/ })).toBeVisible();
      await page.screenshot({ path: info.outputPath("terminal-after.png"), animations: "disabled" });
      await dialog.getByRole("button", { name: "Paste", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(input).toBeFocused();
      await expect
        .poll(async () => (await ipcCalls(page, "term_write")).map(({ data }) => data))
        .toContain("sample command");
    }
    if (baseline) await page.keyboard.press("Escape");
    const box = page.getByRole("textbox", { name: "Message", exact: true }).filter({ visible: true });
    await box.click({ button: "right" });
    const agentMenu = page.getByRole("menu", { name: "Context menu" });
    const agentHistory = agentMenu.getByRole("menuitem", { name: /^Paste from History/ });
    if (baseline) {
      await expect(agentHistory).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("agent-before.png"), animations: "disabled" });
      return;
    }
    await expect(agentHistory).toBeVisible();
    await page.screenshot({ path: info.outputPath("agent-menu.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await box.click();
    await page.keyboard.press("Meta+Alt+Shift+v");
    const dialog = page.getByRole("dialog", { name: "Choose Content to Paste" });
    await expect(dialog.getByRole("option", { name: /sample command/ })).toBeVisible();
    await page.screenshot({ path: info.outputPath("agent-after.png"), animations: "disabled" });
    await dialog.getByRole("button", { name: "Paste as Plain Text" }).click();
    await expect(box).toHaveText("sample command");
    await expect(box).toBeFocused();
    expect(await ipcCalls(page, "agent_prompt")).toEqual([]);
  });
}
