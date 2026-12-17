import type { AgentTask } from "../src/bindings";
import { expect, stubDesktop, test } from "./fixtures";

function makeTask(
  id: string,
  title: string,
  provider: string,
  status: AgentTask["status"],
  error: string | null = null,
): AgentTask {
  return {
    id,
    title,
    status,
    provider,
    isolation: "local",
    model: null,
    cwd: "/dev/acme-api",
    branch: null,
    base: null,
    baseCommit: null,
    error,
    createdMs: 0,
    updatedMs: 0,
    config: [],
    commands: [],
    usage: null,
    queue: [],
  };
}

test("agent notifications show the agent icon and overlay a corner error dot on failure", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1200, height: 820 });
  await stubDesktop(page);

  const tasks = [
    makeTask("t-codex", "Migrate database schema", "codex", "failed", "Rate limit reached"),
    makeTask("t-claude", "Review API security findings", "claude", "needsInput"),
    makeTask("t-copilot", "Blob Session", "copilot", "ready"),
  ];

  await page.evaluate(async (seedTasks) => {
    let channel: unknown;
    const handlers = window.__ipc.handlers;
    handlers.show_system_notification = () => null;
    handlers.agent_reconcile_interrupted = () => ({
      instanceId: "e2e-agent-notif",
      firstReconcile: false,
      autoResumed: [],
      interrupted: [],
    });
    handlers.agent_changes = () => [];
    handlers.agent_grouped_changes = () => ({ uncommitted: [], commits: [] });
    handlers.agent_providers = () => [];
    handlers.agent_subscribe = ({ onEvent }) => {
      channel = onEvent;
      return seedTasks;
    };

    const storePath = "/src/features/agents/store.ts";
    const store = await import(/* @vite-ignore */ storePath);
    await store.connect();
    window.__ipc.send(channel, { type: "attention", task: "t-codex", eventId: "e1", reason: "failed" });
    window.__ipc.send(channel, { type: "attention", task: "t-claude", eventId: "e2", reason: "input" });
    window.__ipc.send(channel, { type: "attention", task: "t-copilot", eventId: "e3", reason: "finished" });
  }, tasks);

  const failedBalloon = page.getByRole("alert").filter({ hasText: "Migrate database schema" });
  const inputBalloon = page.getByRole("status").filter({ hasText: "Review API security findings" });
  const finishedBalloon = page.getByRole("status").filter({ hasText: "Blob Session" });

  await expect(failedBalloon).toBeVisible();
  await expect(inputBalloon).toBeVisible();
  await expect(finishedBalloon).toBeVisible();

  // Failed agent notification carries the corner error badge without tinting the agent icon; info ones stay clean.
  const failedBadge = failedBalloon.locator('[data-level-badge="error"]');
  await expect(failedBadge).toBeVisible();
  await expect(inputBalloon.locator("[data-level-badge]")).toHaveCount(0);
  await expect(finishedBalloon.locator("[data-level-badge]")).toHaveCount(0);
  await expect(failedBalloon.locator("svg").first()).not.toHaveClass(/level-error/);
  await expect(finishedBalloon.locator("svg").first()).not.toHaveClass(/level-info/);

  const [badgeBox, titleBox] = await Promise.all([
    failedBadge.boundingBox(),
    failedBalloon.getByText("Migrate database schema", { exact: true }).boundingBox(),
  ]);
  expect(badgeBox!.x + badgeBox!.width).toBeLessThan(titleBox!.x);

  // Notifications Timeline renders the same icons and error badge in both themes.
  await page.getByRole("button", { name: "Notifications", exact: true }).click();
  const panel = page.getByRole("region", { name: "Notifications", exact: true });
  const entries = panel.getByRole("list", { name: "Timeline" }).getByRole("listitem");
  await expect(entries).toHaveCount(3);

  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const failedEntry = entries.filter({ hasText: "Migrate database schema" });
    const finishedEntry = entries.filter({ hasText: "Blob Session" });
    await expect(failedEntry.locator('[data-level-badge="error"]')).toBeVisible();
    await expect(finishedEntry.locator("[data-level-badge]")).toHaveCount(0);
    await expect(failedEntry.locator("svg").first()).not.toHaveClass(/level-error/);
    await expect(finishedEntry.locator("svg").first()).not.toHaveClass(/level-info/);
  }
});
