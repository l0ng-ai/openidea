/** Linux browser acceptance: synthetic MemoryFs + mocked native IPC, real menu/dialog/action UI. */
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const setup = async (page: Page) =>
  page.evaluate(async () => {
    const root = "/dev/acme-api";
    const fsModule = "/src/features/project-tree/fs.ts";
    const ipcModule = "/src/platform/ipc.ts";
    const vcsStoreModule = "/src/features/vcs/store.ts";
    const treeStoreModule = "/src/features/project-tree/store.ts";
    const { projectFs } = await import(/* @vite-ignore */ fsModule);
    const { commands } = await import(/* @vite-ignore */ ipcModule);
    const fs = projectFs(root);
    fs.ignored.add(`${root}/build`);
    await fs.createFile(`${root}/notes.txt`);
    const ignored = {
      path: `${root}/build/`,
      relPath: "build/",
      staged: null,
      unstaged: "ignored",
      renamedFrom: null,
      dir: true,
    };
    commands.vcsIgnoredFiles = async () => ({ status: "ok", data: [ignored] });
    commands.vcsStage = async (paths: string[]) => {
      document.body.dataset.staged = JSON.stringify(paths);
      return { status: "ok", data: null };
    };
    commands.vcsStageForced = async (paths: string[]) => {
      document.body.dataset.forced = JSON.stringify(paths);
      return { status: "ok", data: null };
    };
    commands.vcsStatus = async () => ({
      status: "ok",
      data: [
        { path: `${root}/notes.txt`, relPath: "notes.txt", staged: null, unstaged: "untracked", renamedFrom: null },
      ],
    });
    commands.vcsRoots = async () => ({
      status: "ok",
      data: [{ root, operation: null, head: "main", headCommit: null }],
    });
    commands.vcsBranchInfo = async () => ({
      status: "ok",
      data: { head: "main", headCommit: null, upstream: null, ahead: 0, behind: 0, operation: null },
    });
    const { useVcs } = await import(/* @vite-ignore */ vcsStoreModule);
    useVcs.setState({ available: true, root, repo: root, roots: [root] });
    await (await import(/* @vite-ignore */ treeStoreModule)).reloadAll();
  });

/** Right-clicks the tree selection and opens Git ▸ Add; the shortcut label follows the host keymap. */
const addFromMenu = async (page: Page) => {
  await page.getByRole("menuitem", { name: "Git", exact: true }).hover();
  await page.getByRole("menuitem", { name: /^Add [⌥C]/ }).click();
};

test("Git ▸ Add of an ignored folder asks, then force-adds it", async ({ workbench: page }) => {
  await setup(page);
  await page.getByRole("treeitem", { name: "build", exact: true }).click({ button: "right" });
  await addFromMenu(page);
  const dialog = page.getByRole("dialog").filter({ hasText: "Add Ignored Files to Git" });
  await expect(dialog).toContainText("These files are ignored by .gitignore. Add them anyway?");
  await expect(dialog).toContainText("build");
  const captureDir = process.env.OPENIDEA_ACCEPTANCE_DIR;
  if (captureDir) await page.screenshot({ path: `${captureDir}/01-add-ignored-confirm.png`, animations: "disabled" });
  await expect(page.locator("body")).not.toHaveAttribute("data-forced");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-forced", JSON.stringify(["/dev/acme-api/build"]));
  await expect(page.locator("body")).not.toHaveAttribute("data-staged");
});

test("declining the confirmation still adds the unversioned files of the selection", async ({ workbench: page }) => {
  await setup(page);
  await page.getByRole("treeitem", { name: "build", exact: true }).click();
  await page.getByRole("treeitem", { name: "notes.txt", exact: true }).click({ modifiers: ["Meta"] });
  // The workbench reads ⌘ as the additive modifier on every host (see e2e/fixtures.ts).
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const module = "/src/workbench/contributions.ts";
        return (await import(/* @vite-ignore */ module)).projectViewSelection();
      }),
    )
    .toEqual(["/dev/acme-api/build", "/dev/acme-api/notes.txt"]);
  await page.getByRole("treeitem", { name: "notes.txt", exact: true }).click({ button: "right" });
  await addFromMenu(page);
  const dialog = page.getByRole("dialog").filter({ hasText: "Add Ignored Files to Git" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator("body")).toHaveAttribute("data-staged", JSON.stringify(["/dev/acme-api/notes.txt"]));
  await expect(page.locator("body")).not.toHaveAttribute("data-forced");
});
