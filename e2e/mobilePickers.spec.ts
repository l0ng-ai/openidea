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

test("project row actions open a nested menu without opening the folder", async ({ page }) => {
  await page.goto("/");
  const row = page.getByRole("treeitem", { name: "src", exact: true });
  await row.getByRole("button", { name: "Actions for src" }).tap();
  const menu = page.getByRole("menu", { name: "Context menu" });
  await menu.getByRole("menuitem", { name: "New", exact: true }).tap();
  const actions = page.locator('[data-phone-sheet="bottom"]');
  await expect(actions.getByRole("menuitem", { name: "File", exact: true })).toBeInViewport();
  await actions.getByRole("button", { name: "Back" }).tap();
  await expect(menu).toBeVisible();
  await expect(row).toHaveAttribute("aria-expanded", "false");
});
