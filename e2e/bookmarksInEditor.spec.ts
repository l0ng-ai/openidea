import { expect, openFromTree, test } from "./fixtures";

test("Next Line Bookmark in Editor stays in the file and goes round", async ({ workbench: page }) => {
  await openFromTree(page, "README.md");
  await openFromTree(page, "build.gradle.kts");
  const run = (id: string, arg?: unknown) =>
    page.evaluate(
      async ([action, value]) => {
        const actionsModule = "/src/platform/actions.ts";
        const { executeAction } = await import(/* @vite-ignore */ actionsModule);
        await executeAction(action, value);
      },
      [id, arg] as const,
    );
  /** The active file's name and the caret's line, 0-based. */
  const caret = () =>
    page.evaluate(async () => {
      const searchModule = "/src/features/search/index.ts";
      const { caretLine } = await import(/* @vite-ignore */ searchModule);
      const at = caretLine();
      return at && `${at.path.split("/").pop()}:${at.line}`;
    });

  await expect.poll(caret).toMatch(/^build\.gradle\.kts:/);
  const path = await page.evaluate(async () => {
    const searchModule = "/src/features/search/index.ts";
    return (await import(/* @vite-ignore */ searchModule)).caretLine().path as string;
  });
  await run("navigate.toggleBookmark", { path, line: 1 });
  await run("navigate.toggleBookmark", { path, line: 3 });
  await run("navigate.toggleBookmark", { path: path.replace("build.gradle.kts", "README.md"), line: 0 });

  for (const [action, line] of [
    ["navigate.nextBookmarkInEditor", 1],
    ["navigate.nextBookmarkInEditor", 3],
    ["navigate.nextBookmarkInEditor", 1],
    ["navigate.prevBookmarkInEditor", 3],
    ["navigate.prevBookmarkInEditor", 1],
  ] as const) {
    await run(action);
    await expect.poll(caret).toBe(`build.gradle.kts:${line}`);
  }
});
