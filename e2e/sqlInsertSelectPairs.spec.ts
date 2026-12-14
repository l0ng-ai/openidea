import { expect, test } from "./fixtures";

test("click either side of INSERT SELECT to find its counterpart", async ({ workbench: page }, info) => {
  const sql =
    "INSERT INTO dg_probe_target (\n    customer_id,\n    display_name,\n    amount\n)\nSELECT\n    s.external_key,\n    s.nickname,\n    s.price + 1\nFROM dg_probe_source s;";
  await page.evaluate(async () => {
    const storePath = "/src/features/database/store.ts";
    const { useDatabase } = await import(storePath);
    useDatabase.setState({ loaded: true, sources: [] });
    const path = "/src/workbench/contributions.ts";
    const { editorService } = await import(path);
    await editorService().openFile("/acme-api/import.sql", { focus: true });
  });
  const editor = page.locator(".cm-content:visible").last();
  await editor.click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText(sql);
  const lines = editor.locator(".cm-line");
  const clickWord = async (line: number, word: string) => {
    const p = await lines.nth(line).evaluate((el, word) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = (node.textContent ?? "").indexOf(word);
        if (at < 0) continue;
        const r = document.createRange();
        r.setStart(node, at + 1);
        r.setEnd(node, at + 2);
        const box = r.getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      }
      throw Error("Missing SQL token " + word);
    }, word);
    await page.mouse.click(p.x, p.y);
  };
  const mark = (line: number) =>
    lines
      .nth(line)
      .locator(".cm-openidea-db-insert-peer")
      .allTextContents()
      .then((xs) => xs.join(""));
  const tip = page.locator(".cm-openidea-db-pair-tip");
  const hints = editor.locator(".cm-lsp-inlay-parameter");
  await expect(hints).toHaveText(["customer_id", "display_name", "amount"]);
  const snap = async (name: string) => {
    const box = await lines.first().boundingBox();
    const last = await lines.last().boundingBox();
    if (!box || !last) throw Error("SQL editor lines are not visible");
    await page.screenshot({
      path: info.outputPath(name + ".png"),
      animations: "disabled",
      clip: { x: box.x, y: box.y - 4, width: Math.min(525, box.width), height: last.y + last.height - box.y + 8 },
    });
  };
  for (const theme of ["light", "dark"]) {
    await page.evaluate(async (name) => {
      const path = "/src/workbench/theme.ts";
      await (await import(path)).setTheme(name);
    }, theme);
    await clickWord(3, "amount");
    await expect.poll(() => mark(8)).toMatch(/s\.price \+ 1$/);
    await expect(tip).toHaveCount(0);
    await snap("target-" + theme);
    await clickWord(6, "external_key");
    await expect.poll(() => mark(1)).toBe("customer_id");
    await expect(tip).toHaveCount(0);
    await snap("source-" + theme);
  }
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => mark(1)).toBe("customer_id");
  await clickWord(9, "dg_probe_source");
  await expect(editor.locator(".cm-openidea-db-insert-peer")).toHaveCount(0);
  await expect(hints).toHaveText(["customer_id", "display_name", "amount"]);
  await expect(tip).toHaveCount(0);
});
