import type { AgentTask } from "../src/bindings";
import { expect, stubDesktop, test } from "./fixtures";

const task: AgentTask = {
  id: "session-swarm",
  title: "Refactor auth flow",
  provider: "claude",
  status: "ready",
  isolation: "local",
  model: "claude-sonnet-4-6",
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
  swarm: null,
  remote: null,
};

test("an ongoing conversation can start a Swarm from the Add menu or /swarm", async ({ workbench: page }, info) => {
  await stubDesktop(page);
  await page.evaluate(async (task) => {
    const sent: unknown[] = [];
    (window as unknown as { __sentPrompts: unknown[] }).__sentPrompts = sent;
    window.__ipc.handlers.agent_swarm_available = () => true;
    window.__ipc.handlers.agent_swarm_machines = () => [];
    window.__ipc.handlers.agent_changes = () => [];
    window.__ipc.handlers.agent_commands = () => [];
    window.__ipc.handlers.agent_mcp_list = () => [];
    window.__ipc.handlers.agent_mcp_discover_sources = () => [];
    window.__ipc.handlers.agent_skills_list = () => [];
    window.__ipc.handlers.agent_memory_list = () => ({ entries: [], providers: [], workspaceTrusted: true });
    window.__ipc.handlers.agent_prompt = (args) => {
      sent.push(args);
      return null;
    };
    const storePath = "/src/features/agents/store.ts";
    const store = await import(/* @vite-ignore */ storePath);
    store.useAgents.setState({
      loaded: true,
      error: null,
      providers: [
        { id: "claude", name: "Claude Code", installed: true, config: [], commands: [] },
        { id: "codex", name: "Codex", installed: true, config: [], commands: [] },
      ],
      tasks: new Map([[task.id, task]]),
      entries: new Map([
        [
          task.id,
          [
            { type: "user", text: "Let's plan the auth refactor across backend and UI.", attachments: [], images: [] },
            { type: "agent", text: "We can split this into token validation, session storage, and UI wiring." },
          ],
        ],
      ]),
      composers: new Map(),
      unread: new Set(),
      docked: null,
      homeOpen: false,
      sessionLocation: "editor",
    });
    store.openTask(task.id);
  }, task);

  const composer = page.locator("[data-agent-composer]");
  await expect(composer).toBeVisible();

  await page.getByRole("button", { name: "Add Context", exact: true }).click();
  const swarmItem = page.getByRole("menuitemcheckbox", { name: "Swarm", exact: true });
  await expect(swarmItem).toBeVisible();
  await page.screenshot({ path: info.outputPath("01-add-menu-light.png"), animations: "disabled" });

  await swarmItem.click();
  const chip = composer.getByRole("button", { name: "Swarm", exact: true });
  await expect(chip).toHaveAttribute("aria-pressed", "true");

  const editor = composer.getByRole("textbox", { name: "Message", exact: true });
  await editor.click();
  await page.keyboard.type("Split this across backend and UI");
  const submit = composer.getByRole("button", { name: "Start Swarm", exact: true });
  await expect(submit).toBeEnabled();
  await composer.screenshot({ path: info.outputPath("02-swarm-active-light.png"), animations: "disabled" });

  await page.evaluate(async () => {
    const themePath = "/src/workbench/theme.ts";
    await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await composer.screenshot({ path: info.outputPath("03-swarm-active-dark.png"), animations: "disabled" });

  await submit.click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __sentPrompts: unknown[] }).__sentPrompts.length))
    .toBe(1);
  const firstPrompt = await page.evaluate(() => (window as unknown as { __sentPrompts: unknown[] }).__sentPrompts[0]);
  expect(firstPrompt).toMatchObject({
    task: task.id,
    now: false,
    prompt: { text: "Split this across backend and UI", swarm: true },
  });

  // Typing `/swarm` also turns on Swarm and strips the prefix on send.
  await editor.click();
  await page.keyboard.type("/swarm run tests in parallel");
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await submit.click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __sentPrompts: unknown[] }).__sentPrompts.length))
    .toBe(2);
  const secondPrompt = await page.evaluate(() => (window as unknown as { __sentPrompts: unknown[] }).__sentPrompts[1]);
  expect(secondPrompt).toMatchObject({
    task: task.id,
    now: false,
    prompt: { text: "run tests in parallel", swarm: true },
  });
});
