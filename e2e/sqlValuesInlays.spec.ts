import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

async function openSql(page: Page, sql: string) {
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
  return editor;
}

test("INSERT column hints stay beside their values and out of copied SQL", async ({ workbench: page }, info) => {
  const sql = "INSERT INTO users (id, name, active)\nVALUES (42, 'Ada', TRUE),\n       (43, 'Lin', FALSE);";
  const editor = await openSql(page, sql);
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

test("pair INSERT columns with VALUES on click and keyboard movement", async ({ workbench: page }, info) => {
  const sql =
    "insert into a(a1,a2) values(b1,b2);\n\nINSERT INTO a(a1, a2)\nVALUES (12, 22), (13, round(7, 1)), (14, 24);";
  const editor = await openSql(page, sql);
  const line = (n: number) => editor.locator(".cm-line").nth(n);
  const clickToken = async (n: number, word: string) => {
    const { x, y } = await line(n).evaluate((el, word) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.parentElement?.closest(".cm-lsp-inlay")) continue;
        const start = (node.textContent ?? "").indexOf(word);
        if (start === -1) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + word.length);
        const box = range.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }
      throw new Error("Missing editor token " + word);
    }, word);
    await page.mouse.click(x, y);
  };
  const marks = editor.locator(".cm-openidea-db-insert-peer");
  const capture = async (name: string) => {
    const first = await line(0).boundingBox();
    const last = await line(3).boundingBox();
    if (!first || !last) throw Error("SQL editor lines are not visible");
    await page.screenshot({
      path: info.outputPath(name + ".png"),
      animations: "disabled",
      clip: {
        x: first.x,
        y: first.y - 4,
        width: Math.min(665, first.width),
        height: last.y + last.height - first.y + 8,
      },
    });
  };
  for (const theme of ["light", "dark"]) {
    await page.evaluate(async (name) => {
      const path = "/src/workbench/theme.ts";
      await (await import(path)).setTheme(name);
    }, theme);
    await clickToken(0, "a1");
    await expect(marks).toHaveText(["a1", "b1"]);
    await capture("column-" + theme);
    await clickToken(0, "b2");
    await expect(marks).toHaveText(["a2", "b2"]);
    await capture("value-" + theme);
    await clickToken(2, "a2");
    await expect(line(2).locator(".cm-openidea-db-insert-target")).toHaveText("a2");
    const expressions = line(3).locator(".cm-openidea-db-insert-peer");
    await expect
      .poll(async () => (await expressions.allTextContents()).join(""))
      .toBe(["22", "round(7, 1)", "24"].join(""));
    await capture("rows-" + theme);
  }
  await clickToken(0, "b1");
  await expect(marks).toHaveText(["a1", "b1"]);
  await page.keyboard.press("Home");
  await expect(marks).toHaveCount(0);
});
