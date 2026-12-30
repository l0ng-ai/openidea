import type { Page } from "@playwright/test";
import type { AgentEntry, AgentTask } from "../src/bindings";
import { expect, openFromTree, test } from "./fixtures";

const task: AgentTask = {
  id: "chip-focus",
  title: "Chip focus task",
  provider: "codex",
  status: "running",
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
const child: Extract<AgentEntry, { type: "subagent" }> = {
  type: "subagent",
  id: "child",
  title: "Explorer",
  description: "Inspect startup",
  model: "claude-haiku-5-5",
  status: "running",
  error: null,
  prompt: null,
  reply: null,
  tools: 0,
  activity: null,
  startedMs: null,
  endedMs: null,
  cancellable: false,
};

async function openSession(page: Page, placement: "editor" | "toolWindow") {
  if (placement === "toolWindow") await openFromTree(page, "README.md");
  const file = placement === "toolWindow" ? page.locator("[data-editor-area] .cm-content") : null;
  await page.evaluate(
    async ({ task, child, placement }) => {
      const storePath = "/src/features/agents/store.ts";
      const ipcPath = "/src/platform/ipc.ts";
      const store = await import(storePath);
      const { commands } = await import(ipcPath);
      commands.agentChanges = async () => ({ status: "ok", data: [] });
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map<string, AgentEntry[]>([
          [task.id, [child]],
          [`${task.id}/${child.id}`, [{ type: "agent", text: "Subagent findings" }]],
        ]),
        docked: null,
        homeOpen: false,
        sessionLocation: placement,
      });
      store.openTask(task.id);
    },
    { task, child, placement },
  );

  const box = page.getByRole("textbox", { name: "Message", exact: true });
  const strip = page.getByTestId("activity-bar");
  const info = strip.getByRole("button", { name: "Subagent Info for Inspect startup" });
  const popup = page.getByRole("dialog", { name: "Subagent Info" });
  await expect(box).toBeVisible();
  await expect(info).toBeVisible();
  const original = await file?.textContent();

  async function finish() {
    await page.evaluate(
      async ({ id, child }) => {
        const storePath = "/src/features/agents/store.ts";
        const { useAgents } = await import(storePath);
        const entries = new Map(useAgents.getState().entries);
        entries.set(id, [{ ...child, status: "done" }]);
        useAgents.setState({ entries });
      },
      { id: task.id, child },
    );
    await expect(info).toHaveCount(0);
    await expect(popup).toHaveCount(0);
  }

  return { box, file, original, strip, info, popup, finish };
}

for (const placement of ["toolWindow", "editor"] as const) {
  for (const source of ["popup", "button"] as const) {
    test(`${placement}: typing goes to the composer when the focused subagent ${source} disappears`, async ({
      workbench: page,
    }) => {
      const { box, file, original, info, popup, finish } = await openSession(page, placement);
      if (source === "popup") {
        await info.click();
        await expect(popup).toBeFocused();
      } else {
        await info.focus();
        await expect(info).toBeFocused();
      }
      await finish();
      // Closing the last popup can defer editor focus to a timer.
      if (source === "popup") {
        await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true);
      }
      await page.keyboard.type("zqz");
      if (file) expect(await file.textContent()).toBe(original);
      await expect(box).toHaveText("zqz");
    });
  }
}

test("finishing a subagent preserves the file caret", async ({ workbench: page }) => {
  const { file, finish } = await openSession(page, "toolWindow");
  await file!.focus();
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("ab");
  await page.keyboard.press("ArrowLeft");
  await finish();
  await expect(file!).toBeFocused();
  await page.keyboard.type("zqz");
  await expect(file!).toContainText("azqzb");
});

test("finishing a subagent preserves the caret inside a draft", async ({ workbench: page }) => {
  const { box, finish } = await openSession(page, "toolWindow");
  await box.fill("ab");
  await box.press("Home");
  await box.press("ArrowRight");
  await finish();
  await expect(box).toBeFocused();
  await page.keyboard.type("zqz");
  await expect(box).toHaveText("azqzb");
});

test("Enter on the description opens the child conversation without typing into the file or draft", async ({
  workbench: page,
}) => {
  const { box, file, original, strip } = await openSession(page, "toolWindow");
  await box.fill("draft");
  await strip.getByRole("button", { name: /Inspect startup\s*Explorer$/ }).press("Enter");
  const navigation = page.getByRole("navigation", { name: "Subagent", exact: true });
  await expect(navigation).toBeVisible();
  await expect(page.getByText("Subagent findings")).toBeVisible();
  await expect(box).toBeHidden();
  await page.keyboard.type("zqz");
  expect(await file!.textContent()).toBe(original);
  await navigation.getByRole("button", { name: task.title, exact: true }).click();
  await expect(box).toHaveText("draft");
});

test.describe("touch tablet", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 1180, height: 820 } });

  test("closing the subagent popup keeps focus in the session outside text fields", async ({ workbench: page }) => {
    const { file, info, popup, finish } = await openSession(page, "toolWindow");
    await expect(page.locator("html")).toHaveAttribute("data-touch", /.*/);
    await info.tap();
    await expect(popup).toBeFocused();
    await finish();
    await expect(
      page
        .locator("[class*='_session_']")
        .filter({ has: page.locator("[data-agent-composer]") })
        .locator(":focus"),
    ).toHaveCount(1);
    await expect(
      page.locator("input:focus, textarea:focus, [contenteditable=true]:focus, [role=textbox]:focus"),
    ).toHaveCount(0);
    await expect(file!).not.toBeFocused();
  });
});
