import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("the Git Merge form shows the command and selected options", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await stubDesktop(page);
  await page.evaluate(async () => {
    const root = "/dev/acme-api";
    const service = `${root}/service`;
    const branchInfo = (repo: unknown) => ({
      head: repo === service ? "release" : "main",
      headCommit: "a1234567",
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: null,
    });
    localStorage.setItem(`openidea.vcs.recentBranches:${root}`, JSON.stringify(["feature/api"]));
    const handlers = window.__ipc.handlers;
    handlers.vcs_branch_info = ({ repo }) => branchInfo(repo);
    handlers.vcs_branches = ({ repo }) => [
      { name: branchInfo(repo).head, remote: false, current: true },
      { name: repo === service ? "feature/service" : "feature/api", remote: false, current: false },
    ];
    handlers.vcs_merge_with = () => null;
    const store = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ store);
    useVcs.setState({ root, roots: [root, service], repo: root, branch: branchInfo(root), available: true });
    const context = "/src/platform/context.ts";
    const { setContext } = await import(/* @vite-ignore */ context);
    setContext("vcsAvailable", true);
    const actions = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actions);
    await executeAction("vcs.merge");
  });

  const dialog = page.getByRole("dialog", { name: /Merge into/ });
  const command = dialog.getByText("git merge", { exact: true });
  const repo = dialog.getByRole("button", { name: "Repository", exact: true });
  const branch = dialog.getByRole("button", { name: "Branch to merge", exact: true });
  const merge = dialog.getByRole("button", { name: "Merge", exact: true });
  const modifyOptions = dialog.getByRole("button", { name: "Modify options" });
  await expect(command).toBeVisible();
  const { repoBox, commandBox, branchBox } = await dialog.evaluate((el) => {
    const box = (selector: string) => {
      const { x, y, width, height } = el.querySelector(selector)!.getBoundingClientRect();
      return { x, y, width, height };
    };
    return {
      repoBox: box('button[aria-label="Repository"]'),
      commandBox: box("code"),
      branchBox: box('button[aria-label="Branch to merge"]'),
    };
  });
  expect(repoBox.x + repoBox.width).toBeLessThan(commandBox.x);
  expect(commandBox.x + commandBox.width).toBeLessThan(branchBox.x);
  expect(Math.abs(repoBox.y + repoBox.height / 2 - (branchBox.y + branchBox.height / 2))).toBeLessThan(1);
  await expect(repo).toBeFocused();
  await expect(branch).toHaveText("feature/api");

  await repo.click();
  await page.getByRole("option", { name: "service", exact: true }).click();
  await expect(dialog).toHaveAccessibleName("Merge into release");
  await branch.click();
  await page.getByRole("option", { name: "feature/service", exact: true }).click();
  await expect(merge).toBeEnabled();
  await modifyOptions.click();
  await page.getByRole("menuitemcheckbox", { name: "--no-ff", exact: true }).click();
  const flags = dialog.getByRole("group", { name: "Merge options" });
  await expect(flags).toHaveText("--no-ff");
  await modifyOptions.click();
  await expect(page.getByRole("menuitemcheckbox", { name: "--ff-only", exact: true })).toBeDisabled();
  await page.getByRole("menuitemcheckbox", { name: "-m (commit message)", exact: true }).click();
  await expect(flags).toHaveText("--no-ff-m");

  const message = dialog.getByRole("textbox", { name: "Commit message", exact: true });
  await expect(message).toHaveCSS("font-size", await branch.evaluate((el) => getComputedStyle(el).fontSize));
  await page.setViewportSize({ width: 410, height: 620 });
  const narrowRepo = (await repo.boundingBox())!;
  const narrowBranch = (await branch.boundingBox())!;
  expect(narrowRepo.y + narrowRepo.height).toBeLessThan(narrowBranch.y);
  expect(narrowBranch.x + narrowBranch.width).toBeLessThan(410);
  await message.fill("Merge service changes\n\nReviewed the service update.");
  await merge.click();

  await expect
    .poll(() => ipcCalls(page, "vcs_merge_with"))
    .toEqual([
      {
        repo: "/dev/acme-api/service",
        branches: ["refs/heads/feature/service"],
        options: {
          noFf: true,
          ffOnly: false,
          squash: false,
          noCommit: false,
          noVerify: false,
          allowUnrelatedHistories: false,
          message: "Merge service changes\n\nReviewed the service update.",
        },
      },
    ]);
});

test("the branch list shows a remembered branch at its end in a short window", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1000, height: 640 });
  await stubDesktop(page);
  await page.evaluate(async () => {
    const root = "/dev/acme-api";
    localStorage.setItem(`openidea.vcs.mergeOptions:${root}`, JSON.stringify({ ref: "refs/remotes/origin/main" }));
    const info = { head: "topic", headCommit: "a1234567", upstream: null, ahead: 0, behind: 0, operation: null };
    window.__ipc.handlers.vcs_branch_info = () => info;
    window.__ipc.handlers.vcs_branches = () => [
      ...Array.from({ length: 30 }, (_, i) => ({ name: `feature/${i}`, remote: false, current: false })),
      { name: "origin/main", remote: true, current: false },
    ];
    const store = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ store);
    useVcs.setState({ root, roots: [root], repo: root, branch: info, available: true });
    const context = "/src/platform/context.ts";
    (await import(/* @vite-ignore */ context)).setContext("vcsAvailable", true);
    const actions = "/src/platform/actions.ts";
    await (await import(/* @vite-ignore */ actions)).executeAction("vcs.merge");
  });

  const branch = page.getByRole("button", { name: "Branch to merge", exact: true });
  await expect(branch).toHaveText("origin/main");
  await branch.press("ArrowDown");
  await expect(page.getByRole("option", { name: "origin/main" })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(branch).toBeFocused();
});
