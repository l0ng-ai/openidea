import { expect, test } from "./fixtures";

test("task status marks align across timestamps and stay in place on hover", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { useAgents } = await import(storePath);
    const now = Date.now();
    const tasks = [0, 9, 12, 20].map((minutes) => ({
      id: `run-${minutes}`,
      title: `Task last active ${minutes} minutes ago`,
      status: minutes === 20 ? "ready" : "running",
      interrupted: minutes === 20 ? { reason: "restart", atMs: now } : null,
      provider: "codex",
      isolation: "local",
      updatedMs: minutes === 20 ? null : now - minutes * 60_000,
    }));
    useAgents.setState({
      loaded: true,
      tasks: new Map(tasks.map((task) => [task.id, task])),
      docked: null,
    });
    (await import(contributionsPath)).toolWindowService().show("agents", true);
  });
  const tree = page.getByRole("tree", { name: "Agent tasks" });
  const marks = tree.getByRole("status");
  await expect(marks).toHaveCount(3);
  const newest = tree.getByRole("treeitem", { name: /Task last active 0 minutes ago/ });
  const mark = (await newest.getByRole("status").boundingBox())!;
  const timestamp = (await newest.getByText("now", { exact: true }).boundingBox())!;
  expect(timestamp.x - (mark.x + mark.width)).toBeLessThan(14);
  const centers = () =>
    marks.evaluateAll((icons) =>
      icons.map((icon) => {
        const { x, width } = icon.getBoundingClientRect();
        return Math.round((x + width / 2) * 10) / 10;
      }),
    );
  const aligned = Array<number>(3).fill((await centers())[0]!);
  await expect.poll(centers).toEqual(aligned);
  const row = tree.getByRole("treeitem", { name: /Task last active 9 minutes ago/ });
  await row.hover();
  await expect(row.getByText("9m", { exact: true })).toBeVisible();
  await expect(row.getByRole("button")).toHaveCount(1);
  await expect(row.getByRole("button", { name: "Preview", exact: true })).toBeVisible();
  await expect.poll(centers).toEqual(aligned);
  const paused = tree.getByRole("treeitem", { name: /Task last active 20 minutes ago/ });
  await expect(paused.getByText(/^\d+d$/)).toHaveCount(0);
  await paused.hover();
  for (const name of ["Resume", "Archive"]) {
    await expect(paused.getByRole("button", { name, exact: true })).toBeVisible();
  }
  await expect(paused.getByRole("button")).toHaveCount(3);
  const archive = (await paused.getByRole("button", { name: "Archive", exact: true }).boundingBox())!;
  expect(archive.x + archive.width).toBeCloseTo(timestamp.x + timestamp.width, 0);
  await expect.poll(centers).toEqual(aligned);
});
