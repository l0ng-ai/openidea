import { expect, stubDesktop, test } from "./fixtures";

test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 568 } });

test("phone checkout stays reachable after searching and reopening branch actions", async ({ page }) => {
  await page.goto("/");
  await page.locator("[data-mobile-shell]").waitFor();
  await stubDesktop(page);
  await page.evaluate(async () => {
    const root = "/dev/acme-api";
    const h = window.__ipc.handlers;
    let head = "main";
    h.vcs_roots = () => [{ root, head, headCommit: "1111111", operation: null }];
    h.vcs_branch_info = () => ({ head, headCommit: "1111111", upstream: null, ahead: 0, behind: 0, operation: null });
    h.vcs_status = h.vcs_tags = () => [];
    h.vcs_branches = () =>
      ["main", "develop"].map((name) => ({
        name,
        current: head === name,
        remote: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        lastCommitMs: null,
        commit: "1111111",
      }));
    h.vcs_checkout = ({ branch }) => {
      head = String(branch).replace("refs/heads/", "");
      return { kind: "done" };
    };
    const path = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow, loadBranches } = await import(/* @vite-ignore */ path);
    useVcs.setState({ available: true, root, repo: root, branchesLoaded: false });
    await refreshNow();
    await loadBranches();
  });
  const widget = page.locator("[data-branches-widget]");
  await widget.tap();
  const search = page.getByRole("textbox", { name: "Search branches and actions" });
  await search.fill("dev");
  const branch = page.getByRole("option", { name: /develop/ });
  await branch.tap();
  const checkout = page.getByRole("menuitem", { name: "Checkout", exact: true });
  await expect(checkout).toBeInViewport({ ratio: 1 });
  expect((await checkout.boundingBox())!.width).toBeGreaterThan(200);
  await page.getByRole("button", { name: "Back", exact: true }).tap();
  await expect(search).toHaveValue("dev");
  await branch.tap();
  await checkout.tap();
  await expect(widget).toContainText("develop");
  await expect(search).toBeHidden();
});

test("project picker can be searched and cleared with the soft keyboard", async ({ page }) => {
  await page.goto("/");
  await page.locator("[data-mobile-shell] header").getByRole("button", { name: "acme-api" }).tap();
  const search = page.getByRole("textbox", { name: "Search projects" });
  await expect(search).toBeVisible();
  await expect(search).not.toBeFocused();
  await search.fill("not-a-project");
  await expect(page.getByText("No matching projects")).toBeVisible();
  await page.getByRole("button", { name: "Clear", exact: true }).tap();
  await expect(search).toHaveValue("");
  await expect(page.getByRole("option", { name: "Open…" })).toBeVisible();
});

test("project actions follow the current row and open a menu without expanding it", async ({ page }) => {
  await page.goto("/");
  const tree = page.getByRole("tree", { name: "Project" });
  const row = tree.getByRole("treeitem", { name: "src", exact: true });
  const actionsForRow = tree.getByRole("button", { name: /^Actions for / });
  await expect(row).toBeVisible();
  await expect(actionsForRow).toHaveCount(0);
  await row.tap();
  await expect(actionsForRow).toHaveCount(1);
  await expect(actionsForRow).toHaveAccessibleName("Actions for src");
  await tree.press("ArrowDown");
  await expect(actionsForRow).toHaveAccessibleName("Actions for main");
  await tree.press("ArrowUp");
  await tree.press("ArrowLeft");
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await row.getByRole("button", { name: "Actions for src" }).tap();
  const menu = page.getByRole("menu", { name: "Context menu" });
  await menu.getByRole("menuitem", { name: "New", exact: true }).tap();
  const actions = page.locator('[data-phone-sheet="bottom"]');
  await expect(actions.getByRole("menuitem", { name: "File", exact: true })).toBeInViewport();
  await actions.getByRole("button", { name: "Back" }).tap();
  await expect(menu).toBeVisible();
  await expect(row).toHaveAttribute("aria-expanded", "false");
});

test("long open and recent project lists scroll without overlapping project details", async ({ page }) => {
  await page.goto("/");
  await page.locator("[data-mobile-shell]").waitFor();
  await stubDesktop(page);
  await page.evaluate(() => {
    const projects = Array.from({ length: 16 }, (_, i) => ({
      name: `project-${i}`,
      path: `/work/team/long-directory-name/project-${i}`,
      branch: i % 3 ? `feature/long-branch-name-for-project-${i}` : null,
      openedAtMs: 16 - i,
    }));
    const h = window.__ipc.handlers;
    h.recent_projects = () => projects;
    h.recent_project_groups = () => [];
    h.window_open_projects = () => projects.slice(0, 5).map(({ name, path }) => ({ name, root: path, remote: null }));
  });

  await page.locator("[data-mobile-shell] header").getByRole("button", { name: "acme-api" }).tap();
  const list = page.getByRole("listbox", { name: "Projects" });
  await expect(list.getByText("Open Projects")).toBeVisible();
  await expect(list.getByText("Recent Projects")).toBeVisible();
  const projects = list.getByRole("option").filter({ hasText: "project-" });
  await expect(projects).toHaveCount(16);
  await expect(list.getByText(/^feature\//)).toHaveCount(10);
  const overflow = await projects.evaluateAll((rows) =>
    rows
      .filter((row) => {
        const box = row.getBoundingClientRect();
        return Array.from(row.children).some((child) => {
          const content = child.getBoundingClientRect();
          return content.top < box.top - 1 || content.bottom > box.bottom + 1;
        });
      })
      .map((row) => row.textContent),
  );
  expect(overflow).toEqual([]);
  await projects.last().tap({ trial: true });
  await expect(projects.last()).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("textbox", { name: "Search projects" })).toBeInViewport({ ratio: 1 });
});
