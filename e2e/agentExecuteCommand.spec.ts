/** An execute card shows the unwrapped command, while its tooltip and Copy Command keep the raw line. */
import type { AgentEntry, AgentTask } from "../src/bindings";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const RAW = `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command 'git status --short'`;

const task: AgentTask = {
  id: "pwsh-command",
  title: "Repro task",
  provider: "codex",
  model: null,
  status: "ready",
  isolation: "local",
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
  capabilities: { fork: true, rollback: true, steer: true, images: true },
};

const entry = (fields: Partial<Extract<AgentEntry, { type: "tool" }>>): Extract<AgentEntry, { type: "tool" }> => ({
  type: "tool",
  id: "pwsh",
  title: "git status --short",
  kind: "execute",
  status: "completed",
  locations: [],
  diffs: [],
  output: null,
  ...fields,
});

async function showEntry(page: Page, tool: AgentEntry) {
  const entries: AgentEntry[] = [
    { type: "user", text: "Check the working tree.", attachments: [], sentMs: 1000, doneMs: 2000, steered: false },
    tool,
    { type: "agent", text: "The working tree is clean." },
  ];
  await page.evaluate(
    async ({ task, entries }) => {
      const storePath = "/src/features/agents/store.ts";
      const projectPath = "/src/platform/project.ts";
      const ipcPath = "/src/platform/ipc.ts";
      const store = await import(storePath);
      const { useProject } = await import(projectPath);
      const { commands } = await import(ipcPath);
      commands.agentConversation = async () => ({ status: "ok", data: { entries, images: [] } });
      useProject.setState({ settings: { agents: { toolCalls: "grouped" } } });
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([[task.id, entries]]),
        unread: new Set(),
      });
      store.openTaskInEditorLocation(task.id);
    },
    { task, entries },
  );
}

test("shows the unwrapped command and keeps the raw line for the tooltip and Copy Command", async ({
  workbench: page,
  context,
}) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await showEntry(page, entry({ command: "git status --short", rawCommand: RAW }));

  const header = page.getByTitle(RAW);
  await expect(header).toBeVisible();
  await expect(header).toHaveText("git status --short");
  await page.getByRole("button", { name: "Copy Command", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(RAW);
  await page.screenshot({ path: "test-results/execute-command-after.png", animations: "disabled" });
});

test("a row saved before rawCommand existed still shows its stored command", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await showEntry(page, entry({ command: RAW }));
  // What main renders for the persisted entry: the raw command, whose title is the whole line.
  await expect(page.getByTitle(RAW)).toHaveText(RAW);
  await page.screenshot({ path: "test-results/execute-command-before.png", animations: "disabled" });
});
