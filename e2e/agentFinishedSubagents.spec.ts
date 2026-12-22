import type { Page } from "@playwright/test";
import type { AgentEntry, AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

type Subagent = Extract<AgentEntry, { type: "subagent" }>;
type SubagentInput = Pick<Subagent, "title" | "description" | "status">;

const subagents: SubagentInput[] = [
  { title: "Test runner", description: "Check the parser tests", status: "done" },
  { title: "Explorer", description: "Trace the configuration loader", status: "cancelled" },
  {
    title: "Reviewer",
    description:
      "Review how the parser reports incomplete declarations across nested configuration files and suggest clearer diagnostics",
    status: "failed",
  },
  { title: "Debugger", description: "Inspect the tokenizer", status: "running" },
];

async function openTask(page: Page, agents = subagents, provider = "codex") {
  const now = Date.now();
  const task = {
    id: "parser-review",
    title: "Review the parser",
    provider,
    status: "running",
    isolation: "local",
    model: null,
    cwd: "/dev/demo-app",
    branch: null,
    base: null,
    baseCommit: null,
    error: null,
    createdMs: now - 20 * 60_000,
    updatedMs: now,
    config: [],
    commands: [],
    usage: null,
    queue: [],
  } satisfies AgentTask;
  const entries = agents.map((agent, index): Subagent => {
    const startedMs = task.createdMs + index * 60_000;
    const working = agent.status === "running" || agent.status === "needsInput";
    return {
      ...agent,
      type: "subagent",
      id: `parser-agent-${index + 1}`,
      error: agent.status === "failed" ? "The review command exited with an error." : null,
      prompt: agent.description,
      reply: null,
      tools: 2,
      activity: null,
      startedMs,
      endedMs: working ? null : startedMs + 2 * 60_000,
      cancellable: working,
    };
  });
  await page.evaluate(
    async ({ task, entries }) => {
      const storePath = "/src/features/agents/store.ts";
      const store = await import(storePath);
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([[task.id, entries]]),
        composers: new Map(),
        unread: new Set(),
        docked: null,
        homeOpen: false,
        sessionLocation: "editor",
      });
      store.openTask(task.id);
    },
    { task, entries },
  );
}

test("the open task shows its working subagent", async ({ workbench: page }) => {
  await openTask(page);
  await expect(page.locator("[data-testid='session-header']:visible")).toBeVisible();
  const working = page.getByLabel("Subagents at work", { exact: true });
  await expect(working.getByRole("button", { name: /Debugger/ })).toBeVisible();
});

test("finished subagents open from a collapsed list beside the working subagent", async ({ workbench: page }) => {
  await openTask(page);
  const activity = page.locator("[data-testid='activity-bar']:visible");
  const chip = activity.getByRole("button", { name: "Subagents · 3 finished" });
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await expect(activity.getByRole("button", { name: /Debugger/ })).toBeVisible();
  const row = activity.getByRole("button", { name: /Check the parser tests/ });
  await expect(row).toBeHidden();
  await chip.click();
  await row.click();
  await expect(page.getByRole("navigation", { name: "Subagent", exact: true }).getByText("Test runner")).toBeVisible();
});

test("a task with only a working subagent has no finished list", async ({ workbench: page }) => {
  await openTask(
    page,
    subagents.filter((agent) => agent.status === "running"),
  );
  await expect(page.getByLabel("Subagents at work").getByRole("button", { name: /Debugger/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Subagents · .* finished/ })).toHaveCount(0);
});

const finishedChip = (page: Page) => page.getByRole("button", { name: /Subagents · .* finished/ });
const composerInput = (page: Page) => page.locator("[data-agent-composer]:visible .cm-content");

async function showFinished(page: Page) {
  return page.evaluate(async () => {
    const path = "/src/platform/actions.ts";
    return (await import(path)).executeAction("agents.showFinishedSubagents");
  });
}

async function resumeAgent(page: Page, id: string) {
  await page.evaluate(async (id) => {
    const path = "/src/features/agents/store.ts";
    const { useAgents } = await import(path);
    const entries = new Map<string, AgentEntry[]>(useAgents.getState().entries);
    const task = "parser-review";
    entries.set(
      task,
      entries
        .get(task)!
        .map((entry) =>
          entry.type === "subagent" && entry.id === id ? { ...entry, status: "running", endedMs: null } : entry,
        ),
    );
    useAgents.setState({ entries });
  }, id);
}

test("returns keyboard focus to the finished conversation's row", async ({ workbench: page }) => {
  await openTask(page);
  const working = page.getByLabel("Subagents at work").getByRole("button");
  await working.press("Tab");
  const chip = finishedChip(page);
  await expect(chip).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  const row = page
    .getByRole("button", { name: /Trace the configuration loader/ })
    .and(page.locator("[data-finished-subagent]"));
  await expect(row).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-subagent-back]:visible")).toBeFocused();
  expect(await showFinished(page)).toBe(false);
  await page.keyboard.press("Enter");
  await expect(chip).toHaveAttribute("aria-expanded", "true");
  await expect(row).toBeFocused();
});

test("resuming finished agents moves focus only when its row disappears", async ({ workbench: page }) => {
  await openTask(page);
  await composerInput(page).focus();
  await page.keyboard.press("Meta+Shift+A");
  const search = page.getByRole("dialog", { name: "Search Everywhere" });
  const query = search.getByRole("combobox");
  await query.fill("Show Finished Subagents");
  await expect(search.getByRole("option", { name: /Show Finished Subagents/ })).toBeVisible();
  await query.press("Enter");
  await expect(search).toBeHidden();
  const rows = page.locator("[data-finished-subagent]:visible");
  await expect(rows.first()).toBeFocused();
  await resumeAgent(page, "parser-agent-1");
  await expect(rows.first()).toBeFocused();
  await resumeAgent(page, "parser-agent-3");
  await expect(finishedChip(page)).toHaveText("Subagents · 1 finished");
  await expect(finishedChip(page)).toBeFocused();
  await expect(page.getByLabel("Subagents at work").getByRole("button", { name: /Reviewer/ })).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(rows.first()).toBeFocused();
  await resumeAgent(page, "parser-agent-2");
  await expect(finishedChip(page)).toHaveCount(0);
  await expect(composerInput(page)).toBeFocused();
  expect(await showFinished(page)).toBe(false);
});
