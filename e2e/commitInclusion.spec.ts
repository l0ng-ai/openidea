/**
 * #1539: committing a subset of the changed files must not check the ones left out again.
 * Git is stubbed at the IPC layer, like `commit.spec.ts`.
 */
import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";
const NAMES = Array.from({ length: 20 }, (_, i) => `src/f${i}.ts`);

/** Twenty modified tracked files; `vcs_commit` takes the files it commits out of the status. */
async function stubTwentyChanges(page: Page) {
  await stubDesktop(page);
  await page.evaluate(
    async ({ root, names }) => {
      const committed = new Set<string>();
      const all = names.map((rel) => ({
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
      h.vcs_status = () => all.filter((f) => !committed.has(f.path));
      h.vcs_stage = () => null;
      h.vcs_unstage = () => null;
      h.vcs_config_get = () => "configured";
      h.vcs_commit = (args) => {
        for (const path of (args.options as { stage: string[] }).stage) committed.add(path);
        return "2222222";
      };
      const vcsModule = "/src/features/vcs/store.ts";
      const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
      useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
      await refreshNow();
    },
    { root: ROOT, names: NAMES },
  );
}

test("changes left out of a commit stay unchecked (#1539)", async ({ workbench: page }, testInfo) => {
  await stubTwentyChanges(page);
  await page.keyboard.press("Meta+k");
  const panel = page.getByRole("region", { name: "Commit", exact: true });
  const changes = panel.getByRole("tree", { name: "Changes" });

  // Uncheck everything, then pick the 5 files to commit.
  await changes.getByRole("checkbox", { name: "Include Changes in commit" }).click();
  for (const name of NAMES.slice(0, 5)) {
    await changes.getByRole("checkbox", { name: `Include ${name.split("/").pop()} in commit` }).click();
  }
  await expect(changes.getByRole("checkbox", { name: "Include f0.ts in commit" })).toHaveAttribute(
    "aria-checked",
    "true",
  );

  // IDEA's CommitStatusPanel: the count of what is included, beside the message toolbar (#7433).
  await expect(panel.getByRole("status", { name: "Included changes" })).toHaveAttribute("title", "5 modified");

  await panel.getByRole("textbox", { name: "Commit message" }).fill("Commit 5 of 20");
  await panel.getByRole("button", { name: "Commit", exact: true }).click();
  await expect(page.getByText(/5 files committed: Commit 5 of 20/)).toBeVisible();
  const [commit] = await ipcCalls(page, "vcs_commit");
  expect([...(commit!.options as { stage: string[] }).stage].sort()).toEqual(
    NAMES.slice(0, 5)
      .map((rel) => `${ROOT}/${rel}`)
      .sort(),
  );

  // The 15 files left out are still in the tree, unchecked: the next commit cannot take them by surprise.
  const leftOut = changes.getByRole("checkbox", { name: "Include f19.ts in commit" });
  await expect(leftOut).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("commit-inclusion.png"), animations: "disabled" });
  for (const name of NAMES.slice(5)) {
    await expect(changes.getByRole("checkbox", { name: `Include ${name.split("/").pop()} in commit` })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  }
});

for (const input of ["mouse", "Space"] as const) {
  test(`a partially staged file says what the commit takes, by ${input}`, async ({ workbench: page }) => {
    await stubTwentyChanges(page);
    await page.evaluate(async (path) => {
      const h = window.__ipc.handlers;
      const status = h.vcs_status!;
      h.vcs_status = async (args) =>
        ((await status(args)) as { path: string }[])
          .filter((file) => file.path === path)
          .map((file) => ({ ...file, staged: "modified" }));
      // The arguments are what is checked: nothing is committed, so the file stays in the tree.
      h.vcs_commit = () => {
        throw { kind: "invalid", message: "Commit rejected", data: null };
      };
      const vcsModule = "/src/features/vcs/store.ts";
      const { refreshNow } = await import(/* @vite-ignore */ vcsModule);
      await refreshNow();
    }, `${ROOT}/${NAMES[0]}`);
    await page.keyboard.press("Meta+k");
    const panel = page.getByRole("region", { name: "Commit", exact: true });
    const row = panel.getByRole("treeitem").filter({ hasText: "f0.ts" });
    const box = row.getByRole("checkbox", { name: "Include f0.ts in commit" });
    const stagedOnly = row.getByTitle("Partially staged: only staged hunks are committed");
    const message = panel.getByRole("textbox", { name: "Commit message" });
    const toggle = async () => {
      if (input === "mouse") return box.click();
      await row.getByText("f0.ts").click();
      await page.keyboard.press("Space");
    };
    const commitArgs = async () => {
      const before = (await ipcCalls(page, "vcs_commit")).length;
      await message.fill("Update f0");
      await panel.getByRole("button", { name: "Commit", exact: true }).click();
      await expect.poll(async () => (await ipcCalls(page, "vcs_commit")).length).toBe(before + 1);
      const { stage, partial, exclude } = (await ipcCalls(page, "vcs_commit"))[before]!.options as Record<
        string,
        string[]
      >;
      return { stage, partial, exclude };
    };

    await expect(box).toHaveAttribute("aria-checked", "mixed");
    await expect(stagedOnly).toBeVisible();
    expect(await commitArgs()).toEqual({ stage: [], partial: [], exclude: [] });

    await toggle();
    await expect(box).toHaveAttribute("aria-checked", "false");
    await expect(stagedOnly).toHaveCount(0);

    await toggle();
    await expect(box).toHaveAttribute("aria-checked", "true");
    await expect(stagedOnly).toHaveCount(0);
    expect(await commitArgs()).toEqual({ stage: [`${ROOT}/${NAMES[0]}`], partial: [], exclude: [] });
  });
}

test.describe("phone changes", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 568 } });
  test("tapping a checkbox or opening the file menu keeps the commit page open", async ({ page }) => {
    await page.goto("/");
    await page.locator("[data-mobile-shell]").waitFor();
    await stubTwentyChanges(page);
    await page.getByRole("button", { name: /Git$/ }).tap();
    const changes = page.getByRole("tree", { name: "Changes", exact: true });
    const check = changes.getByRole("checkbox", { name: "Include f0.ts in commit" });
    await expect(check).toHaveAttribute("aria-checked", "true");
    await check.tap();
    await expect(check).toHaveAttribute("aria-checked", "false");
    const row = changes
      .getByRole("treeitem")
      .filter({ has: page.getByRole("checkbox", { name: "Include f0.ts in commit" }) });
    await expect(row.getByRole("button", { name: /Actions for/ })).toHaveCount(0);
    await row.click({ button: "right" });
    await expect(page.getByRole("menu", { name: "Context menu" })).toBeVisible();
    await expect(changes).toBeVisible();
  });
});
