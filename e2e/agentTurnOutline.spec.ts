import { expect, test, type Page } from "@playwright/test";
import type { AgentEntry, AgentTask } from "../src/bindings";
import type * as AgentStore from "../src/features/agents/store";

const task: AgentTask = {
  id: "turn-outline-chat",
  title: "Long conversation outline",
  status: "ready",
  isolation: "local",
  provider: "copilot",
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

const entries: AgentEntry[] = [
  ...Array.from({ length: 120 }, (_, turn): AgentEntry[] => [
    {
      type: "user",
      text: `Prompt ${turn + 1} for service module`,
      attachments: [],
      steered: false,
      sentMs: 1700000000000 + turn * 60000,
    },
    { type: "agent", text: `Completed reply ${turn + 1} with diagnostics.` },
  ]).flat(),
  { type: "user", text: "Steered smoke test follow-up", attachments: [], steered: true, sentMs: 1700010000000 },
  { type: "agent", text: "Running steered smoke test." },
];

async function openLongChat(page: Page) {
  await page.goto("/");
  await page.getByRole("tree", { name: "Project" }).waitFor();
  await page.evaluate(
    async ({ task, entries }) => {
      const storePath = "/src/features/agents/store.ts";
      const store: typeof AgentStore = await import(storePath);
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([[task.id, entries]]),
        unread: new Set(),
        docked: null,
      });
      store.openTaskInEditorLocation(task.id);
    },
    { task, entries },
  );
  const nav = page.getByRole("navigation", { name: "Conversation turns" });
  await expect(nav).toBeVisible();
  return nav;
}

test("hovering the turn rail opens a bounded scrollable outline that scrolls independently of the stream", async ({
  page,
}) => {
  const nav = await openLongChat(page);
  const stream = page.locator("[class*='_stream_']:visible");
  const streamBox = (await stream.boundingBox())!;

  await nav.hover();
  const dialog = page.getByRole("dialog", { name: "Conversation turns" });
  await expect(dialog).toBeVisible();

  // The popover stays bounded within the conversation viewport and shows the active steered turn.
  const dialogBox = (await dialog.boundingBox())!;
  expect(dialogBox.height).toBeLessThanOrEqual(422);
  expect(dialogBox.y).toBeGreaterThanOrEqual(streamBox.y);
  expect(dialogBox.y + dialogBox.height).toBeLessThanOrEqual(streamBox.y + streamBox.height);
  await expect(dialog.getByRole("option", { name: "#120.1 Steered smoke test follow-up" })).toBeVisible();

  // Scrolling inside the popover moves the outline list without moving the conversation stream.
  const list = dialog.getByRole("listbox", { name: "Turns" });
  const beforeStreamScroll = await stream.evaluate((el) => el.scrollTop);
  const beforeListScroll = await list.evaluate((el) => el.scrollTop);
  expect(beforeListScroll).toBeGreaterThan(0);

  await list.hover();
  await page.mouse.wheel(0, -600);
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeLessThan(beforeListScroll);
  expect(await stream.evaluate((el) => el.scrollTop)).toBe(beforeStreamScroll);

  // Filtering and clicking Turn #1 jumps to the beginning of the conversation and closes the outline.
  const filter = dialog.getByRole("textbox", { name: "Filter turns" });
  await filter.fill("#1 Prompt 1 ");
  const firstOption = dialog.getByRole("option", { name: "#1 Prompt 1 for service module" });
  await expect(firstOption).toBeVisible();
  await firstOption.click();
  await expect(dialog).toBeHidden();
  const turnOneRow = stream.locator('[data-turn-row="0"]');
  await expect(turnOneRow).toContainText("Prompt 1 for service module");
  await expect(turnOneRow).toBeInViewport();
  await expect(nav.getByRole("button", { name: "#1 Prompt 1 for service module" })).toHaveAttribute(
    "aria-current",
    "location",
  );
});

test("agents.jumpToTurn opens the pinned outline and navigates via keyboard", async ({ page }) => {
  const nav = await openLongChat(page);
  const stream = page.locator("[class*='_stream_']:visible");
  await stream.focus();

  await page.evaluate(async () => {
    const actionsPath = "/src/platform/actions.ts";
    const { executeAction } = await import(actionsPath);
    await executeAction("agents.jumpToTurn");
  });

  const dialog = page.getByRole("dialog", { name: "Conversation turns" });
  await expect(dialog).toBeVisible();
  const filter = dialog.getByRole("textbox", { name: "Filter turns" });
  await expect(filter).toBeFocused();
  await filter.fill("Prompt 50");
  await expect(dialog.getByRole("option", { name: "#50 Prompt 50 for service module" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  const turnFiftyRow = stream.locator('[data-turn-row="98"]');
  await expect(turnFiftyRow).toContainText("Prompt 50 for service module");
  await expect(turnFiftyRow).toBeInViewport();
  await expect(nav.getByRole("button", { name: "#50 Prompt 50 for service module" })).toHaveAttribute(
    "aria-current",
    "location",
  );
});

test("Tab enters the outline once and Escape returns focus to the stream", async ({ page }) => {
  const nav = await openLongChat(page);
  const stream = page.locator("[class*='_stream_']:visible");
  // Start immediately before the rail's first tab stop.
  await nav.evaluate((el) => {
    el.tabIndex = -1;
    el.focus();
  });
  await page.keyboard.press("Tab");
  const filter = page.getByRole("textbox", { name: "Filter turns" });
  await expect(filter).toBeFocused();
  await filter.fill("#5");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { selected: true })).toHaveAccessibleName("#50 Prompt 50 for service module");
  await page.keyboard.press("Escape");
  await expect(filter).toBeHidden();
  await expect(stream).toBeFocused();
});
