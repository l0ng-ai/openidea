import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 568 } });

test("phone editor can find, replace and undo without keyboard shortcuts", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("treeitem", { name: "App.tsx", exact: true }).tap();
  const editor = page.locator("[data-editor-area]");
  const button = (name: string) => editor.getByRole("button", { name, exact: true });
  const text = editor.locator(".cm-content").first();
  await expect(text).toContainText("acme-api");
  await button("Find").tap();
  const query = editor.getByRole("textbox", { name: "Find", exact: true });
  await query.fill("acme-api");
  expect((await query.boundingBox())!.width).toBeGreaterThan(86);
  await button("Search Options").tap();
  await page.getByRole("menuitemcheckbox", { name: "Match Case", exact: true }).tap();
  await button("Show Replace").tap();
  await editor.getByRole("textbox", { name: "Replace", exact: true }).fill("new-name");
  await expect(button("Replace All")).toBeDisabled();
  await button("Edit").tap();
  await expect(button("Replace All")).toBeInViewport({ ratio: 1 });
  await button("Replace All").tap();
  await expect(text).toContainText("new-name");
  await editor.getByRole("search").getByRole("button", { name: "Close", exact: true }).tap();
  await button("Tab Actions").tap();
  await expect(page.getByRole("menuitem", { name: "Split Right" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Undo", exact: true }).tap();
  await expect(text).toContainText("acme-api");
  await button("Tab Actions").tap();
  await page.getByRole("menuitem", { name: "Redo", exact: true }).tap();
  await expect(text).toContainText("new-name");
});

test("phone project search opens a match on the first tap and replace keeps it selected", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("treeitem", { name: "App.tsx", exact: true }).tap();
  await expect(page.locator("[data-editor-area] .cm-content").first()).toBeVisible();
  await stubDesktop(page);
  await page.evaluate(() => {
    const h = window.__ipc.handlers;
    h.search_validate = () => null;
    h.search_start = ({ onEvent }) => {
      setTimeout(() => {
        window.__ipc.send(onEvent, {
          type: "file",
          file: {
            path: "/dev/acme-api/README.md",
            relPath: "README.md",
            matches: [{ line: 0, text: "sample", ranges: [[0, 6]], textOffset: 0 }],
          },
        });
        window.__ipc.send(onEvent, {
          type: "done",
          summary: { files: 1, matches: 1, limitHit: false, cancelled: false, elapsedMs: 2 },
        });
      }, 10);
      return null;
    };
  });
  for (const action of ["Replace in Files…", "Find in Files…"]) {
    await page.getByRole("button", { name: "Tab Actions", exact: true }).tap();
    await page.getByRole("menuitem", { name: action, exact: true }).tap();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Text to find" }).fill("sample");
    const result = dialog.getByRole("option").filter({ hasText: "README.md" }).first();
    await expect(result).toBeInViewport({ ratio: 1 });
    await result.tap();
    if (action.startsWith("Replace")) {
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Replace", exact: true })).toBeEnabled();
      await dialog.getByRole("button", { name: "Cancel", exact: true }).tap();
    }
  }
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "README.md" })).toHaveAttribute("aria-selected", "true");
});

test("phone terminal soft keys go to the running session and stay out of search", async ({ page }) => {
  await page.goto("/");
  await page.locator("[data-mobile-shell]").waitFor();
  await stubDesktop(page);
  await page.evaluate(() => {
    const h = window.__ipc.handlers;
    h.term_default_shell = () => "/bin/zsh";
    h.term_available_shells = () => ["/bin/zsh"];
    h.term_spawn = () => ({ id: 1, title: "zsh", pid: 1 });
    h.term_resize = h.term_write = () => null;
  });
  await page.getByRole("button", { name: "More", exact: true }).tap();
  await page.getByRole("button", { name: "Terminal", exact: true }).tap();
  const keys = page.getByRole("group", { name: "Terminal Keys" });
  for (const name of ["Esc", "Tab", "Up Arrow", "Right Arrow", "Ctrl+C"]) {
    const key = keys.getByRole("button", { name, exact: true });
    await expect(key).toBeInViewport({ ratio: 1 });
    await key.tap();
  }
  await expect
    .poll(async () => (await ipcCalls(page, "term_write")).map((a) => a.data).join(""))
    .toBe("\x1b\t\x1b[A\x1b[C\x03");
  await page.getByRole("button", { name: "Find in Terminal", exact: true }).tap();
  const search = page.getByRole("search", { name: "Find in terminal" });
  await expect(search.getByRole("textbox")).toBeVisible();
  await expect(keys).toBeHidden();
  await search.getByRole("button", { name: "Close", exact: true }).tap();
  await expect(keys).toBeVisible();
});
