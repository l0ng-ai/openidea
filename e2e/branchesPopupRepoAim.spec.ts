/**
 * Git Branches of a project with several repositories: the current repository is listed first,
 * and moving the pointer from a repository row toward its open branch list keeps that list open
 * while it crosses the other repository rows (like a submenu of a menu). Git is stubbed at the
 * IPC layer.
 */
import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

const ROOTS = ["/dev/acme/app", "/dev/acme/lib", "/dev/acme/tools", "/dev/acme/web"];

async function openBranches(page: Page) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ roots }) => {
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
      const repoName = (root: string) => root.split("/").pop()!;
      h.vcs_roots = () =>
        roots.map((root) => ({ root, operation: null, head: "main", headCommit: "1111111", hasRemotes: false }));
      h.vcs_branch_info = () => ({
        head: "main",
        headCommit: "1111111",
        upstream: null,
        ahead: 0,
        behind: 0,
        operation: null,
      });
      h.vcs_status = () => [];
      h.vcs_tags = () => [];
      h.vcs_branches = (args: { repo?: string | null }) => [
        branch("main", true),
        branch(`only-${repoName(args?.repo ?? roots[0]!)}`),
      ];
      const vcsModule = "/src/features/vcs/store.ts";
      const { useVcs, refreshNow, loadBranches } = await import(/* @vite-ignore */ vcsModule);
      // The window works on the third repository.
      useVcs.setState({ available: true, root: roots[0], repo: roots[2], branchesLoaded: false });
      await refreshNow();
      await loadBranches();
      const actionsModule = "/src/platform/actions.ts";
      const { executeAction } = await import(/* @vite-ignore */ actionsModule);
      await executeAction("vcs.branches");
    },
    { roots: ROOTS },
  );
  const list = page.getByRole("listbox", { name: "Repositories and branches" });
  await expect(list).toBeVisible();
  return list;
}

const center = async (locator: ReturnType<Page["locator"]>) => {
  const box = (await locator.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
};

test("multi-repository Git Branches lists the current repository first and keeps a branch list open on the way to it", async ({
  workbench: page,
}) => {
  const list = await openBranches(page);
  const rows = list.getByRole("option").filter({ has: page.locator("[data-row-key^='repo:']") });
  await expect(rows).toHaveCount(4);
  await expect(rows.first()).toContainText("tools");

  // Open the first repository's branches, then head diagonally into the list across the rows below.
  const first = await center(rows.nth(0));
  await page.mouse.move(first.x, first.y);
  const branchesOfTools = page.getByRole("dialog", { name: "Branches of tools" });
  await expect(branchesOfTools).toBeVisible();
  const target = (await branchesOfTools.boundingBox())!;
  const last = await center(rows.nth(3));
  await page.mouse.move(target.x + 12, last.y, { steps: 12 });
  await expect(branchesOfTools).toBeVisible();
  await expect(branchesOfTools.getByText("only-tools", { exact: true })).toBeVisible();

  // Moving straight onto another repository row switches to its branches.
  const second = await center(rows.nth(1));
  await page.mouse.move(second.x - 40, second.y);
  await page.mouse.move(second.x - 60, second.y);
  const branchesOfApp = page.getByRole("dialog", { name: "Branches of app" });
  await expect(branchesOfApp).toBeVisible();
  await expect(branchesOfTools).toBeHidden();

  // Stopping on a row while heading for the open list switches only after a short delay.
  const third = await center(rows.nth(2));
  const appList = (await branchesOfApp.boundingBox())!;
  await page.mouse.move(appList.x - 30, second.y);
  await page.mouse.move(appList.x - 6, third.y);
  await expect(branchesOfApp).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Branches of lib" })).toBeVisible();
  await expect(branchesOfApp).toBeHidden();
});

test("a repository's branch list resizes by its corner and reopens at that size (#8892)", async ({
  workbench: page,
}) => {
  const list = await openBranches(page);
  const rows = list.getByRole("option").filter({ has: page.locator("[data-row-key^='repo:']") });
  const first = await center(rows.nth(0));
  await page.mouse.move(first.x, first.y);
  let branches = page.getByRole("dialog", { name: "Branches of tools" });
  await expect(branches).toBeVisible();
  const before = (await branches.boundingBox())!;

  const corner = (await branches.getByRole("separator", { name: "Resize" }).boundingBox())!;
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
  await page.mouse.down();
  await page.mouse.move(corner.x + corner.width / 2 + 120, corner.y + corner.height / 2 + 60, { steps: 5 });
  await page.mouse.up();
  const grown = (await branches.boundingBox())!;
  expect(grown.width).toBeCloseTo(before.width + 120, 0);
  expect(grown.height).toBeCloseTo(before.height + 60, 0);

  // Another repository's list opens at the size the last one was given.
  const second = await center(rows.nth(1));
  await page.mouse.move(second.x - 40, second.y);
  await page.mouse.move(second.x - 60, second.y);
  branches = page.getByRole("dialog", { name: "Branches of app" });
  await expect(branches).toBeVisible();
  const reopened = (await branches.boundingBox())!;
  expect(reopened.width).toBeCloseTo(grown.width, 0);
  expect(reopened.height).toBeCloseTo(grown.height, 0);
});

test.describe("phone repositories", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 667 } });

  test("tapping a repository opens its branches and Back returns one level", async ({ page }) => {
    await page.goto("/");
    await page.locator("[data-mobile-shell]").waitFor();
    const list = await openBranches(page);
    await list.locator("[data-row-key^='repo:']").first().tap();
    const repo = page.getByRole("dialog", { name: "Branches of tools" });
    await repo.getByText("only-tools", { exact: true }).tap();
    const actions = page.locator('[data-phone-sheet="bottom"]');
    await expect(actions.getByRole("menuitem", { name: "Checkout", exact: true })).toBeInViewport({ ratio: 1 });
    await actions.getByRole("button", { name: "Back" }).tap();
    await repo.getByRole("button", { name: "Back" }).tap();
    await expect(repo).toBeHidden();
    await expect(list).toBeInViewport();
  });
});
