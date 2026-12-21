import type { AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const task: AgentTask = {
  id: "composer-icons",
  title: "Composer icons",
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

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: Memory is distinct from Schedule and matches peer composer icon styling`, async ({
    workbench: page,
  }, testInfo) => {
    await page.evaluate(
      async ({ task, theme }) => {
        const storePath = "/src/features/agents/store.ts";
        const themePath = "/src/workbench/theme.ts";
        const store = await import(storePath);
        await (await import(themePath)).setTheme(theme);
        store.useAgents.setState({
          loaded: true,
          error: null,
          tasks: new Map([[task.id, task]]),
          entries: new Map([[task.id, []]]),
          sessionLocation: "editor",
        });
        store.openTask(task.id);
      },
      { task, theme },
    );

    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByRole("button", { name: "Add Context" }).click();
    const menu = page.getByRole("menu", { name: "Add Context" });
    const reference = menu.getByRole("menuitem", { name: "Reference a File (@)" });
    const attach = menu.getByRole("menuitem", { name: "Attach File…" });
    const skills = menu.getByRole("menuitem", { name: "Skills…" });
    const memory = menu.getByRole("menuitem", { name: "Memory…" });
    const schedule = menu.getByRole("menuitem", { name: "Schedule or Loop Message" });
    const scheduleIcon = schedule.locator("svg").first();
    const peerColour = await scheduleIcon.locator("circle").evaluate((el) => getComputedStyle(el).stroke);
    await expect(reference.locator("svg path")).toHaveCSS("stroke", peerColour);
    await expect(attach.locator("svg path")).toHaveCSS("stroke", peerColour);
    await expect(memory.locator("svg path")).toHaveCSS("stroke", peerColour);
    await expect(skills.locator("svg path")).toHaveCSS("stroke", peerColour);
    const peerSize = await scheduleIcon.evaluate((el) => {
      const { width, height } = getComputedStyle(el);
      return { width, height };
    });
    await expect(reference.locator("svg")).toHaveCSS("width", peerSize.width);
    await expect(reference.locator("svg")).toHaveCSS("height", peerSize.height);
    await expect(attach.locator("svg")).toHaveCSS("width", peerSize.width);
    await expect(attach.locator("svg")).toHaveCSS("height", peerSize.height);
    await expect(skills.locator("svg")).toHaveCSS("width", peerSize.width);
    await expect(skills.locator("svg")).toHaveCSS("height", peerSize.height);
    await expect(memory.locator("svg")).toHaveCSS("width", peerSize.width);
    await expect(memory.locator("svg")).toHaveCSS("height", peerSize.height);
    await skills.hover();
    await expect(skills.locator("svg path")).toHaveCSS("stroke", peerColour);
    await menu.screenshot({ path: testInfo.outputPath("add-context.png"), animations: "disabled" });
    expect(await reference.locator("svg").innerHTML()).not.toBe(await attach.locator("svg").innerHTML());
    expect(await memory.locator("svg").innerHTML()).not.toBe(await scheduleIcon.innerHTML());
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  });

  test(`${theme}: running session Queue and Stop use frameless 16px icons`, async ({ workbench: page }, testInfo) => {
    await page.evaluate(
      async ({ task, theme }) => {
        const storePath = "/src/features/agents/store.ts";
        const themePath = "/src/workbench/theme.ts";
        const store = await import(storePath);
        await (await import(themePath)).setTheme(theme);
        store.useAgents.setState({
          loaded: true,
          error: null,
          tasks: new Map([[task.id, { ...task, status: "running" }]]),
          entries: new Map([[task.id, []]]),
          sessionLocation: "editor",
        });
        store.openTask(task.id);
      },
      { task, theme },
    );

    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByRole("textbox", { name: "Message", exact: true }).fill("Follow up");
    const queue = page.getByRole("button", { name: "Queue", exact: true });
    const stop = page.getByRole("button", { name: "Stop" });
    for (const button of [queue, stop]) {
      await expect(button).toBeVisible();
      await expect(button).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(button).toHaveCSS("box-shadow", "none");
      await expect(button.locator("svg")).toHaveCSS("width", "16px");
      await expect(button.locator("svg")).toHaveCSS("height", "16px");
    }
    await page
      .locator("[data-agent-composer]")
      .filter({ has: queue })
      .screenshot({
        path: testInfo.outputPath(`queue-${theme}.png`),
        animations: "disabled",
      });
  });
}
