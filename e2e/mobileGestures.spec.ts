import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

test.use({
  hasTouch: true,
  isMobile: true,
  viewport: { width: 402, height: 874 },
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
});

async function finger(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", x?: number, y = 350) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: x === undefined ? [] : [{ x, y }] });
  return {
    down: (x: number, y?: number) => send("touchStart", x, y),
    move: (x: number, y?: number) => send("touchMove", x, y),
    up: () => send("touchEnd"),
    cancel: () => send("touchCancel"),
  };
}

test("an edge swipe reveals More behind Project and can be cancelled", async ({ page }) => {
  await page.goto("/");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("More").tap();
  await button("Edit Tab Bar").tap();
  await page.getByRole("main").getByRole("button", { name: "Project", exact: true }).tap();
  await button("Done").tap();
  await button("Project").tap();
  const project = page.getByRole("region", { name: "Project", exact: true });
  await expect(project).toBeInViewport({ ratio: 0.95 });
  const touch = await finger(page);
  await touch.down(5);
  await touch.move(205);
  await expect.poll(async () => (await project.boundingBox())!.x).toBeGreaterThan(180);
  const more = page.getByText("Edit Tab Bar", { exact: true });
  await expect(more).toBeVisible();
  await expect(button("Edit Tab Bar")).toHaveCount(0);
  await touch.cancel();
  await expect(project).toBeInViewport({ ratio: 0.95 });
  await expect(more).toBeHidden();
  await touch.down(5);
  await touch.move(215);
  await touch.up();
  await expect(button("Edit Tab Bar")).toBeVisible();
});

test("swiping back from Font keeps the Settings sheet and its expanded tree", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("treeitem", { name: "Editor", exact: true }).tap();
  const font = dialog.getByRole("treeitem", { name: "Font", exact: true });
  await font.tap();
  const options = dialog.getByRole("region", { name: "Font options" });
  await expect(options).toBeInViewport({ ratio: 0.95 });
  const touch = await finger(page);
  await touch.down(5);
  await touch.move(225);
  await expect.poll(async () => (await options.boundingBox())!.x).toBeGreaterThan(190);
  expect((await dialog.boundingBox())!.x).toBe(0);
  const detail = await dialog.locator("[data-phone-detail]").elementHandle();
  const leftmost = detail!.evaluate(
    (el) =>
      new Promise<number>((resolve) => {
        let left = Infinity;
        const sample = () => {
          if (!el.isConnected) return resolve(left);
          left = Math.min(left, el.getBoundingClientRect().x);
          requestAnimationFrame(sample);
        };
        sample();
      }),
  );
  await touch.up();
  await expect(font).toBeVisible();
  await expect(options).toHaveCount(0);
  expect(await leftmost).toBeGreaterThan(190);
});

test("phone settings fades in near its final position and restores focus on close", async ({ page }) => {
  await page.goto("/");
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  await page.addStyleTag({ content: "[data-dialog-backdrop] { animation-play-state: paused !important }" });
  await settings.focus();
  await settings.press("Enter");
  const backdrop = page.locator("[data-dialog-backdrop]");
  await expect(backdrop).toBeAttached();
  const motion = await backdrop.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      y: new DOMMatrixReadOnly(style.transform).m42,
      opacity: Number(style.opacity),
      duration: el.getAnimations()[0]?.effect?.getTiming().duration,
    };
  });
  expect(motion).toEqual({ y: 8, opacity: 0, duration: 140 });
  await backdrop.evaluate((el) => el.getAnimations()[0]!.finish());
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).tap();
  await expect(backdrop).toHaveCount(0);
  await expect(settings).toBeFocused();
});

test("a back swipe takes over an unfinished push without jumping or drifting", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("treeitem", { name: "Editor", exact: true }).tap();
  // Stop partway through the push so the gesture always interrupts the same frame.
  await page.addStyleTag({ content: "[data-phone-detail] { animation-play-state: paused; animation-delay: -52ms }" });
  await dialog.getByRole("treeitem", { name: "Font", exact: true }).tap();
  const detail = dialog.locator("[data-phone-detail]");
  const start = (await detail.boundingBox())!.x;
  expect(start).toBeGreaterThan(0);
  expect(start).toBeLessThan(12);
  const touch = await finger(page);
  await touch.down(5);
  await touch.move(55);
  await expect(detail).toHaveAttribute("data-swiping", "x");
  expect((await detail.boundingBox())!.x).toBeCloseTo(start + 50, 0);
  await touch.cancel();
  await expect(detail).not.toHaveAttribute("data-swiping", "x");
  expect((await detail.boundingBox())!.x).toBeCloseTo(0, 0);
});

test("cancelling a tab drag at the edge leaves the saved order intact", async ({ page }) => {
  await page.goto("/");
  const bar = page.getByRole("navigation", { name: "Tool Windows" });
  const tabs = bar.getByRole("button");
  await bar.getByRole("button", { name: "More" }).tap();
  await page.getByRole("button", { name: "Edit Tab Bar" }).tap();
  const box = (await tabs.first().boundingBox())!;
  const y = box.y + box.height / 2;
  const touch = await finger(page);
  await touch.down(12, y);
  await touch.move(170, y);
  await expect.poll(async () => (await tabs.first().boundingBox())!.x).toBeGreaterThan(130);
  await touch.cancel();
  await expect(tabs).toHaveText(["Agents", "Project", "Git", "Database", "More"]);
  await expect(page.getByRole("button", { name: "Done", exact: true })).toBeVisible();
  await touch.down(12, y);
  await touch.move(170, y);
  await touch.up();
  await expect(tabs).toHaveText(["Project", "Git", "Agents", "Database", "More"]);
});

test("a tap reopens the current file and swiping back keeps its existing tab", async ({ page }) => {
  await page.goto("/");
  const bar = page.getByRole("navigation", { name: "Tool Windows" });
  await bar.getByRole("button", { name: "Project", exact: true }).tap();
  const file = page.getByRole("treeitem", { name: "settings.gradle.kts" });
  await file.tap();
  const editor = page.locator("[data-editor-area]");
  await expect(editor).toBeInViewport({ ratio: 0.95 });
  await bar.getByRole("button", { name: "Project", exact: true }).tap();
  await file.tap();
  await expect(editor).toBeInViewport({ ratio: 0.95 });
  // WebKit may leave a compatibility mouse press behind after the touch has ended.
  await page
    .locator('[data-project-path$="/settings.gradle.kts"]')
    .dispatchEvent("pointerdown", { pointerType: "mouse", button: 0, buttons: 1 });
  const touch = await finger(page);
  await touch.down(5);
  await touch.move(235);
  await expect(page.locator('body > div[aria-hidden="true"]', { hasText: "settings.gradle.kts" })).toHaveCount(0);
  await touch.up();
  await expect(file).toBeVisible();
  await bar.getByRole("button", { name: "More" }).tap();
  await page.getByRole("button", { name: "Editor", exact: true }).tap();
  await expect(editor.getByText("settings.gradle.kts", { exact: true }).first()).toBeVisible();
});

test("one long press on a tab opens editing even when More is not mounted", async ({ page }) => {
  await page.goto("/");
  const bar = page.getByRole("navigation", { name: "Tool Windows" });
  await expect(bar).toBeVisible();
  const box = (await bar.getByRole("button").first().boundingBox())!;
  const touch = await finger(page);
  await touch.down(box.x + box.width / 2, box.y + box.height / 2);
  const done = page.getByRole("button", { name: "Done", exact: true });
  await expect(done).toBeInViewport({ timeout: 3000 });
  await touch.up();
  await expect(done).toBeVisible();
  await done.tap();
  await expect(bar.getByRole("button", { name: "More" })).toHaveAttribute("aria-current", "page");
});

test("reduced motion still tracks the finger without playing a slide on release", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const header = dialog.locator("[data-dialog-titlebar]");
  const y = (await header.boundingBox())!.y + 22;
  const touch = await finger(page);
  await touch.down(190, y);
  await touch.move(190, y + 360);
  await expect.poll(async () => (await dialog.boundingBox())!.y).toBeGreaterThan(320);
  await touch.up();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("[data-swiping]")).toHaveCount(0);
});

test("the edge swipe moves only the innermost Settings detail and restores the skill row", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("treeitem", { name: "Appearance", exact: true }).tap();
  await stubDesktop(page);
  await page.evaluate(async () => {
    window.__ipc.handlers.agent_skills_list = () => [
      {
        skill: {
          name: "verify",
          description: "Check the app",
          path: "/skills/verify",
          source: "workspace",
          valid: true,
          warnings: [],
          alsoIn: [],
          paths: [],
        },
        mode: "auto",
        origin: "none",
      },
    ];
    const path = "/src/features/settings/model/staging.ts";
    (await import(/* @vite-ignore */ path)).selectPage("agents.skills");
  });
  const row = dialog.getByRole("button", { name: /verify/ });
  await row.tap();
  const path = dialog.getByText("/skills/verify", { exact: true });
  await expect(path).toBeInViewport({ ratio: 0.95 });
  const touch = await finger(page);
  await touch.down(5);
  await touch.move(225);
  await expect.poll(async () => (await path.boundingBox())!.x).toBeGreaterThan(190);
  expect((await dialog.locator("[data-phone-detail]").first().boundingBox())!.x).toBe(0);
  await touch.up();
  await expect(row).toBeFocused();
  await expect(path).toHaveCount(0);
});

test("agent conversations and New Task hide the tab bar until returning to the list", async ({ page }) => {
  await page.goto("/");
  const tabs = page.getByRole("navigation", { name: "Tool Windows" });
  await tabs.getByRole("button", { name: "Agents", exact: true }).tap();
  await page.evaluate(async () => {
    const path = "/src/features/agents/store.ts";
    const { useAgents } = await import(path);
    const task = {
      id: "mobile-chat",
      capabilities: { rollback: true },
      title: "Review mobile layout",
      provider: "codex",
      isolation: "local",
      status: "ready",
      cwd: "/dev/acme-api",
      config: [],
      commands: [],
      queue: [],
      createdMs: 0,
      updatedMs: 0,
    };
    useAgents.setState({
      loaded: true,
      error: null,
      tasks: new Map([[task.id, task]]),
      entries: new Map([
        [
          task.id,
          [
            {
              type: "user",
              text: "Review this layout.",
              attachments: [],
              sentMs: Date.now() - 23000,
              doneMs: Date.now(),
            },
            { type: "agent", text: "Review complete." },
          ],
        ],
      ]),
      docked: null,
      homeOpen: false,
    });
  });
  const task = page.getByRole("button", { name: /Review mobile layout/ });
  await task.tap();
  const detail = page.locator("[data-phone-detail]");
  await expect(detail.getByText("Review complete.")).toBeInViewport();
  await expect(tabs).toBeHidden();
  const copy = detail.getByRole("button", { name: "Copy Markdown", exact: true });
  await expect(copy).toBeVisible();
  expect(await copy.evaluate((button: HTMLElement) => button.offsetWidth)).toBeGreaterThanOrEqual(36);
  await page.setViewportSize({ width: 320, height: 667 });
  await expect(detail).toBeInViewport({ ratio: 0.99 });
  expect(await detail.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const messageActions = detail.getByRole("button", { name: "Message Actions", exact: true });
  const replyActions = detail.getByRole("button", { name: "Reply Actions", exact: true });
  for (const button of [messageActions, copy, replyActions]) {
    await expect(button).toBeInViewport({ ratio: 1 });
    const box = (await button.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
  await expect(detail.getByRole("button", { name: /Roll Back to Here|Quote Reply|View Trace/ })).toHaveCount(0);
  const messageBottom = await detail.getByText("Review this layout.").evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect().bottom;
  });
  expect((await messageActions.boundingBox())!.y).toBeGreaterThan(messageBottom);
  expect((await replyActions.boundingBox())!.y).toEqual((await copy.boundingBox())!.y);
  await messageActions.tap();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Roll Back to Here" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Edit", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await replyActions.tap();
  await expect(menu.getByRole("menuitem", { name: "Quote Reply" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "View Trace" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  const back = page.getByRole("button", { name: "Back", exact: true });
  await expect(back).toBeVisible();
  const touch = await finger(page);
  await touch.down(5);
  await touch.move(168);
  await expect.poll(async () => (await detail.boundingBox())!.x).toBeGreaterThan(140);
  await touch.cancel();
  await expect(detail).not.toHaveAttribute("data-swiping", "x");
  await expect(tabs).toBeHidden();
  await expect(detail).toBeInViewport({ ratio: 0.99 });
  await touch.down(5);
  await touch.move(240);
  await expect.poll(async () => (await detail.boundingBox())!.x).toBeGreaterThan(210);
  await touch.up();
  await expect(tabs).toBeVisible();
  await expect(task).toBeVisible();
  await page.getByRole("button", { name: "New Task", exact: true }).first().tap();
  await expect(back).toBeVisible();
  await expect(tabs).toBeHidden();
  await back.tap();
  await expect(tabs).toBeVisible();
  await expect(task).toBeVisible();
});
