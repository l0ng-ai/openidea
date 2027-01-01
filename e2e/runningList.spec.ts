import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/** Two live runs, the second one's tab in front. */
async function startRuns(page: Page) {
  await page.evaluate(async () => {
    const storePath = "/src/features/run/store.ts";
    const { useRun } = await import(storePath);
    const session = (name: string, runId: number) => ({
      id: `run:${name}`,
      config: {
        id: name,
        name,
        kind: "shell",
        command: "sleep",
        args: ["60"],
        env: {},
        cwd: null,
        detected: false,
        isTest: false,
        debugAdapter: null,
      },
      runId,
      status: "running",
      exitCode: null,
      startedAt: Date.now() + runId,
      endedAt: null,
      stdinClosed: false,
    });
    useRun.setState({ sessions: [session("gateway", 1), session("worker", 2)], activeSession: "run:worker" });
  });
}

test("Show Running List brings the chosen run to the front from the keyboard", async ({ workbench: page }) => {
  await startRuns(page);
  await page.keyboard.press("Meta+Shift+a");
  const search = page.locator("input:focus");
  await expect(search).toBeVisible();
  await search.fill("Show Running List");
  await expect(page.getByRole("option", { name: /Show Running List/ }).first()).toBeVisible();
  await page.keyboard.press("Enter");

  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["gateway", "worker"]);
  await expect(menu.getByRole("menuitem", { name: "gateway" })).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(menu).toBeHidden();
  const run = page.getByRole("region", { name: "Run", exact: true });
  await expect(run.getByRole("tab", { name: "gateway" })).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => run.evaluate((el) => el.contains(document.activeElement))).toBe(true);
});
