import type { Page } from "@playwright/test";
import type { AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const TASK: AgentTask = {
  id: "subagent-details",
  title: "Subagent details",
  provider: "claude",
  status: "ready",
  isolation: "local",
  model: "claude-sonnet-5-5",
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

const DESCRIPTION = "Trace how a remote session restores its workspace after reconnecting";

async function evidence(page: Page, name: string) {
  const dir = process.env.OPENIDEA_EVIDENCE_DIR;
  if (dir) await page.screenshot({ path: `${dir}/${name}`, animations: "disabled" });
}

async function renderRunningSubagent(page: Page, startedMs: number) {
  await page.evaluate(
    async ({ task, description, startedMs }) => {
      const storePath = "/src/features/agents/store.ts";
      const store = await import(/* @vite-ignore */ storePath);
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([
          [
            task.id,
            [
              {
                type: "subagent",
                id: "agent-1",
                title: "Explorer",
                description,
                status: "running",
                error: null,
                prompt: null,
                reply: null,
                tools: 3,
                activity: "Read lib.rs",
                model: "claude-sonnet-5-5",
                context: { used: 50_000, size: 200_000 },
                startedMs,
                endedMs: null,
                cancellable: false,
              },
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
    },
    { task: TASK, description: DESCRIPTION, startedMs },
  );
  const composer = page.locator("[data-agent-composer]");
  await expect(composer).toBeVisible();
}

test("a running subagent's chip shows its model and opens its details from the mouse and keyboard", async ({
  workbench: page,
}) => {
  await renderRunningSubagent(page, Date.now() - 134_000);
  const details = page.getByRole("button", { name: `Subagent Info for ${DESCRIPTION}` });
  await expect(details).toHaveText(/Sonnet 5\.5 · \d+m \d+s/);
  await evidence(page, "after-chip-light.png");

  await details.click();
  const dialog = page.getByRole("dialog", { name: "Subagent Info" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Sonnet 5.5");
  await expect(dialog).toContainText("50k / 200k tokens");
  await expect(dialog).toContainText("25%");
  await expect(dialog).toContainText("Elapsed");
  await expect(dialog).toContainText("Tool calls");
  await expect(dialog).toContainText("3");
  await expect(dialog).toContainText("Current activity");
  await expect(dialog).toContainText("Read lib.rs");
  await evidence(page, "after-popup-light.png");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(details).toBeFocused();

  await details.focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await expect(dialog).toBeFocused();

  await page.evaluate(async () => {
    const themePath = "/src/workbench/theme.ts";
    await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await evidence(page, "after-popup-dark.png");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await evidence(page, "after-chip-dark.png");
});

test("a chip with unreported values shows only a token count without a percentage", async ({ workbench: page }) => {
  await renderRunningSubagent(page, Date.now() - 10_000);
  await page.evaluate(
    async ({ taskId, description }) => {
      const storePath = "/src/features/agents/store.ts";
      const store = await import(/* @vite-ignore */ storePath);
      store.useAgents.setState({
        entries: new Map([
          [
            taskId,
            [
              {
                type: "subagent",
                id: "agent-1",
                title: "Explorer",
                description,
                status: "running",
                error: null,
                prompt: null,
                reply: null,
                tools: 0,
                activity: null,
                model: null,
                context: { used: 23_715, size: null },
                startedMs: null,
                endedMs: null,
                cancellable: false,
              },
            ],
          ],
        ]),
      });
    },
    { taskId: TASK.id, description: DESCRIPTION },
  );
  const details = page.getByRole("button", { name: `Subagent Info for ${DESCRIPTION}` });
  await expect(details).not.toHaveText(/ · /);
  await details.click();
  const dialog = page.getByRole("dialog", { name: "Subagent Info" });
  await expect(dialog).toContainText("23.7k tokens");
  await expect(dialog).not.toContainText("%");
  await expect(dialog).not.toContainText("Elapsed");
  await expect(dialog).not.toContainText("Current activity");
});
