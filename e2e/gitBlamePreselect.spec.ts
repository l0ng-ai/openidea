import { expect, openFromTree, stubDesktop, test } from "./fixtures";

/** Set when capturing the pre-fix state: skip the selection assertion, just screenshot. */
const before = !!process.env.OPENIDEA_E2E_BEFORE;
const shots = process.env.OPENIDEA_E2E_SHOTS ?? "test-results";

test("opening a commit from the blame gutter preselects the annotated file", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(async () => {
    const root = "/dev/acme-api";
    const file = `${root}/build.gradle.kts`;
    const id = (n: number) => String(n).repeat(40);
    const lines = [
      {
        commit: id(1),
        author: "Lena Park",
        timeMs: Date.UTC(2026, 4, 3, 12),
        summary: "Update totals",
      },
      {
        commit: id(2),
        author: "Morgan Olsen",
        timeMs: Date.UTC(2026, 8, 23, 12),
        summary: "Review totals",
      },
    ];
    const commits = lines.map((line, i) => ({
      ...line,
      id: line.commit,
      shortId: line.commit.slice(0, 8),
      refs: [],
      parents: [],
      email: "author@example.invalid",
      message: line.summary,
      index: i,
    }));
    const handlers = window.__ipc.handlers;
    handlers.vcs_blame = () => lines;
    handlers.vcs_log = ({ query }) => {
      const { skip, limit } = query as { skip: number; limit?: number };
      return commits.slice(skip, limit ? skip + limit : undefined);
    };
    handlers.vcs_log_refs = () => ({});
    handlers.vcs_log_users = () => [];
    handlers.vcs_branches = () => [];
    handlers.vcs_branch_info = () => ({ head: "main", headCommit: id(1), ahead: 0, behind: 0 });
    handlers.vcs_config_get = () => null;
    handlers.vcs_log_details_batch = ({ revisions }) =>
      (revisions as string[]).map(() => ({ message: "", containingBranches: [], signature: "N" }));
    handlers.vcs_commit_files = () => [
      { path: "other/module.txt", kind: "modified", oldPath: null },
      { path: "build.gradle.kts", kind: "modified", oldPath: null },
    ];
    const vcsModule = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ vcsModule);
    useVcs.setState({ available: true, root, repo: root, roots: [root], branchesLoaded: true });
    const projectModule = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    const { settings } = useProject.getState();
    useProject.setState({
      settings: {
        ...settings,
        general: { ...settings?.general, dateFormat: { overrideSystem: true, pattern: "d MMMM yyyy" } },
      },
    });
    const contextModule = "/src/platform/context.ts";
    const { setContext } = await import(/* @vite-ignore */ contextModule);
    setContext("vcsAvailable", true);
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("vcs.annotate", file);
  });

  // A click on the blame gutter navigates to the commit of the annotated line…
  const gutter = editor.locator(".cm-vcs-blame");
  await gutter.locator("[data-commit]").filter({ hasText: "3 May 2026" }).first().click();
  const log = page.getByRole("listbox", { name: "Commits", exact: true });
  await expect(log.getByRole("option", { name: /Update totals/ })).toHaveAttribute("aria-selected", "true");
  // …and the changes browser preselects the annotated file itself.
  const files = page.getByRole("tree", { name: "Changed files" });
  await expect(files.getByRole("treeitem", { name: "build.gradle.kts" })).toBeVisible();
  if (before) {
    await page.screenshot({ path: `${shots}/blame-preselect-before.png`, animations: "disabled" });
  } else {
    await expect(files.getByRole("treeitem", { name: "build.gradle.kts" })).toHaveAttribute("aria-selected", "true");
    await page.screenshot({ path: `${shots}/blame-preselect-after.png`, animations: "disabled" });
  }
});
