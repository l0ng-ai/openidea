import type { Page } from "@playwright/test";
import type { MemoryBackend } from "../src/editor/core/backend";
import { expect, stubDesktop, test } from "./fixtures";

const names = ["app.mjs", "csv.mjs", "export.mjs", "import.mjs", "index.html", "stock.mjs", "totals.mjs", "styles.css"];

declare global {
  interface Window {
    /** Lets the committed sides held back arrive. */
    __releaseFiles: () => void;
  }
}

/**
 * Opens the chain as one all-in-one diff at `name`. The committed sides of its first `held` files
 * stay pending until `__releaseFiles()`; the other files have their texts at once.
 */
async function openAt(page: Page, name: string, held = 0) {
  await page.evaluate(
    async ({ names, at, held }) => {
      const inputPath = "/src/features/vcs/diffInput.ts";
      const { openDiff, withChain } = await import(/* @vite-ignore */ inputPath);
      const optionsPath = "/src/features/vcs/allInOneDiff.ts";
      const { setAllInOneDiff } = await import(/* @vite-ignore */ optionsPath);
      setAllInOneDiff(true);
      const released = new Promise<void>((resolve) => {
        window.__releaseFiles = resolve;
      });
      window.__ipc.handlers.vcs_file_at = async () => {
        await released;
        return "before\n";
      };
      const text = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join("");
      const files = names.map((file, i) => ({
        path: `/dev/acme-api/${file}`,
        left: i < held ? { type: "rev", rev: "HEAD" } : { type: "text", text: "before\n", label: "HEAD" },
        // The last file is shorter than the view, so it never reaches the top.
        right: { type: "text", text: i === names.length - 1 ? "after\n" : text, label: "Working tree" },
      }));
      await openDiff(withChain(files, at));
    },
    { names, at: names.indexOf(name), held },
  );
}

const block = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const header = (page: Page, name: string) => block(page, name).locator("[data-combined-header]");

/** Long enough for the view to finish the scrolling it does over several frames. */
const settle = (page: Page) =>
  page.evaluate(async () => {
    for (let i = 0; i < 30; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  });

for (const [name, when, held] of [
  ["index.html", "no file has loaded yet", names.length],
  ["styles.css", "no file has loaded yet", names.length],
  ["styles.css", "the files above it load later", names.indexOf("styles.css")],
] as const)
  test(`an all-in-one diff stays at ${name}, opened when ${when}`, async ({ workbench: page }) => {
    await stubDesktop(page);
    await openAt(page, name, held);
    await expect(header(page, name)).toBeInViewport();
    await settle(page);
    await page.evaluate(() => window.__releaseFiles());
    const above = block(page, names[names.indexOf(name) - 1]!);
    for (const file of [above, block(page, name)]) await expect(file.locator(".cm-editor").first()).toBeAttached();
    await settle(page);
    await expect(header(page, name)).toBeInViewport();
  });

test("a comparison's all-in-one diff opens at its file, also with the sides swapped", async ({ workbench: page }) => {
  await stubDesktop(page);
  // New files load before the ones Git is asked for, and push those down.
  const files = [
    { path: "tests/csv.mjs", lines: 21, added: true },
    { path: "tests/export.mjs", lines: 57, added: true },
    { path: "tests/stock.mjs", lines: 17, added: true },
    { path: "app.mjs", lines: 39 },
    { path: "csv.mjs", lines: 13, added: true },
    { path: "index.html", lines: 27 },
    { path: "prices.mjs", lines: 4, added: true },
    { path: "styles.css", lines: 59 },
  ];
  await page.evaluate(async (files) => {
    const backendPath = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const text = (lines: number) => Array.from({ length: lines }, (_, i) => `line ${i}\n`).join("");
    for (const { path, lines } of files)
      (docBackend() as MemoryBackend).files.set(`/dev/acme-api/${path}`, text(lines));
    const handlers = window.__ipc.handlers;
    handlers.vcs_diff_with_worktree = () =>
      files.map(({ path, added }) => ({ path, kind: added ? "untracked" : "modified", oldPath: null }));
    handlers.vcs_file_at = () => "line 0\n";
    handlers.fs_probe = () => ({ size: 10, binary: false, tooLarge: false });
    const optionsPath = "/src/features/vcs/allInOneDiff.ts";
    (await import(/* @vite-ignore */ optionsPath)).setAllInOneDiff(true);
    const comparePath = "/src/features/vcs/compareTool.tsx";
    (await import(/* @vite-ignore */ comparePath)).showWorktreeComparison("main", "main");
  }, files);
  const compare = page.getByRole("region", { name: "Compare", exact: true });
  await compare.getByRole("treeitem").filter({ hasText: "prices.mjs" }).dblclick();
  await settle(page);
  await expect(header(page, "prices.mjs")).toBeInViewport();
  const tab = await page.locator("[data-combined-scroll]").elementHandle();
  await compare.getByRole("button", { name: "Swap Sides", exact: true }).click();
  await expect.poll(() => tab!.evaluate((el) => el.isConnected)).toBe(false);
  await settle(page);
  await expect(header(page, "prices.mjs")).toBeInViewport();
});

test("an open all-in-one diff moves to a file of its change each time that file is opened", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await openAt(page, "app.mjs");
  await expect(header(page, "app.mjs")).toBeInViewport();
  await openAt(page, "index.html");
  await expect(header(page, "index.html")).toBeInViewport();
  await page.locator("[data-combined-scroll]").hover();
  await page.mouse.wheel(0, -20_000);
  await expect(header(page, "app.mjs")).toBeInViewport();
  await expect(block(page, "index.html")).toHaveCount(0);
  await openAt(page, "index.html");
  await expect(header(page, "index.html")).toBeInViewport();
});

test("separate diff tabs start at the last file although the one above it fills the view", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await openAt(page, "styles.css");
  await expect(header(page, "styles.css")).toBeInViewport();
  await page.getByRole("button", { name: "Show Files in Separate Diff Tabs", exact: true }).click();
  await expect(page.getByRole("tab", { name: /styles\.css/, selected: true })).toBeVisible();
});
