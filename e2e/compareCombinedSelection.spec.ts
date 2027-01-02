import { expect, stubDesktop, test } from "./fixtures";

test("the Compare tree follows F7 through an all-in-one diff to a file below its view", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const files = Array.from({ length: 60 }, (_, i) => `src/part${Math.floor(i / 30)}/file${10 + i}.mjs`);
    const handlers = window.__ipc.handlers;
    handlers.vcs_diff_revisions = () =>
      files.map((path) => ({ path, kind: "modified", oldPath: null, added: 1, removed: 1 }));
    handlers.vcs_file_at = ({ rev }) => `${rev as string}\nsame\n`;
    const optionsPath = "/src/features/vcs/allInOneDiff.ts";
    (await import(/* @vite-ignore */ optionsPath)).setAllInOneDiff(true);
    const comparePath = "/src/features/vcs/operations.tsx";
    const { showCompareRevisions } = await import(/* @vite-ignore */ comparePath);
    showCompareRevisions("main", "feature", "main", "feature", "/dev/acme-api");
  });
  const tree = page.getByRole("region", { name: "Compare", exact: true }).getByRole("tree");
  const row = (name: string) => tree.getByRole("treeitem").filter({ hasText: name });
  await row("file10.mjs").dblclick();
  const block = (name: string) => page.getByRole("region", { name, exact: true });
  await expect(block("file10.mjs").locator(".cm-changedLine").first()).toBeVisible();
  await expect(row("file69.mjs")).toHaveCount(0);

  await block("file10.mjs").locator(".cm-content").last().click();
  for (let i = 11; i < 70; i++) {
    await page.keyboard.press("F7");
    await expect(block(`file${i}.mjs`).locator(".cm-content").last()).toBeFocused();
  }
  await expect(row("file69.mjs")).toHaveAttribute("aria-selected", "true");
  await expect(row("file69.mjs")).toBeInViewport();
  await page.keyboard.press("Shift+F7");
  await expect(block("file68.mjs").locator(".cm-content").last()).toBeFocused();
  await expect(row("file68.mjs")).toHaveAttribute("aria-selected", "true");
});
