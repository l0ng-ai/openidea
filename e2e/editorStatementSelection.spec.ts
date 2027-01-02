import { expect, openFromTree, test } from "./fixtures";

test("double-clicking past a final semicolon selects only its statement", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "App.tsx");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Meta+a");
  const block = '{\n    first(); throw Error(\n      "中文");\n}';
  await page.keyboard.insertText(block + "\nreturn value");
  const selectAt = async (offset: number, pastEnd = false) => {
    const point = await page.evaluate(
      async ({ offset, pastEnd }) => {
        const path = "/src/editor/core/controller.ts";
        const { editorController } = await import(/* @vite-ignore */ path);
        const view = editorController().activeSlot.view;
        if (pastEnd) {
          const end = view.coordsAtPos(view.state.doc.lineAt(offset).to, -1);
          return { x: end.right + 32, y: (end.top + end.bottom) / 2 };
        }
        const box = view.coordsForChar(offset);
        return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
      },
      { offset, pastEnd },
    );
    await page.mouse.dblclick(point.x, point.y);
    return page.evaluate(async () => {
      const path = "/src/editor/core/controller.ts";
      const { editorController } = await import(/* @vite-ignore */ path);
      const { state } = editorController().activeSlot.view;
      const { from, to } = state.selection.main;
      return state.sliceDoc(from, to);
    });
  };
  expect(await selectAt(block.indexOf("throw") + 1)).toBe("throw");
  expect(await selectAt(block.indexOf("中文"), true)).toBe('throw Error(\n      "中文");');
  expect(await selectAt(0, true)).toBe(block);
  expect(await selectAt(block.length + 1, true)).toBe("value");
});
