/**
 * Bookmarks, breakpoints and inline watches of a file without a tab while another Git branch is checked out: the lists,
 * going to a bookmark and what a debugger that starts gets. The disk and its events are stubbed at the IPC layer.
 */
import { expect, ipcCalls, openFromTree, stubDesktop, test } from "./fixtures";

const FILE = "/dev/acme-api/build.gradle.kts";
const LINE = "val order: Order";

test("marks of a closed file follow a branch switch and are back after it", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  const run = (id: string) =>
    page.evaluate(async (id) => {
      const actionsModule = "/src/platform/actions.ts";
      const { executeAction } = await import(/* @vite-ignore */ actionsModule);
      await executeAction(id);
    }, id);
  const main = await page.evaluate(async (file) => {
    const backendModule = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    const docs = [...(docBackend().docs as Map<number, { path: string; text: string }>).values()];
    const { text } = docs.find((doc) => doc.path === file)!;
    docBackend().files.set(file, text);
    const h = window.__ipc.handlers;
    const reloadModule = "/src/test/reload.ts";
    const { lineRegions } = await import(/* @vite-ignore */ reloadModule);
    h.fs_diff_texts = ({ files }) =>
      (files as { path: string; text: string }[]).map(({ path, text }) => {
        const now = docBackend().files.get(path);
        return now === undefined ? { kind: "unread" } : { kind: "changes", changes: lineRegions(text, now) };
      });
    h.fs_entry_kind = () => "file";
    h.debug_replace_breakpoints = () => null;
    h.debug_set_breakpoints = ({ breakpoints }) =>
      (breakpoints as { line: number }[]).map(({ line }) => ({ line, verified: true, message: null }));
    return text;
  }, FILE);
  const checkout = (text: string) =>
    page.evaluate(
      async ({ file, text }) => {
        const backendModule = "/src/editor/core/backend.ts";
        const { docBackend } = await import(/* @vite-ignore */ backendModule);
        docBackend().files.set(file, text);
        window.__ipc.emit({ type: "fsChanged", created: [], modified: [file], removed: [], ignoreRules: [] });
      },
      { file: FILE, text },
    );
  const longer = `// one\n// two\n// three\n${main}`;
  const without = main
    .split("\n")
    .filter((line) => !line.includes(LINE))
    .join("\n");

  const line = editor.locator(".cm-line", { hasText: LINE });
  await line.click();
  await page.keyboard.press("Meta+F8");
  await run("navigate.toggleBookmark");
  const watches = (add?: string) =>
    page.evaluate(
      async ({ file, add }) => {
        const watchesModule = "/src/features/debugger/inlineWatches.ts";
        const { addInlineWatch, inlineWatchesOf } = await import(/* @vite-ignore */ watchesModule);
        if (add) addInlineWatch(file, 20, add);
        return (inlineWatchesOf(file) as { line: number; expression: string }[]).map((w) => [w.expression, w.line]);
      },
      { file: FILE, add },
    );
  await watches("order.id");
  await run("editor.closeTab");
  await expect(page.locator(".cm-editor")).toHaveCount(0);
  await run("toolwindow.bookmarks");
  await page.getByRole("button", { name: "Expand All", exact: true }).click();
  const tree = page.getByRole("tree", { name: "Bookmarks" });
  const rows = (number: number) => tree.getByRole("treeitem", { name: new RegExp(`\\b${number}\\b`) });
  await expect(rows(21)).toHaveCount(2);

  /** The lines a debugger that starts now gets. */
  const sent = async () => {
    await page.evaluate(async () => {
      const storeModule = "/src/features/debugger/breakpoints/store.ts";
      const { flushBreakpoints } = await import(/* @vite-ignore */ storeModule);
      await flushBreakpoints();
    });
    const { files } = (await ipcCalls(page, "debug_replace_breakpoints")).at(-1) as {
      files: Record<string, { line: number }[]>;
    };
    return (files[FILE] ?? []).map((b) => b.line);
  };

  await checkout(longer);
  await expect(rows(24)).toHaveCount(2);
  expect(await sent()).toEqual([23]);
  expect(await watches()).toEqual([["order.id", 23]]);

  await checkout(without);
  await expect.poll(sent).toEqual([]);

  await checkout(main);
  await expect(rows(21)).toHaveCount(2);
  expect(await sent()).toEqual([20]);
  expect(await watches()).toEqual([["order.id", 20]]);

  await checkout(longer);
  await expect(rows(24)).toHaveCount(2);
  await tree
    .getByRole("treeitem", { name: new RegExp(LINE) })
    .first()
    .dblclick();
  await expect(page.locator(".cm-editor .cm-activeLine")).toContainText(LINE);
  await expect(page.locator(".cm-line", { hasText: LINE })).toHaveClass(/_bpLine_/);
});
