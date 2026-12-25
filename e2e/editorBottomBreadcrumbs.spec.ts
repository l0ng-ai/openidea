import { expect, openFromTree, test } from "./fixtures";

test("editor keeps two lines of bottom padding and keeps bottom breadcrumbs mounted across empty chains", async ({
  workbench: page,
}) => {
  const editor = await openFromTree(page, "README.md");
  await editor.locator(".cm-content").click();

  // Fill with enough lines to scroll and seed an outline symbol covering lines 0..5.
  const metrics = await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const docModule = "/src/editor/core/model/document.ts";
    const { editorController, useEditorStatus } = await import(/* @vite-ignore */ controllerModule);
    const { useOutline } = await import(/* @vite-ignore */ docModule);
    const path = useEditorStatus.getState().status!.path;
    const view = editorController().manager.get(path)!.primarySlot()!.view!;
    const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n");
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: lines }, selection: { anchor: 0 } });
    useOutline.setState({
      [path]: [
        {
          name: "shared",
          detail: null,
          kind: "function",
          range: { start: { line: 0, col: 0 }, end: { line: 5, col: 0 } },
          selection_range: { start: { line: 0, col: 0 }, end: { line: 0, col: 6 } },
          children: [],
        },
      ],
    });
    const cs = getComputedStyle(view.contentDOM);
    const lineHeight = parseFloat(cs.lineHeight);
    const paddingBottom = parseFloat(cs.paddingBottom);
    return { path, lineHeight, paddingBottom };
  });

  // Bottom padding reserves two lines of space below the last line.
  expect(metrics.paddingBottom).toBeGreaterThanOrEqual(metrics.lineHeight * 1.9);

  const crumbs = page.getByRole("navigation", { name: "Code breadcrumbs" });
  await expect(crumbs).toBeVisible();
  await expect(crumbs).toContainText("shared");
  const heightWithSymbol = (await crumbs.boundingBox())!.height;

  // Move caret to the last line (outside `shared`): breadcrumbs strip stays mounted at the same height.
  await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController, useEditorStatus } = await import(/* @vite-ignore */ controllerModule);
    const path = useEditorStatus.getState().status!.path;
    const view = editorController().manager.get(path)!.primarySlot()!.view!;
    view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: true });
  });

  await expect(crumbs).toBeVisible();
  await expect(crumbs).toHaveText("");
  expect((await crumbs.boundingBox())!.height).toBeCloseTo(heightWithSymbol, 0);

  // Scrolled to the very bottom, the last line and caret sit cleanly above the breadcrumbs bar.
  const clearance = await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController, useEditorStatus } = await import(/* @vite-ignore */ controllerModule);
    const path = useEditorStatus.getState().status!.path;
    const view = editorController().manager.get(path)!.primarySlot()!.view!;
    view.scrollDOM.scrollTop = view.scrollDOM.scrollHeight;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const caret = view.coordsAtPos(view.state.doc.length)!;
    const scroller = view.scrollDOM.getBoundingClientRect();
    return scroller.bottom - caret.bottom;
  });
  expect(clearance).toBeGreaterThanOrEqual(metrics.lineHeight * 1.8);
});
