/**
 * Dragging an unversioned file onto a changelist in the Commit tool window: it is
 * added to Git (IDEA's Unversioned Files behaviour) and joins that list.
 */
import type { Page } from "@playwright/test";
import { expect, ipcCalls, openFromTree, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";

/** A repository with a modified tracked file and an untracked one; staging tracks the latter. */
async function stubRepository(page: Page) {
  await stubDesktop(page);
  await page.evaluate(async (root) => {
    let staged = false;
    const h = window.__ipc.handlers;
    h.vcs_roots = () => [{ root, operation: null, head: "main", headCommit: "1111111" }];
    h.vcs_branch_info = () => ({
      head: "main",
      headCommit: "1111111",
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: null,
    });
    h.vcs_status = () => [
      {
        path: `${root}/build.gradle.kts`,
        relPath: "build.gradle.kts",
        staged: null,
        unstaged: "modified",
        renamedFrom: null,
      },
      {
        path: `${root}/notes.txt`,
        relPath: "notes.txt",
        staged: staged ? "added" : null,
        unstaged: staged ? null : "untracked",
        renamedFrom: null,
      },
    ];
    h.vcs_stage = () => {
      staged = true;
      return null;
    };
    const vcsModule = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
    useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
    await refreshNow();
  }, ROOT);
}

test("dragging an unversioned file onto a changelist adds it to Git", async ({ workbench: page }) => {
  await openFromTree(page, "build.gradle.kts");
  await stubRepository(page);
  await page.keyboard.press("Meta+k");
  const panel = page.getByRole("region", { name: "Commit", exact: true });
  const changes = panel.getByRole("tree", { name: "Changes" });

  // Unversioned Files starts collapsed.
  await changes
    .getByRole("treeitem", { name: /Unversioned Files/ })
    .locator("[data-tree-toggle]")
    .click();
  const source = changes.getByText("notes.txt", { exact: true });
  await expect(source).toBeVisible();
  const target = changes.getByText("Changes", { exact: true }).first();
  const from = (await source.boundingBox())!;
  const to = (await target.boundingBox())!;

  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
  await page.mouse.up();

  // The drop adds the file to Git instead of only moving a changelist assignment.
  await expect.poll(async () => (await ipcCalls(page, "vcs_stage")).length).toBe(1);
  expect((await ipcCalls(page, "vcs_stage"))[0]).toMatchObject({ paths: [`${ROOT}/notes.txt`] });

  // It is versioned now: the Unversioned Files group is gone and the file stays under Changes.
  await expect(changes.getByRole("treeitem", { name: /Unversioned Files/ })).toHaveCount(0);
  await expect(changes.getByRole("treeitem", { name: /notes\.txt/ })).toBeVisible();
});

test("dragging one changelist onto another moves all of its files (PyCharm style)", async ({ workbench: page }) => {
  await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(async (root) => {
    const h = window.__ipc.handlers;
    h.vcs_roots = () => [{ root, operation: null, head: "main", headCommit: "1111111" }];
    h.vcs_branch_info = () => ({
      head: "main",
      headCommit: "1111111",
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: null,
    });
    h.vcs_status = () => [
      {
        path: `${root}/build.gradle.kts`,
        relPath: "build.gradle.kts",
        staged: null,
        unstaged: "modified",
        renamedFrom: null,
      },
      {
        path: `${root}/settings.gradle.kts`,
        relPath: "settings.gradle.kts",
        staged: null,
        unstaged: "modified",
        renamedFrom: null,
      },
    ];

    const listsPath = "/src/features/vcs/changelists.ts";
    const { initialChangelists, useChangelists } = await import(/* @vite-ignore */ listsPath);
    const state = initialChangelists();
    state.lists.push({ id: "dd", name: "dd", comment: "" });
    state.files = { "build.gradle.kts": "default", "settings.gradle.kts": "default" };
    useChangelists.setState({ state, root, loaded: true });

    const vcsModule = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
    useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
    await refreshNow();
  }, ROOT);

  await page.keyboard.press("Meta+k");
  const changes = page.getByRole("region", { name: "Commit", exact: true }).getByRole("tree", { name: "Changes" });
  const source = changes.getByRole("treeitem", { name: /Changes/ }).first();
  const target = changes.getByRole("treeitem", { name: /dd/ }).first();
  await expect(source).toBeVisible();
  await expect(target).toBeVisible();
  const from = (await source.boundingBox())!;
  const to = (await target.boundingBox())!;

  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();

  await expect
    .poll(async () =>
      page.evaluate(async () => {
        const listsPath = "/src/features/vcs/changelists.ts";
        const { useChangelists } = await import(/* @vite-ignore */ listsPath);
        return useChangelists.getState().state.files;
      }),
    )
    .toEqual({ "build.gradle.kts": "dd", "settings.gradle.kts": "dd" });
});

/** A repository with two untracked files; staging flips both to `added`. */
async function stubUnversionedRepository(page: Page) {
  await stubDesktop(page);
  await page.evaluate(async (root) => {
    const staged = new Set<string>();
    const h = window.__ipc.handlers;
    h.vcs_roots = () => [{ root, operation: null, head: "main", headCommit: "1111111" }];
    h.vcs_branch_info = () => ({
      head: "main",
      headCommit: "1111111",
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: null,
    });
    h.vcs_status = () => [
      {
        path: `${root}/build.gradle.kts`,
        relPath: "build.gradle.kts",
        staged: null,
        unstaged: "modified",
        renamedFrom: null,
      },
      ...["notes.txt", "todo.txt"].map((rel) => ({
        path: `${root}/${rel}`,
        relPath: rel,
        staged: staged.has(rel) ? "added" : null,
        unstaged: staged.has(rel) ? null : "untracked",
        renamedFrom: null,
      })),
    ];
    h.vcs_stage = (args: Record<string, unknown>) => {
      const paths = (args.paths as string[] | undefined) ?? [];
      for (const p of paths) staged.add(p.slice(root.length + 1));
      return null;
    };
    const vcsModule = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
    useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
    await refreshNow();
  }, ROOT);
}

async function changelistFiles(page: Page) {
  return page.evaluate(async () => {
    const listsPath = "/src/features/vcs/changelists.ts";
    const { useChangelists } = await import(/* @vite-ignore */ listsPath);
    return useChangelists.getState().state.files;
  });
}

async function dragTree(page: Page, from: { x: number; y: number; width: number; height: number }, to: typeof from) {
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
}

test("dragging the Unversioned Files header onto a changelist adds all of them", async ({ workbench: page }) => {
  await openFromTree(page, "build.gradle.kts");
  await stubUnversionedRepository(page);
  await page.keyboard.press("Meta+k");
  const changes = page.getByRole("region", { name: "Commit", exact: true }).getByRole("tree", { name: "Changes" });

  const source = changes.getByRole("treeitem", { name: /Unversioned Files/ });
  const target = changes.getByRole("treeitem", { name: /Changes/ }).first();
  await expect(source).toBeVisible();
  await dragTree(page, (await source.boundingBox())!, (await target.boundingBox())!);

  // Every unversioned file is added to Git and joins the list.
  await expect
    .poll(() => ipcCalls(page, "vcs_stage").then((calls) => calls.flat()))
    .toEqual([{ paths: [`${ROOT}/notes.txt`, `${ROOT}/todo.txt`] }]);
  await expect.poll(() => changelistFiles(page)).toEqual({ "notes.txt": "default", "todo.txt": "default" });
  await expect(changes.getByRole("treeitem", { name: /Unversioned Files/ })).toHaveCount(0);
});

test("dragging selected unversioned files onto a changelist adds exactly them", async ({ workbench: page }) => {
  await openFromTree(page, "build.gradle.kts");
  await stubUnversionedRepository(page);
  await page.keyboard.press("Meta+k");
  const changes = page.getByRole("region", { name: "Commit", exact: true }).getByRole("tree", { name: "Changes" });

  // Unversioned Files starts collapsed.
  await changes
    .getByRole("treeitem", { name: /Unversioned Files/ })
    .locator("[data-tree-toggle]")
    .click();

  const notes = changes.getByText("notes.txt", { exact: true });
  const todo = changes.getByText("todo.txt", { exact: true });
  const target = changes.getByRole("treeitem", { name: /Changes/ }).first();
  await expect(notes).toBeVisible();
  await expect(todo).toBeVisible();

  const notesBox = (await notes.boundingBox())!;
  // Select notes, then shift-click todo for a range selection (a press-drag
  // between the two would start a file drag instead of selecting).
  await page.mouse.click(notesBox.x + 10, notesBox.y + notesBox.height / 2);
  await todo.click({ modifiers: ["Shift"] });
  const selected = (await todo.boundingBox())!;

  await dragTree(page, selected, (await target.boundingBox())!);

  // Only the two selected files are added; the drag payload names both.
  await expect
    .poll(() => ipcCalls(page, "vcs_stage").then((calls) => calls.flat()))
    .toEqual([{ paths: [`${ROOT}/notes.txt`, `${ROOT}/todo.txt`] }]);
  await expect.poll(() => changelistFiles(page)).toEqual({ "notes.txt": "default", "todo.txt": "default" });
});

/** A Git repository with staging area enabled and both staged and unstaged changes. */
async function stubStagingRepository(page: Page, opts?: { groupByDir?: boolean }) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ root, groupByDir }) => {
      const files = [
        {
          path: `${root}/build.gradle.kts`,
          relPath: "build.gradle.kts",
          staged: "modified" as string | null,
          unstaged: null as string | null,
          renamedFrom: null,
        },
        {
          path: `${root}/src/App.kt`,
          relPath: "src/App.kt",
          staged: null as string | null,
          unstaged: "modified" as string | null,
          renamedFrom: null,
        },
        {
          path: `${root}/src/Helper.kt`,
          relPath: "src/Helper.kt",
          staged: null as string | null,
          unstaged: "modified" as string | null,
          renamedFrom: null,
        },
      ];
      const h = window.__ipc.handlers;
      h.vcs_roots = () => [{ root, operation: null, head: "main", headCommit: "1111111" }];
      h.vcs_branch_info = () => ({
        head: "main",
        headCommit: "1111111",
        upstream: null,
        ahead: 0,
        behind: 0,
        operation: null,
      });
      h.vcs_status = () => files.map((f) => ({ ...f }));
      h.vcs_stage = (args: Record<string, unknown>) => {
        const paths = (args.paths as string[] | undefined) ?? [];
        for (const f of files) {
          if (paths.includes(f.path)) {
            f.staged = f.staged ?? f.unstaged ?? "modified";
            f.unstaged = null;
          }
        }
        return null;
      };
      h.vcs_unstage = (args: Record<string, unknown>) => {
        const paths = (args.paths as string[] | undefined) ?? [];
        for (const f of files) {
          if (paths.includes(f.path)) {
            f.unstaged = f.unstaged ?? f.staged ?? "modified";
            f.staged = null;
          }
        }
        return null;
      };
      const project = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ project);
      useProject.setState((s: { settings: Record<string, unknown> }) => ({
        settings: {
          ...s.settings,
          vcs: { git: { stagingArea: true }, commit: { nonModal: true } },
        },
      }));
      const commitStore = "/src/features/vcs/commitStore.ts";
      const { useCommit } = await import(/* @vite-ignore */ commitStore);
      useCommit.setState({ groupByDir: !!groupByDir });
      const vcsModule = "/src/features/vcs/store.ts";
      const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
      useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
      await refreshNow();
    },
    { root: ROOT, groupByDir: !!opts?.groupByDir },
  );
}

test("dragging files between Staged Changes and Unstaged Changes stages, unstages, and highlights only compatible targets", async ({
  workbench: page,
}) => {
  await openFromTree(page, "build.gradle.kts");
  await stubStagingRepository(page);
  await page.keyboard.press("Meta+k");
  const changes = page.getByRole("region", { name: "Commit", exact: true }).getByRole("tree", { name: "Changes" });

  const stagedItem = changes.getByRole("treeitem", { name: /^Staged Changes/ });
  const unstagedItem = changes.getByRole("treeitem", { name: /^Unstaged Changes/ });
  const stagedRow = stagedItem.locator("span[class*='nodeRow']");
  const unstagedRow = unstagedItem.locator("span[class*='nodeRow']");
  await expect(stagedItem).toBeVisible();
  await expect(unstagedItem).toBeVisible();

  // 1. Dropping an unstaged file onto Unstaged Changes does not highlight and makes no IPC call.
  const app = changes.getByText("App.kt", { exact: true });
  const appBox = (await app.boundingBox())!;
  const unstagedBox = (await unstagedItem.boundingBox())!;
  await page.mouse.move(appBox.x + appBox.width / 2, appBox.y + appBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(unstagedBox.x + unstagedBox.width / 2, unstagedBox.y + unstagedBox.height / 2, { steps: 10 });
  await expect(unstagedRow).not.toHaveClass(/dropTarget/);
  await page.mouse.up();
  expect(await ipcCalls(page, "vcs_stage")).toEqual([]);
  expect(await ipcCalls(page, "vcs_unstage")).toEqual([]);

  // 2. Dragging an unstaged file onto Staged Changes highlights it and stages the file.
  const stagedBox = (await stagedItem.boundingBox())!;
  await page.mouse.move(appBox.x + appBox.width / 2, appBox.y + appBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(stagedBox.x + stagedBox.width / 2, stagedBox.y + stagedBox.height / 2, { steps: 10 });
  await expect(stagedRow).toHaveClass(/dropTarget/);
  await page.mouse.up();
  await expect(stagedRow).not.toHaveClass(/dropTarget/);
  await expect.poll(() => ipcCalls(page, "vcs_stage")).toEqual([{ paths: [`${ROOT}/src/App.kt`] }]);
  await expect(changes.getByRole("treeitem", { name: /^Staged Changes 2 files/ })).toBeVisible();
  await expect(changes.getByRole("treeitem", { name: /^Unstaged Changes 1 file/ })).toBeVisible();

  // 3. Dragging a staged file onto Unstaged Changes highlights it and unstages the file.
  const gradle = changes.getByText("build.gradle.kts", { exact: true });
  const gradleBox = (await gradle.boundingBox())!;
  const nextUnstagedBox = (await unstagedItem.boundingBox())!;
  await page.mouse.move(gradleBox.x + gradleBox.width / 2, gradleBox.y + gradleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(nextUnstagedBox.x + nextUnstagedBox.width / 2, nextUnstagedBox.y + nextUnstagedBox.height / 2, {
    steps: 10,
  });
  await expect(unstagedRow).toHaveClass(/dropTarget/);
  await page.mouse.up();
  await expect(unstagedRow).not.toHaveClass(/dropTarget/);
  await expect.poll(() => ipcCalls(page, "vcs_unstage")).toEqual([{ paths: [`${ROOT}/build.gradle.kts`] }]);
  await expect(changes.getByRole("treeitem", { name: /^Staged Changes 1 file/ })).toBeVisible();
  await expect(changes.getByRole("treeitem", { name: /^Unstaged Changes 2 files/ })).toBeVisible();
});

test("dragging a folder onto Staged Changes stages every file below it", async ({ workbench: page }) => {
  await openFromTree(page, "build.gradle.kts");
  await stubStagingRepository(page, { groupByDir: true });
  await page.keyboard.press("Meta+k");
  const changes = page.getByRole("region", { name: "Commit", exact: true }).getByRole("tree", { name: "Changes" });

  const folder = changes.getByText("src", { exact: true });
  const stagedItem = changes.getByRole("treeitem", { name: /^Staged Changes/ });
  await expect(folder).toBeVisible();
  await expect(stagedItem).toBeVisible();

  await dragTree(page, (await folder.boundingBox())!, (await stagedItem.boundingBox())!);

  await expect
    .poll(() => ipcCalls(page, "vcs_stage"))
    .toEqual([{ paths: [`${ROOT}/src/App.kt`, `${ROOT}/src/Helper.kt`] }]);
  await expect(changes.getByRole("treeitem", { name: /^Staged Changes 3 files/ })).toBeVisible();
  await expect(changes.getByRole("treeitem", { name: /^Unstaged Changes/ })).toHaveCount(0);
});
