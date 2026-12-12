/**
 * The status bar's Git Branch widget (off by default, as in IDEA's New UI): switched on from the
 * status bar's context menu, it shows the branch and opens Git Branches above itself.
 */
import { expect, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";

test.beforeEach(async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async (root) => {
    const h = window.__ipc.handlers;
    const branch = (name: string, current = false) => ({
      name,
      current,
      remote: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      lastCommitMs: null,
      commit: "1111111",
    });
    h.vcs_roots = () => [{ root, operation: null, head: "feature/login", headCommit: "1111111" }];
    h.vcs_branch_info = () => ({
      head: "feature/login",
      headCommit: "1111111",
      upstream: "origin/feature/login",
      ahead: 1,
      behind: 2,
      operation: null,
    });
    h.vcs_status = () => [];
    h.vcs_tags = () => [];
    h.vcs_branches = () => [branch("main"), branch("feature/login", true)];
    const storeModule = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ storeModule);
    h.settings_set = (args) => {
      const { key, value } = args as { key: string; value: string };
      const next = structuredClone(useProject.getState().settings ?? {}) as Record<string, unknown>;
      const path = key.split(".");
      let node = next;
      for (const seg of path.slice(0, -1)) {
        node[seg] ??= {};
        node = node[seg] as Record<string, unknown>;
      }
      node[path[path.length - 1]!] = JSON.parse(value);
      useProject.setState({ settings: next as never });
      return next;
    };
    const vcsModule = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
    useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
    await refreshNow();
  }, ROOT);
});

test("Git Branch status bar widget is off by default and opens Git Branches above itself", async ({
  workbench: page,
}) => {
  const widget = page.locator('[data-status-item="vcs.statusBranch"]').getByRole("button");
  await expect(page.locator('[data-branches-widget="toolbar"]')).toContainText("feature/login");
  await expect(widget).toHaveCount(0);

  const bar = page.getByRole("contentinfo", { name: "Status bar" });
  const barBox = (await bar.boundingBox())!;
  await page.mouse.click(barBox.x + barBox.width / 2, barBox.y + barBox.height / 2, { button: "right" });
  const menu = page.getByRole("menu");
  await menu.getByRole("menuitemcheckbox", { name: "Git Branch", checked: false }).click();
  await expect(widget).toContainText("feature/login");
  await expect(widget.locator("svg")).not.toHaveCount(0);

  await widget.click();
  const popup = page.getByRole("dialog", { name: "Git Branches" });
  await expect(popup.getByRole("listbox", { name: "Branches" })).toBeVisible();
  await popup.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const popupBox = (await popup.boundingBox())!;
  const widgetBox = (await widget.boundingBox())!;
  expect(popupBox.y + popupBox.height).toBeLessThanOrEqual(widgetBox.y + 1);
  await expect(widget).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('[data-branches-widget="toolbar"]')).toHaveAttribute("aria-expanded", "false");
  await page.screenshot({
    path: "test-results/status-bar-git-branch.png",
    animations: "disabled",
  });
});

test("Git Branches opened from the status bar resizes by its top edge and corner", async ({ workbench: page }) => {
  const bar = page.getByRole("contentinfo", { name: "Status bar" });
  const barBox = (await bar.boundingBox())!;
  await page.mouse.click(barBox.x + barBox.width / 2, barBox.y + barBox.height / 2, { button: "right" });
  await page.getByRole("menu").getByRole("menuitemcheckbox", { name: "Git Branch", checked: false }).click();
  await page.locator('[data-status-item="vcs.statusBranch"]').getByRole("button").click();
  const popup = page.getByRole("dialog", { name: "Git Branches" });
  await expect(popup.getByRole("listbox", { name: "Branches" })).toBeVisible();
  await popup.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const before = (await popup.boundingBox())!;
  const bottom = before.y + before.height;
  const right = before.x + before.width;

  const drag = async (x: number, y: number, dx: number, dy: number) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 5 });
    await page.mouse.up();
  };

  // The top edge: the height only, the bottom edge stays by the status bar.
  await drag(before.x + before.width / 2, before.y + 2, 0, -80);
  const taller = (await popup.boundingBox())!;
  expect(taller.height).toBeCloseTo(before.height + 80, 0);
  expect(taller.width).toBeCloseTo(before.width, 0);
  expect(taller.y + taller.height).toBeCloseTo(bottom, 0);

  // The corner away from the anchor: the widget is at the right end, so that is the top left.
  const corner = (await popup.getByRole("separator", { name: "Resize" }).boundingBox())!;
  await drag(corner.x + corner.width / 2, corner.y + corner.height / 2, -120, -60);
  const grown = (await popup.boundingBox())!;
  expect(grown.width).toBeCloseTo(taller.width + 120, 0);
  expect(grown.height).toBeCloseTo(taller.height + 60, 0);
  expect(grown.x + grown.width).toBeCloseTo(right, 0);
  expect(grown.y + grown.height).toBeCloseTo(bottom, 0);
  await page.screenshot({
    path: "test-results/status-bar-git-branch-resized.png",
    animations: "disabled",
  });

  // A smaller window: the resized popup stays on screen.
  await page.setViewportSize({ width: 440, height: 400 });
  await expect.poll(async () => (await popup.boundingBox())!.x).toBeGreaterThanOrEqual(0);
  await expect.poll(async () => (await popup.boundingBox())!.y).toBeGreaterThanOrEqual(0);
});

test("Git Branch status bar widget shows a long branch name whole", async ({ workbench: page }) => {
  const long = "feature/JIRA-12345-show-the-whole-branch-name-in-the-status-bar";
  await page.evaluate(
    async ({ root, long }) => {
      const h = window.__ipc.handlers;
      h.vcs_roots = () => [{ root, operation: null, head: long, headCommit: "1111111" }];
      h.vcs_branch_info = () => ({
        head: long,
        headCommit: "1111111",
        upstream: null,
        ahead: 0,
        behind: 0,
        operation: null,
      });
      const vcsModule = "/src/features/vcs/store.ts";
      const { refreshNow } = await import(/* @vite-ignore */ vcsModule);
      await refreshNow();
    },
    { root: ROOT, long },
  );
  const bar = page.getByRole("contentinfo", { name: "Status bar" });
  const barBox = (await bar.boundingBox())!;
  await page.mouse.click(barBox.x + barBox.width / 2, barBox.y + barBox.height / 2, { button: "right" });
  await page.getByRole("menu").getByRole("menuitemcheckbox", { name: "Git Branch", checked: false }).click();
  const widget = page.locator('[data-status-item="vcs.statusBranch"]').getByRole("button");
  await expect(widget).toContainText(long);
  const name = widget.locator("span", { hasText: long });
  // The whole name fits: the widget is no longer capped at a few characters past "feature/".
  await expect.poll(() => name.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});
