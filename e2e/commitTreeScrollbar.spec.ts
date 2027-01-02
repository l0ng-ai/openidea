/**
 * #7433: the scrollbars beside the Commit tree flickered without end (macOS, WKWebView). The
 * split panel around the toolbar and the tree scrolled by itself: when WebKit laid its content out
 * a few pixels taller than the panel, the panel grew a scrollbar, which narrowed the tree, which
 * grew a horizontal scrollbar, and the two states alternated. That panel must never scroll; the
 * tree does.
 */
import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

// Native scrollbars take layout space only when they are not hidden.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const ROOT = "/dev/acme-api";
const NAMES = [
  "src/main/java/com/example/business/AccountSettlementInterfaceImplementation.java",
  ...Array.from({ length: 8 }, (_, i) => `src/f${i}.ts`),
];

async function stubChanges(page: Page) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ root, names }) => {
      const files = names.map((rel) => ({
        path: `${root}/${rel}`,
        relPath: rel,
        staged: null,
        unstaged: "modified",
        renamedFrom: null,
      }));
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
      h.vcs_status = () => files;
      h.vcs_config_get = () => "configured";
      const vcsModule = "/src/features/vcs/store.ts";
      const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
      useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
      await refreshNow();
    },
    { root: ROOT, names: NAMES },
  );
}

test("the changes and message split fills the Commit pane without sizing it", async ({ workbench: page }) => {
  await stubChanges(page);
  await page.keyboard.press("Meta+k");
  const tree = page.getByRole("tree", { name: "Changes" });
  await expect(tree.getByRole("treeitem", { name: /AccountSettlement/ })).toBeVisible();

  const sizes = await tree.evaluate((el) => {
    const split = el.closest<HTMLElement>("[data-group]")!;
    const pane = split.parentElement!;
    const fills = split.offsetWidth === pane.clientWidth && split.offsetHeight === pane.clientHeight;
    // Probe the intrinsic height without a timing threshold. The split must not feed its
    // contents back into the outer flex layout on every step of a divider drag.
    pane.style.height = "max-content";
    const intrinsic = pane.offsetHeight;
    pane.style.removeProperty("height");
    return { fills, intrinsic };
  });
  expect(sizes).toEqual({ fills: true, intrinsic: 0 });
});

test("changes and commit actions stay reachable when Structure and Git share the window", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await stubChanges(page);
  await page.evaluate(async () => {
    const layout = await import(/* @vite-ignore */ "/src/workbench/toolwindows/store.ts" as string);
    layout.moveToolWindow("commit", "left");
    layout.moveToolWindow("structure", "left-split");
    layout.showToolWindow("commit");
    layout.showToolWindow("structure");
    layout.showToolWindow("git");
    layout.setToolWindowSize("left", 240);
    layout.setToolWindowSize("bottom", 280);
  });
  const commit = page.getByRole("region", { name: "Commit", exact: true });
  const tree = commit.getByRole("tree", { name: "Changes" });
  await expect(page.getByRole("region", { name: "Structure", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Git", exact: true })).toBeVisible();
  await expect(tree.getByRole("treeitem").first()).toBeInViewport();
  const submit = commit.getByRole("button", { name: "Commit and Push" });
  await submit.scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport();
});

test("content taller than the changes panel never narrows the commit tree (#7433)", async ({ workbench: page }) => {
  await stubChanges(page);
  await page.keyboard.press("Meta+k");
  const tree = page.getByRole("region", { name: "Commit", exact: true }).getByRole("tree", { name: "Changes" });
  await expect(tree.getByRole("treeitem", { name: /AccountSettlement/ })).toBeVisible();

  const result = await tree.evaluate((el) => {
    const panel = el.closest<HTMLElement>("[data-panel]")!.firstElementChild as HTMLElement;
    const width = el.clientWidth;
    // What WebKit did: the panel's content a few pixels taller than the panel.
    (panel.firstElementChild as HTMLElement).style.minHeight = `${panel.clientHeight + 3}px`;
    return {
      overflow: panel.scrollHeight - panel.clientHeight,
      overflowY: getComputedStyle(panel).overflowY,
      scrollbar: panel.offsetWidth - panel.clientWidth,
      narrowed: width - el.clientWidth,
    };
  });

  expect(result.overflow).toBeGreaterThan(0);
  expect(result.overflowY).toBe("hidden");
  expect(result.scrollbar).toBe(0);
  expect(result.narrowed).toBe(0);
});

test("a clipped change stays under the pointer when the tool window has glass surfaces", async ({
  workbench: page,
}) => {
  await stubChanges(page);
  await page.keyboard.press("Meta+k");
  const tree = page.getByRole("region", { name: "Commit", exact: true }).getByRole("tree", { name: "Changes" });
  const row = tree.getByRole("treeitem", { name: /AccountSettlement/ });
  await expect(row).toBeVisible();
  await page.evaluate(() => document.documentElement.setAttribute("data-glass", ""));

  const before = (await row.boundingBox())!;
  const pane = (await tree.boundingBox())!;
  expect(before.x + before.width).toBeGreaterThan(pane.x + pane.width);
  await page.mouse.move(before.x + 60, before.y + before.height / 2);
  await expect(row).toHaveAttribute("data-tree-popout", "");
  const after = (await row.boundingBox())!;
  expect(after.y).toBeCloseTo(before.y, 0);
  expect(after.x).toBeCloseTo(before.x, 0);
  await page.mouse.move(pane.x + pane.width + 8, before.y + before.height / 2);
  await expect(row).toHaveAttribute("data-tree-popout", "");
  await page.mouse.move(before.x + 60, before.y + before.height * 1.5);
  await expect(row).not.toHaveAttribute("data-tree-popout");
  await page.mouse.move(before.x + 60, before.y + before.height / 2);
  await expect(row).toHaveAttribute("data-tree-popout", "");
  await page.mouse.click(before.x + 60, before.y + before.height / 2, { button: "right" });
  await expect(row).not.toHaveAttribute("data-tree-popout");
});

test("a vertical scrollbar never makes the rows fit and disappear again", async ({ workbench: page }) => {
  await stubChanges(page);
  await page.keyboard.press("Meta+k");
  const tree = page.getByRole("region", { name: "Commit", exact: true }).getByRole("tree", { name: "Changes" });
  await expect(tree.getByRole("treeitem", { name: /AccountSettlement/ })).toBeVisible();

  const flips = await tree.evaluate(async (el) => {
    const frames = async (n: number) => {
      for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
    };
    const wrap = el.parentElement!;
    const sizer = el.querySelector<HTMLElement>("[data-content-width]")!.parentElement!;
    // Tall enough for every row, but not for a horizontal scrollbar as well.
    wrap.style.height = `${sizer.offsetHeight + 4}px`;
    await frames(4);
    const content = el.querySelector<HTMLElement>("[data-content-width]")!.offsetWidth;
    let most = 0;
    for (let extra = 0; extra <= 40; extra += 2) {
      wrap.style.width = `${content + extra}px`;
      await frames(4);
      let count = 0;
      const observer = new MutationObserver((records) => (count += records.length));
      observer.observe(el, { attributes: true, attributeFilter: ["data-scrollbar-shown"] });
      await frames(12);
      observer.disconnect();
      most = Math.max(most, count);
    }
    return most;
  });
  expect(flips).toBe(0);
});
