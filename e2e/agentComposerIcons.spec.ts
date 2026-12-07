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
    const skills = menu.getByRole("menuitem", { name: "Skills…" });
    const memory = menu.getByRole("menuitem", { name: "Memory…" });
    const schedule = menu.getByRole("menuitem", { name: "Schedule or Loop Message" });
    const scheduleIcon = schedule.locator("svg").first();
    const peerColour = await scheduleIcon.locator("circle").evaluate((el) => getComputedStyle(el).stroke);
    await expect(memory.locator("svg path")).toHaveCSS("stroke", peerColour);
    await expect(skills.locator("svg path")).toHaveCSS("stroke", peerColour);
    const peerSize = await scheduleIcon.evaluate((el) => {
      const { width, height } = getComputedStyle(el);
      return { width, height };
    });
    await expect(skills.locator("svg")).toHaveCSS("width", peerSize.width);
    await expect(skills.locator("svg")).toHaveCSS("height", peerSize.height);
    await expect(memory.locator("svg")).toHaveCSS("width", peerSize.width);
    await expect(memory.locator("svg")).toHaveCSS("height", peerSize.height);
    await skills.hover();
    await expect(skills.locator("svg path")).toHaveCSS("stroke", peerColour);
    await menu.screenshot({ path: testInfo.outputPath("add-context.png"), animations: "disabled" });
    expect(await memory.locator("svg").innerHTML()).not.toBe(await scheduleIcon.innerHTML());
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  });

  test(`${theme}: running session Stop button is frameless with a 16px icon`, async ({ workbench: page }, testInfo) => {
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
    const stop = page.getByRole("button", { name: "Stop" });
    await expect(stop).toBeVisible();
    await expect(stop).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(stop).toHaveCSS("box-shadow", "none");
    await expect(stop.locator("svg")).toHaveCSS("width", "16px");
    await expect(stop.locator("svg")).toHaveCSS("height", "16px");
    await stop.locator("..").screenshot({ path: testInfo.outputPath(`stop-${theme}.png`), animations: "disabled" });
  });
}
