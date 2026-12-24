import type { Locator, Page } from "@playwright/test";
import type { AgentTask } from "../src/bindings";
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";
const shots = process.env.OPENIDEA_SEND_SHOTS;

type Desk = { __typed: string[]; __agents: { id: number; agent: string; cwd: string }[] };

/** A terminal tab whose PTY (id 1) runs an agent's prompt, next to an open file. */
async function setup(page: Page, task?: Partial<AgentTask>): Promise<{ editor: Locator; terminal: Locator }> {
  await stubDesktop(page);
  await page.evaluate(
    async ({ root, task }) => {
      const desk = window as unknown as Desk;
      desk.__typed = [];
      desk.__agents = [{ id: 1, agent: "claude", cwd: root }];
      const handlers = window.__ipc.handlers;
      let id = 0;
      handlers.term_default_shell = () => "/bin/zsh";
      handlers.term_available_shells = () => ["/bin/zsh"];
      handlers.term_spawn = () => ({ id: ++id, title: "zsh", pid: id });
      handlers.term_resize = () => null;
      handlers.term_write = (args: unknown) => {
        desk.__typed.push((args as { data: string }).data);
        return null;
      };
      handlers.term_is_busy = () => true;
      handlers.term_kill = () => null;
      handlers.term_agents = () => desk.__agents;
      // Vite modules of the page, not of Playwright's Node process.
      const storePath = "/src/features/agents/store.ts";
      const layoutPath = "/src/workbench/toolwindows/store.ts";
      const { useAgents } = await import(storePath);
      useAgents.setState({
        loaded: true,
        providers: [],
        tasks: new Map(task ? [[task.id, task]] : []),
        entries: new Map(task ? [[task.id, []]] : []),
        composers: new Map(),
        lastComposer: task?.id ?? "home",
        homeOpen: false,
        docked: null,
      });
      const layout = await import(layoutPath);
      layout.setToolWindowSize("bottom", 260);
      layout.showToolWindow("terminal", true);
    },
    { root: ROOT, task },
  );
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await page.evaluate(async () => {
    const path = "/src/features/terminal/runtime.ts";
    const { activeSession } = await import(path);
    await new Promise<void>((done) =>
      activeSession().term.write("$ claude\r\n\r\n\x1b[1mstand-in agent\x1b[0m\r\n\x1b[?2004h> ", done),
    );
  });
  return { editor: await openFromTree(page, "README.md"), terminal };
}

const typed = (page: Page) => page.evaluate(() => (window as unknown as Desk).__typed);

async function sendSelection(page: Page, editor: Locator) {
  const line = editor.locator(".cm-line").first();
  await line.click({ clickCount: 3 });
  await line.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Send to Agent" }).click();
}

test("types the selection into the only agent, in a terminal, and focuses it", async ({ workbench: page }) => {
  const { editor, terminal } = await setup(page);
  const line = editor.locator(".cm-line").first();
  await line.click({ clickCount: 3 });
  await line.click({ button: "right" });
  if (shots) await page.screenshot({ path: `${shots}/1-menu.png`, animations: "disabled" });
  await page.getByRole("menuitem", { name: "Send to Agent" }).click();
  await expect.poll(() => typed(page)).toEqual(["\x1b[200~@README.md#L1 \x1b[201~"]);
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  if (shots) {
    // The stand-in echoes what it was given, as an agent's input does.
    await page.evaluate(async () => {
      const path = "/src/features/terminal/runtime.ts";
      const { activeSession } = await import(path);
      await new Promise<void>((done) => activeSession().term.write("@README.md#L1 ", done));
    });
    await page.screenshot({ path: `${shots}/2-typed.png`, animations: "disabled" });
  }
});

test("with an agent task too, a popup asks by keyboard and offers the last target first", async ({
  workbench: page,
}) => {
  const { editor, terminal } = await setup(page, {
    id: "task",
    title: "Fix the login form",
    provider: "codex",
    status: "ready",
    isolation: "local",
    cwd: ROOT,
    config: [],
    commands: [],
    queue: [],
    createdMs: 0,
    updatedMs: 0,
  });
  await sendSelection(page, editor);
  const menu = page.getByRole("menu", { name: "Send to Agent" });
  const rows = menu.getByRole("menuitem");
  await expect(rows).toHaveText([/Fix the login form/, /Claude Code — Local/]);
  await expect(rows.first()).toBeFocused();
  for (const theme of shots ? ["dark", "light"] : []) {
    await page.evaluate(async (theme) => {
      const path = "/src/workbench/theme.ts";
      (await import(path)).previewTheme(theme);
    }, theme);
    await page.screenshot({ path: `${shots}/3-choose-${theme}.png`, animations: "disabled" });
  }
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect.poll(() => typed(page)).toEqual(["\x1b[200~@README.md#L1 \x1b[201~"]);
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();

  await sendSelection(page, editor);
  await expect(rows).toHaveText([/Claude Code — Local/, /Fix the login form/]);
  // The agent exits while the popup is open: nothing reaches the shell.
  await page.evaluate(() => ((window as unknown as Desk).__agents = []));
  await page.keyboard.press("Enter");
  await expect(page.getByText("Claude Code is no longer running in this terminal")).toBeVisible();
  expect(await typed(page)).toHaveLength(1);
  if (shots) await page.screenshot({ path: `${shots}/4-exited.png`, animations: "disabled" });
});
