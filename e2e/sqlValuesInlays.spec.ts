import { expect, test } from "./fixtures";

test("INSERT column hints stay beside their values and out of copied SQL", async ({ workbench: page }, info) => {
  const sql = "INSERT INTO users (id, name, active)\nVALUES (42, 'Ada', TRUE),\n       (43, 'Lin', FALSE);";
  await page.evaluate(async () => {
    const path = "/src/workbench/contributions.ts";
    const storePath = "/src/features/database/store.ts";
    const { useDatabase } = await import(storePath);
    useDatabase.setState({ loaded: true, sources: [] });
    const { editorService } = await import(path);
    await editorService().openFile("/acme-api/users.sql", { focus: true });
  });
  const editor = page.locator(".cm-content:visible").last();
  await editor.click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText(sql);
  const hints = editor.locator(".cm-lsp-inlay-parameter");
  await expect(hints).toHaveText(["id:", "name:", "active:", "id:", "name:", "active:"]);
  for (const theme of ["light", "dark"]) {
    await page.evaluate(async (name) => {
      const path = "/src/workbench/theme.ts";
      await (await import(path)).setTheme(name);
    }, theme);
    const anchors = await hints.evaluateAll((els) => els.map((el) => el.nextSibling?.textContent?.trimStart()));
    expect(anchors.map((value) => value?.match(/^(?:\d+|'[^']+'|TRUE|FALSE)/)?.[0])).toEqual([
      "42",
      "'Ada'",
      "TRUE",
      "43",
      "'Lin'",
      "FALSE",
    ]);
    const first = await editor.locator(".cm-line").first().boundingBox();
    const last = await editor.locator(".cm-line").last().boundingBox();
    if (!first || !last) throw new Error("SQL editor lines are not visible");
    await page.screenshot({
      path: info.outputPath("insert-" + theme + ".png"),
      clip: {
        x: first.x,
        y: first.y - 4,
        width: Math.min(540, first.width),
        height: last.y + last.height - first.y + 8,
      },
      animations: "disabled",
    });
  }
  await editor.focus();
  await page.keyboard.press("Meta+a");
  const copied = await editor.evaluate((el) => {
    const clipboardData = new DataTransfer();
    el.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData }));
    return clipboardData.getData("text/plain");
  });
  expect(copied).toBe(sql);
});
