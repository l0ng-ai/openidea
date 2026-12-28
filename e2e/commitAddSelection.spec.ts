import type { Page } from "@playwright/test";
import { expect, ipcCalls, openFromTree, stubDesktop, test, testWindows } from "./fixtures";

const root = "/dev/acme-api";
const paths = ["alpha/one.txt", "beta/two.txt", "other/three.txt"].map((rel) => `${root}/${rel}`);

async function stubVcsStatus(
  page: Page,
  groupByRepo: boolean,
  { untracked = paths, tracked }: { untracked?: string[]; tracked?: string },
) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ root, paths, groupByRepo, tracked }) => {
      const vcsModule = "/src/features/vcs/store.ts";
      const commitModule = "/src/features/vcs/commitStore.ts";
      const { useVcs, refreshNow } = await import(vcsModule);
      const { useCommit } = await import(commitModule);
      useCommit.setState({ groupByDir: true, groupByRepo, showUnversionedSeparately: true });
      const roots = groupByRepo ? paths.map((path) => path.slice(0, path.lastIndexOf("/"))) : [root];
      const branch = { head: "main", headCommit: "1111111", operation: null };
      const h = window.__ipc.handlers;
      h.vcs_branch_info = () => ({ ...branch, upstream: null, ahead: 0, behind: 0 });
      h.vcs_roots = () => roots.map((root) => ({ ...branch, root }));
      h.vcs_status = () => [
        ...paths.map((path, index) => ({
          path,
          relPath: path.slice((groupByRepo ? roots[index]! : root).length + 1),
          staged: null,
          unstaged: "untracked",
          renamedFrom: null,
        })),
        ...(tracked
          ? [
              {
                path: tracked,
                relPath: tracked.slice(root.length + 1),
                staged: null,
                unstaged: "modified",
                renamedFrom: null,
              },
            ]
          : []),
      ];
      h.vcs_stage = () => null;
      useVcs.setState({ available: true, root, repo: roots[0], branchesLoaded: false, stashesLoaded: false });
      await refreshNow();
    },
    { root, paths: untracked, groupByRepo, tracked },
  );
}

async function openUnversionedFiles(
  page: Page,
  groupByRepo: boolean,
  { commitShortcut = "Meta+k", ...status }: { commitShortcut?: string; untracked?: string[]; tracked?: string } = {},
) {
  await openFromTree(page, "build.gradle.kts");
  await stubVcsStatus(page, groupByRepo, status);
  await page.keyboard.press(commitShortcut);
  return page.getByRole("tree", { name: "Changes", exact: true });
}

testWindows("Add to VCS dismisses the Project tree's top-level context menu", async ({ workbench: page }) => {
  const untracked = [root + "/src/new.txt", root + "/outside.txt"];
  await stubVcsStatus(page, false, { untracked });
  const tree = page.getByRole("tree", { name: "Project" });
  await tree.getByRole("treeitem", { name: "src", exact: true }).click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(menu.getByRole("menuitem", { name: "Git", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /^Add to VCS/ })).toHaveCount(0);
  await expect(page.getByRole("menu")).toHaveCount(1);

  await page.keyboard.press("Control+Alt+a");
  await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual([{ paths: [untracked[0]] }]);
  await expect(menu).toHaveCount(0);
  await expect(tree).toBeFocused();
});

for (const menu of ["without a menu", "with the context menu open", "after closing the context menu"]) {
  testWindows(`Add to VCS stages the Unversioned Files group ${menu}`, async ({ workbench: page }) => {
    const tree = await openUnversionedFiles(page, false, { commitShortcut: "Control+k" });
    const group = tree.getByRole("treeitem", { name: /Unversioned Files/ });
    await group.click();
    await expect(tree).toBeFocused();
    if (menu !== "without a menu") {
      await group.click({ button: "right" });
      await expect(page.getByRole("menuitem", { name: /^Add to VCS/ })).toBeVisible();
      if (menu === "after closing the context menu") {
        await page.keyboard.press("Escape");
        await expect(tree).toBeFocused();
      }
    }
    await page.keyboard.press("Control+Alt+a");
    await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual([{ paths }]);
    await expect(page.getByRole("menu", { name: "Context menu" })).toHaveCount(0);
    await expect(tree).toBeFocused();
  });
}

testWindows("Add to VCS scopes the shortcut to the selected folder and files", async ({ workbench: page }) => {
  const nested = root + "/alpha/sub/nested.txt";
  const tree = await openUnversionedFiles(page, false, { commitShortcut: "Control+k", untracked: [...paths, nested] });
  await tree
    .getByRole("treeitem", { name: /Unversioned Files/ })
    .locator("[data-tree-toggle]")
    .click();
  await tree.getByText("alpha", { exact: true }).click();
  await page.keyboard.press("Control+Alt+a");
  const folder = { paths: [paths[0], nested] };
  await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual([folder]);

  const first = tree.getByText("one.txt", { exact: true });
  await first.click();
  await page.keyboard.press("Control+Alt+a");
  const single = { paths: [paths[0]] };
  await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual([folder, single]);

  await tree.getByText("two.txt", { exact: true }).click({ modifiers: ["Control"] });
  await first.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Git", exact: true }).hover();
  await expect(page.getByRole("menuitem", { name: /^Add Ctrl/ })).toBeVisible();
  await page.keyboard.press("Control+Alt+a");
  const selected = { paths: paths.slice(0, 2) };
  await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual([folder, single, selected]);

  await first.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Git", exact: true }).hover();
  await page.getByRole("menuitem", { name: /^Add Ctrl/ }).click();
  await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual([folder, single, selected, selected]);
});

testWindows("Add to VCS respects focus between the Commit tree and the editor", async ({ workbench: page }) => {
  const editorPath = root + "/build.gradle.kts";
  const tree = await openUnversionedFiles(page, false, {
    commitShortcut: "Control+k",
    untracked: [...paths, editorPath],
    tracked: root + "/tracked.txt",
  });
  await tree.getByText("tracked.txt", { exact: true }).click({ button: "right" });
  await expect(page.getByRole("menu", { name: "Context menu" })).toBeVisible();
  await page.keyboard.press("Control+Alt+a");
  await expect(page.getByRole("status").filter({ hasText: "Nothing to add" })).toBeVisible();
  expect(await ipcCalls(page, "vcs_stage")).toEqual([]);
  await expect(page.getByRole("menu", { name: "Context menu" })).toHaveCount(0);
  await expect(tree).toBeFocused();

  await tree.getByRole("treeitem", { name: /Unversioned Files/ }).click();
  const editor = page.locator("[data-editor-area] .cm-content");
  await editor.focus();
  await expect(editor).toBeFocused();
  await page.keyboard.press("Control+Alt+a");
  await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual([{ paths: [editorPath] }]);
});

testWindows(
  "Add to VCS reports a tracked editor file even with an unversioned tree selection",
  async ({ workbench: page }) => {
    const tree = await openUnversionedFiles(page, false, { commitShortcut: "Control+k" });
    await tree.getByRole("treeitem", { name: /Unversioned Files/ }).click();
    await page.locator("[data-editor-area] .cm-content").focus();
    await page.keyboard.press("Control+Alt+a");
    await expect(page.getByRole("status").filter({ hasText: "Nothing to add" })).toBeVisible();
    expect(await ipcCalls(page, "vcs_stage")).toEqual([]);
  },
);

async function openCommitDialogAllUnversioned(page: Page) {
  await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(
    async ({ root, paths }) => {
      const project = "/src/platform/project.ts";
      const { useProject } = await import(project);
      useProject.setState((s: { settings: Record<string, unknown> | null }) => {
        const settings = s.settings ?? {};
        const vcs = (settings.vcs ?? {}) as Record<string, unknown>;
        return {
          settings: {
            ...settings,
            vcs: { ...vcs, commit: { ...(vcs.commit as Record<string, unknown> | undefined), nonModal: false } },
          },
        };
      });
      const vcsModule = "/src/features/vcs/store.ts";
      const commitModule = "/src/features/vcs/commitStore.ts";
      const { useVcs, refreshNow } = await import(vcsModule);
      const { useCommit } = await import(commitModule);
      useCommit.setState({ groupByDir: true, groupByRepo: false, showUnversionedSeparately: true });
      const branch = { head: "main", headCommit: "1111111", operation: null };
      const h = window.__ipc.handlers;
      h.vcs_branch_info = () => ({ ...branch, upstream: null, ahead: 0, behind: 0 });
      h.vcs_roots = () => [{ ...branch, root }];
      h.vcs_status = () =>
        paths.map((path) => ({
          path,
          relPath: path.slice(root.length + 1),
          staged: null,
          unstaged: "untracked",
          renamedFrom: null,
        }));
      h.vcs_stage = () => null;
      useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
      await refreshNow();
    },
    { root, paths },
  );
  await page.keyboard.press("Meta+k");
  return page.getByRole("dialog", { name: "Commit Changes", exact: true });
}

test("Add to VCS keyboard shortcut stages the selected folder in the Commit Changes dialog", async ({
  workbench: page,
}) => {
  const dialog = await openCommitDialogAllUnversioned(page);
  const tree = dialog.getByRole("tree", { name: "Changes", exact: true });
  await tree
    .getByRole("treeitem", { name: /Unversioned Files/ })
    .locator("[data-tree-toggle]")
    .click();
  await tree.getByText("alpha", { exact: true }).click();
  await page.keyboard.press("Meta+Alt+a");
  await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual([{ paths: [paths[0]] }]);
});

test("Add to VCS in the Commit dialog ignores a leftover Local Changes selection", async ({ workbench: page }) => {
  const dialog = await openCommitDialogAllUnversioned(page);
  // Leave a selection in the shared store, as the Git window's Local Changes tab does;
  // the dialog's tree starts empty, so the shortcut must not stage it.
  await page.evaluate(async (path) => {
    const commitModule = "/src/features/vcs/commitStore.ts";
    const { useCommit } = await import(commitModule);
    useCommit.setState({ selection: [path], selectionKeys: ["leftover"] });
  }, paths[0]!);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Meta+Alt+a");
  await expect(page.getByRole("status").filter({ hasText: "Nothing to add" })).toBeVisible();
  expect(await ipcCalls(page, "vcs_stage")).toEqual([]);
});

for (const grouping of ["repositories", "folders"] as const) {
  test(`Add to VCS includes both selected ${grouping}`, async ({ workbench: page }) => {
    const tree = await openUnversionedFiles(page, grouping === "repositories");
    await tree
      .getByRole("treeitem", { name: /Unversioned Files/ })
      .locator("[data-tree-toggle]")
      .click();
    const first = tree.getByText("alpha", { exact: true });
    await first.click();
    await tree.getByText("beta", { exact: true }).click({ modifiers: ["Meta"] });
    await expect(tree.locator('[aria-selected="true"]')).toHaveCount(2);
    await first.click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Add to VCS/ }).click();
    const selected = paths.slice(0, 2);
    const expected = grouping === "repositories" ? selected.map((path) => ({ paths: [path] })) : [{ paths: selected }];
    await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual(expected);
  });
}

test("Add to VCS on the Unversioned Files header continues after a locked repository", async ({ workbench: page }) => {
  const tree = await openUnversionedFiles(page, true);
  await page.evaluate((locked) => {
    window.__ipc.handlers.vcs_stage = ({ paths }) => {
      if ((paths as string[]).includes(locked)) throw { kind: "io", message: "Git index is locked" };
    };
  }, paths[0]!);
  await tree.getByRole("treeitem", { name: /Unversioned Files/ }).click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Add to VCS/ }).click();
  await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual(paths.map((path) => ({ paths: [path] })));
  await expect(page.getByRole("alert").filter({ hasText: "Git index is locked" })).toContainText("alpha");
});
