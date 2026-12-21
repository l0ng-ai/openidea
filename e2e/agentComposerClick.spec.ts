import type { Page } from "@playwright/test";
import type { AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const task: AgentTask = {
  id: "composer-click",
  title: "Composer click task",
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

async function openTask(page: Page, initialTask = task) {
  await page.evaluate(async (task) => {
    // These modules must load in the browser's Vite realm, not Playwright's Node process.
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
      entries: new Map([[task.id, [{ type: "agent", text: "Reply" }]]]),
      composers: new Map(),
      unread: new Set(),
      docked: null,
      homeOpen: false,
      sessionLocation: "editor",
    });
    store.openTask(task.id);
  }, initialTask);
}

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: select all highlights complete reference chips and text with one selection layer`, async ({
    workbench: page,
  }, info) => {
    await openTask(page);
    await page.evaluate(
      async ({ id, cwd, theme }) => {
        const storePath = "/src/features/agents/store.ts";
        const themePath = "/src/workbench/theme.ts";
        const ipcPath = "/src/platform/ipc.ts";
        const { commands } = await import(ipcPath);
        commands.fsProbe = async () => ({ status: "ok", data: {} });
        await (await import(themePath)).setTheme(theme);
        (await import(storePath)).updateComposer(id, {
          text: "@pom.xml @src/App.java 你好",
          files: [
            { path: `${cwd}/pom.xml`, rel: "pom.xml" },
            { path: `${cwd}/src/App.java`, rel: "src/App.java" },
          ],
        });
      },
      { id: task.id, cwd: task.cwd, theme },
    );
    const box = page.getByRole("textbox", { name: "Message", exact: true });
    const composer = page.locator("[class*='_composer_']:visible").filter({ has: box });
    const chips = box.locator("[data-ref-path]");
    await expect(chips).toHaveCount(2);
    await box.click();
    await box.press("Meta+a");
    await expect(box.locator("[data-ref-path][class*='_selected_']")).toHaveCount(2);
    const layer = composer.locator(".cm-selectionLayer .cm-selectionBackground");
    await expect(layer).toHaveCount(1);
    await expect(layer).toBeVisible();
    const selectionColor = await layer.evaluate((el) => getComputedStyle(el).backgroundColor);
    // Each selected chip must supply its own fill, even if a native selection rectangle misses it.
    await expect(chips.nth(0)).toHaveCSS("background-color", selectionColor);
    await expect(chips.nth(1)).toHaveCSS("background-color", selectionColor);
    await composer.screenshot({ path: info.outputPath("selected.png"), animations: "disabled" });
    await box.press("ArrowRight");
    await expect(box.locator("[data-ref-path][class*='_selected_']")).toHaveCount(0);
    await expect(layer).toHaveCount(0);
    await expect(box).toHaveText("pom.xml App.java 你好");
  });
}

// Every row of the text area, down to the toolbar row, puts the caret in the message.
test("clicking anywhere in the composer's text area focuses the message", async ({ workbench: page }) => {
  await openTask(page);
  const box = page.getByRole("textbox", { name: "Message", exact: true }).filter({ visible: true });
  await expect(box).toBeVisible();
  const composer = page.locator("[class*='_composer_']:visible").filter({ has: box });
  const bar = composer.locator("[class*='_bar_']");
  const frame = (await composer.boundingBox())!;
  const barTop = (await bar.boundingBox())!.y;
  const history = page.locator("[class*='_stream_']:visible");
  const missed: number[] = [];
  for (let y = Math.ceil(frame.y) + 1; y < barTop; y++) {
    await history.click({ position: { x: 12, y: 12 } });
    await expect(box).not.toBeFocused();
    await page.mouse.click(frame.x + frame.width / 2, y);
    if (!(await box.evaluate((element) => element === document.activeElement))) missed.push(y - frame.y);
  }
  expect(missed).toEqual([]);
  await page.keyboard.type("typed");
  await expect(box).toHaveText("typed");
});

test("composer images stay at the caret, preview inline, and send in label order", async ({ workbench: page }) => {
  await openTask(page);
  await page.evaluate(async () => {
    const ipcPath = "/src/platform/ipc.ts";
    const { commands } = await import(ipcPath);
    commands.agentPrompt = async (_task: string, prompt: unknown) => {
      sessionStorage.setItem("composer-image-prompt", JSON.stringify(prompt));
      return { status: "ok", data: null };
    };
  });
  const box = page.getByRole("textbox", { name: "Message", exact: true }).filter({ visible: true });
  const composer = page.locator("[class*='_composer_']:visible").filter({ has: box });
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQp0AAAAASUVORK5CYII=";
  const dropOrPaste = (type: "paste" | "drop", name: string) =>
    box.evaluate(
      (el, { type, name, png }) => {
        const data = new DataTransfer();
        data.items.add(new File([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], name, { type: "image/png" }));
        const event =
          type === "paste"
            ? new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true })
            : new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true });
        el.dispatchEvent(event);
      },
      { type, name, png },
    );

  await box.click();
  await page.keyboard.insertText("left right");
  for (const _char of "right") {
    // oxlint-disable-next-line no-await-in-loop -- move the caret one character at a time
    await box.press("ArrowLeft");
  }
  await dropOrPaste("paste", "first.png");
  await expect(box).toHaveText("left [Image #1]right");
  await box.getByText("[Image #1]", { exact: true }).hover();
  await expect(page.getByRole("img", { name: "first.png" })).toBeVisible();
  await box.press("Backspace");
  await expect(box).toHaveText("left right");
  await box.press("Meta+z");
  await expect(box).toHaveText("left [Image #1]right");
  await box.press("Backspace");
  await expect(box).toHaveText("left right");

  await composer.locator('input[type="file"]').setInputFiles({
    name: "second.png",
    mimeType: "image/png",
    buffer: Buffer.from(png, "base64"),
  });
  await expect(box).toHaveText("left [Image #2]right");
  await box.press("Home");
  await dropOrPaste("drop", "third.png");
  await expect(box).toHaveText("[Image #3]left [Image #2]right");

  await page.getByRole("button", { name: "Send", exact: true }).filter({ visible: true }).click();
  await expect
    .poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem("composer-image-prompt") ?? "null")))
    .toMatchObject({
      text: "[Image #3]left [Image #2]right",
      images: [
        { inlineNumber: 3, name: "third.png" },
        { inlineNumber: 2, name: "second.png" },
      ],
    });
});

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: background commands fold independently and keep their state on updates`, async ({
    workbench: page,
  }, info) => {
    const background = ["pnpm build", "pnpm test", "pnpm lint"].map((description) => ({
      id: description,
      kind: "local_bash",
      description,
      startedMs: Date.now(),
    }));
    await page.setViewportSize({ width: 980, height: 720 });
    await openTask(page, {
      ...task,
      capabilities: { backgroundTasks: true },
      background: [...background, { id: "child", kind: "local_agent", description: "Child agent", startedMs: null }],
    });
    await page.evaluate(async (theme) => {
      const path = "/src/workbench/theme.ts";
      await (await import(path)).setTheme(theme);
    }, theme);
    const bar = page.getByTestId("activity-bar").filter({ visible: true });
    const toggle = bar.getByRole("button", { name: /background tasks/i });
    const stops = bar.getByRole("button", { name: "Stop", exact: true });
    await expect(bar).toBeVisible();
    await bar.screenshot({ path: info.outputPath("initial.png"), animations: "disabled" });
    await expect(toggle).toHaveAccessibleName("Background tasks · 3 running");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(stops).toHaveCount(0);
    await toggle.press("Enter");
    await expect(stops).toHaveCount(3);
    await expect(bar.getByText("pnpm build")).toBeVisible();
    await bar.screenshot({ path: info.outputPath("expanded.png"), animations: "disabled" });
    await toggle.press("Space");
    const update = (count: number) =>
      page.evaluate(
        async ({ task, background }) => {
          const path = "/src/features/agents/store.ts";
          const { useAgents } = await import(path);
          useAgents.setState({ tasks: new Map([[task.id, { ...task, background }]]) });
        },
        { task, background: background.slice(0, count) },
      );
    await update(2);
    await expect(toggle).toHaveAccessibleName("Background tasks · 2 running");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await update(3);
    await expect(toggle).toHaveAccessibleName("Background tasks · 3 running");
    await expect(stops).toHaveCount(0);
    await update(1);
    await expect(toggle).toHaveCount(0);
    await expect(bar.getByText("pnpm build")).toBeVisible();
    await update(0);
    await expect(bar).toHaveCount(0);
  });
}
