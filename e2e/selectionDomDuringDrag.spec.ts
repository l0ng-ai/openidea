import type { Page } from "@playwright/test";
import { expect, openFromTree, test } from "./fixtures";

// The file's gutter icons outlive its replaced text for a moment; when they go the text moves left.
const iconsGone = (page: Page) =>
  expect(page.locator(".cm-editor").first().locator(".cm-openidea-iconArea")).toHaveCSS("width", "0px");

test("a mouse drag leaves the hidden DOM selection alone until the button is released", async ({
  workbench: page,
  browserName,
}) => {
  await openFromTree(page, "build.gradle.kts");
  const text = "alpha = 111;\nbravo = 222;\ncharl = 333;\ndelta = 444;";
  await page.evaluate(async (text) => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const view = editorController().activeSlot.view;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 } });
    view.contentDOM.blur();
  }, text);
  await iconsGone(page);
  const points = await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const view = editorController().activeSlot.view;
    const at = (pos: number) => {
      const r = view.coordsAtPos(pos);
      return { x: r.left + 0.5, y: (r.top + r.bottom) / 2 };
    };
    return { start: at(2), mid: at(view.state.doc.line(3).from + 3), end: at(view.state.doc.line(4).from + 5) };
  });
  // [state anchor, state head, DOM anchor, DOM focus] in document positions.
  const read = () =>
    page.evaluate(async () => {
      const controllerModule = "/src/editor/core/controller.ts";
      const { editorController } = await import(/* @vite-ignore */ controllerModule);
      const view = editorController().activeSlot.view;
      const sel = document.getSelection()!;
      const { anchor, head } = view.state.selection.main;
      return [
        anchor,
        head,
        view.posAtDOM(sel.anchorNode!, sel.anchorOffset),
        view.posAtDOM(sel.focusNode!, sel.focusOffset),
      ];
    });
  const line3 = text.indexOf("charl");
  const line4 = text.indexOf("delta");

  // Pressing in the unfocused editor focuses it; the selectionchange that follows must not move the caret.
  await page.mouse.move(points.start.x, points.start.y);
  await page.mouse.down();
  await page.waitForTimeout(100);
  const pressed = await read();
  expect(pressed.slice(0, 2)).toEqual([2, 2]);
  await page.mouse.move(points.mid.x, points.mid.y, { steps: 5 });
  await expect.poll(async () => (await read()).slice(0, 2)).toEqual([2, line3 + 3]);
  // Moving the DOM selection made WebKit walk every selected element on each update. (Chrome still
  // moves it when the line holding it is redrawn, CodeMirror's workaround for its issue #218.)
  if (browserName === "webkit") expect((await read()).slice(2)).toEqual(pressed.slice(2));
  // A key press reads the DOM selection (typed text goes there), so it is set first.
  await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const view = editorController().activeSlot.view;
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
  });
  expect(await read()).toEqual([2, line3 + 3, 2, line3 + 3]);
  await page.mouse.move(points.end.x, points.end.y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(read).toEqual([2, line4 + 5, 2, line4 + 5]);

  // A plain click puts both selections at the click.
  await page.mouse.click(points.mid.x, points.mid.y);
  await expect.poll(read).toEqual([line3 + 3, line3 + 3, line3 + 3, line3 + 3]);

  // Shift-click and a double click still extend and pick from the synced selection.
  const back = await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const view = editorController().activeSlot.view;
    const r = view.coordsAtPos(view.state.doc.line(2).from + 1);
    return { x: r.left + 0.5, y: (r.top + r.bottom) / 2 };
  });
  await page.keyboard.down("Shift");
  await page.mouse.click(back.x, back.y);
  await page.keyboard.up("Shift");
  const line2 = text.indexOf("bravo");
  await expect.poll(read).toEqual([line3 + 3, line2 + 1, line3 + 3, line2 + 1]);
  const word = await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const view = editorController().activeSlot.view;
    const r = view.coordsAtPos(view.state.doc.line(4).from + 2);
    return { x: r.left + 0.5, y: (r.top + r.bottom) / 2 };
  });
  await page.mouse.dblclick(word.x, word.y);
  await expect.poll(read).toEqual([line4, line4 + 5, line4, line4 + 5]);
});

const inputCases = [
  { name: "replaces the selection", input: "文", readOnly: false, text: "al文vo = 222;\ncharl = 333;", caret: 3 },
  {
    name: "goes through the input handlers",
    input: "(",
    readOnly: false,
    text: "al(pha = 111;\nbra)vo = 222;\ncharl = 333;",
    caret: 17,
  },
  {
    name: "leaves a read-only file alone",
    input: "文",
    readOnly: true,
    text: "alpha = 111;\nbravo = 222;\ncharl = 333;",
    caret: 16,
  },
];

for (const c of inputCases) {
  test(`text input while the mouse still selects ${c.name}`, async ({ workbench: page }) => {
    await openFromTree(page, "build.gradle.kts");
    await page.evaluate(async (readOnly) => {
      const controllerModule = "/src/editor/core/controller.ts";
      const { editorController } = await import(/* @vite-ignore */ controllerModule);
      const slot = editorController().activeSlot;
      const view = slot.view;
      const text = "alpha = 111;\nbravo = 222;\ncharl = 333;";
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 } });
      slot.model.setReadOnly(readOnly);
      view.focus();
    }, c.readOnly);
    await iconsGone(page);
    const points = await page.evaluate(async () => {
      const controllerModule = "/src/editor/core/controller.ts";
      const { editorController } = await import(/* @vite-ignore */ controllerModule);
      const view = editorController().activeSlot.view;
      // The read-only banner moves the editor down.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const at = (pos: number) => {
        const r = view.coordsAtPos(pos);
        return { x: r.left + 0.5, y: (r.top + r.bottom) / 2 };
      };
      return { start: at(2), end: at(view.state.doc.line(2).from + 3) };
    });
    const state = () =>
      page.evaluate(async () => {
        const controllerModule = "/src/editor/core/controller.ts";
        const { editorController } = await import(/* @vite-ignore */ controllerModule);
        const view = editorController().activeSlot.view;
        return { text: view.state.doc.toString(), caret: view.state.selection.main.head };
      });
    await page.mouse.move(points.start.x, points.start.y);
    await page.mouse.down();
    await page.mouse.move(points.end.x, points.end.y, { steps: 5 });
    await expect.poll(async () => (await state()).caret).toBe(16);
    // Text input without a key press, as dictation or the character viewer sends it. A synthetic event
    // because WebKit inserts its own text at a stale range even without this change.
    await page.evaluate((data) => {
      const event = new InputEvent("beforeinput", { inputType: "insertText", data, cancelable: true, bubbles: true });
      document.querySelector("[data-editor-host] .cm-content")!.dispatchEvent(event);
    }, c.input);
    await page.mouse.up();
    await expect.poll(state).toEqual({ text: c.text, caret: c.caret });
  });
}

test("releasing the button leaves focus in a field opened during the drag", async ({ workbench: page }) => {
  await openFromTree(page, "build.gradle.kts");
  await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const view = editorController().activeSlot.view;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "alpha = 111;\nbravo = 222;" } });
    view.focus();
  });
  await iconsGone(page);
  const points = await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const view = editorController().activeSlot.view;
    const at = (pos: number) => {
      const r = view.coordsAtPos(pos);
      return { x: r.left + 0.5, y: (r.top + r.bottom) / 2 };
    };
    return { start: at(2), end: at(16) };
  });
  await page.mouse.move(points.start.x, points.start.y);
  await page.mouse.down();
  await page.mouse.move(points.end.x, points.end.y, { steps: 5 });
  // As when the find bar opens from the keyboard while the button is still held.
  await page.evaluate(() => {
    const field = document.createElement("input");
    field.id = "drag-focus-field";
    document.body.append(field);
    field.focus();
  });
  await page.mouse.up();
  await expect(page.locator("#drag-focus-field")).toBeFocused();
});
