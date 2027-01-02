import type { AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

function makeTask(id: string, title: string, createdMs: number, updatedMs: number): AgentTask {
  return {
    id,
    title,
    provider: "claude",
    status: "ready",
    isolation: "local",
    model: null,
    cwd: "/dev/acme-api",
    branch: null,
    base: null,
    baseCommit: null,
    error: null,
    createdMs,
    updatedMs,
    config: [],
    commands: [],
    usage: null,
    queue: [],
  };
}

test("Agents options menu sorts tasks by Created (default) or Updated and persists the choice (#13319)", async ({
  workbench: page,
}) => {
  const now = Date.now();
  const tasks = [
    makeTask("task-old-active", "Fix login retry", now - 3 * 3600_000, now - 60_000),
    makeTask("task-mid", "Refactor cache", now - 2 * 3600_000, now - 15 * 60_000),
    makeTask("task-new-quiet", "Add metrics doc", now - 30 * 60_000, now - 30 * 60_000),
  ];

  await page.evaluate(async (seed) => {
    localStorage.removeItem("openidea.agents.taskList.v1");
    const storePath = "/src/features/agents/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useAgents } = await import(storePath);
    useAgents.setState({
      loaded: true,
      error: null,
      providers: [],
      tasks: new Map(seed.map((t) => [t.id, t])),
      docked: null,
      homeOpen: false,
    });
    (await import(contributionsPath)).toolWindowService().show("agents", true);
  }, tasks);

  const agents = page.locator('[data-toolwindow="agents"]');
  const tree = agents.getByRole("tree", { name: "Agent tasks" });
  const visibleTaskIds = () =>
    tree
      .locator('[data-tree-key]:not([data-tree-key^="g:"]):not([data-tree-key="pinned"])')
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-tree-key")));

  // Default order is creation time (newest created first).
  await expect.poll(visibleTaskIds).toEqual(["task-new-quiet", "task-mid", "task-old-active"]);

  // Open Agents Options › Sort By › Updated.
  await agents.getByRole("button", { name: "Options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Sort By" }).hover();
  const updatedItem = page.getByRole("menuitemcheckbox", { name: "Updated", exact: true });
  await expect(updatedItem).toHaveAttribute("aria-checked", "false");
  await updatedItem.click();

  await expect.poll(visibleTaskIds).toEqual(["task-old-active", "task-mid", "task-new-quiet"]);

  // Verify choice persisted in localStorage.
  const stored = await page.evaluate(() => localStorage.getItem("openidea.agents.taskList.v1"));
  expect(JSON.parse(stored!)).toMatchObject({ sortBy: "updated" });

  // Switch back to Created.
  await agents.getByRole("button", { name: "Options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Sort By" }).hover();
  const createdItem = page.getByRole("menuitemcheckbox", { name: "Created", exact: true });
  await expect(createdItem).toHaveAttribute("aria-checked", "false");
  await createdItem.click();

  await expect.poll(visibleTaskIds).toEqual(["task-new-quiet", "task-mid", "task-old-active"]);
});
