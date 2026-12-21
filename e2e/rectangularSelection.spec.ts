import { expect, openFromTree, stubDesktop, test } from "./fixtures";

test("middle and Alt drags create editable rectangles without changing ordinary selection", async ({
  workbench: page,
}) => {
  await openFromTree(page, "build.gradle.kts");
  const text = "alpha = 111;\nbravo = 222;\ncharl = 333;\ndelta = 444;";
  const prepare = () =>
    page.evaluate(async (text) => {
      const controllerModule = "/src/editor/core/controller.ts";
      const columnModule = "/src/editor/core/cm/columnMode.ts";
      const { editorController } = await import(/* @vite-ignore */ controllerModule);
      const { setColumnMode } = await import(/* @vite-ignore */ columnModule);
      const view = editorController().activeSlot.view;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: 0 },
        effects: setColumnMode.of(false),
      });
      view.focus();
      const a = view.coordsAtPos(0);
      const b = view.coordsAtPos(view.state.doc.line(4).from + 5);
      return {
        from: { x: a.left + 0.5, y: (a.top + a.bottom) / 2 },
        to: { x: b.left + 0.5, y: (b.top + b.bottom) / 2 },
      };
    }, text);
  const selection = () =>
    page.evaluate(async () => {
      const controllerModule = "/src/editor/core/controller.ts";
      const columnModule = "/src/editor/core/cm/columnMode.ts";
      const { editorController } = await import(/* @vite-ignore */ controllerModule);
      const { isColumnMode } = await import(/* @vite-ignore */ columnModule);
      const view = editorController().activeSlot.view;
      return {
        ranges: view.state.selection.ranges.map((r: { from: number; to: number }) => view.state.sliceDoc(r.from, r.to)),
        columnMode: isColumnMode(view.state),
        text: view.state.doc.toString(),
      };
    });
  for (const button of ["middle", "left"] as const) {
    const points = await prepare();
    if (button === "left") await page.keyboard.down("Alt");
    await page.mouse.move(points.from.x, points.from.y);
    await page.mouse.down({ button });
    await page.mouse.move(points.to.x, points.to.y, { steps: 5 });
    await page.mouse.up({ button });
    if (button === "left") await page.keyboard.up("Alt");
    await expect.poll(async () => (await selection()).ranges).toEqual(["alpha", "bravo", "charl", "delta"]);
    expect((await selection()).columnMode).toBe(false);
  }
  await page.keyboard.insertText("name");
  await expect.poll(async () => (await selection()).text).toBe("name = 111;\nname = 222;\nname = 333;\nname = 444;");
  const points = await prepare();
  await page.mouse.move(points.from.x, points.from.y);
  await page.mouse.down();
  await page.mouse.move(points.to.x, points.to.y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await selection()).ranges).toEqual([text.slice(0, text.lastIndexOf("delta") + 5)]);
});

test("Alt pressed once the drag is under way switches it to a rectangle", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(async () => {
    window.__ipc.handlers.menu_model = () => [{ kind: "submenu", id: "file", label: "File", children: [] }];
    const platform = "/src/platform/platformInfo.ts";
    const project = "/src/platform/project.ts";
    const { usePlatform } = await import(/* @vite-ignore */ platform);
    const { useProject } = await import(/* @vite-ignore */ project);
    const { settings } = useProject.getState();
    useProject.setState({
      settings: { ...settings, appearance: { ...settings?.appearance, mainMenuStyle: "merged", mainMenuAlt: true } },
    });
    usePlatform.setState({ os: "linux", framelessTitleBar: true });
  });
  await expect(page.getByRole("menubar").getByRole("menuitem", { name: "File" })).toBeVisible();
  const text = "alpha = 111;\nbravo = 222;\ncharl = 333;\ndelta = 444;";
  const prepare = () =>
    page.evaluate(async (text) => {
      const controllerModule = "/src/editor/core/controller.ts";
      const columnModule = "/src/editor/core/cm/columnMode.ts";
      const { editorController } = await import(/* @vite-ignore */ controllerModule);
      const { setColumnMode } = await import(/* @vite-ignore */ columnModule);
      const view = editorController().activeSlot.view;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: { anchor: 0 },
        effects: setColumnMode.of(false),
      });
      view.focus();
      const a = view.coordsAtPos(0);
      const b = view.coordsAtPos(view.state.doc.line(4).from + 5);
      return {
        from: { x: a.left + 0.5, y: (a.top + a.bottom) / 2 },
        to: { x: b.left + 0.5, y: (b.top + b.bottom) / 2 },
      };
    }, text);
  const ranges = () =>
    page.evaluate(async () => {
      const controllerModule = "/src/editor/core/controller.ts";
      const { editorController } = await import(/* @vite-ignore */ controllerModule);
      const view = editorController().activeSlot.view;
      return view.state.selection.ranges.map((r: { from: number; to: number }) => view.state.sliceDoc(r.from, r.to));
    });
  const points = await prepare();
  await page.mouse.move(points.from.x, points.from.y);
  await page.mouse.down();
  // The drag is under way with Alt up: the selection is linear so far.
  await page.mouse.move(points.from.x + 20, points.from.y, { steps: 2 });
  expect(await ranges()).toHaveLength(1);
  await page.keyboard.down("Alt");
  await page.mouse.move(points.to.x, points.to.y, { steps: 5 });
  await expect.poll(ranges).toEqual(["alpha", "bravo", "charl", "delta"]);
  await page.keyboard.up("Alt");
  await expect.poll(ranges).toEqual([text.slice(0, text.lastIndexOf("delta") + 5)]);
  await page.keyboard.down("Alt");
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await expect.poll(ranges).toEqual(["alpha", "bravo", "charl", "delta"]);
  await page.keyboard.press("x");
  await expect(editor.locator(".cm-line")).toContainText(["x = 111;", "x = 222;", "x = 333;", "x = 444;"]);
});

test("shared add-caret stroke keeps the rectangular drag reachable over carets", async ({ workbench: page }) => {
  await openFromTree(page, "build.gradle.kts");
  const text = "alpha = 111;\nbravo = 222;\ncharl = 333;\ndelta = 444;";
  const prepare = () =>
    page.evaluate(async (text) => {
      const controllerModule = "/src/editor/core/controller.ts";
      const keymapModule = "/src/platform/keymap.ts";
      const columnModule = "/src/editor/core/cm/columnMode.ts";
      const stateModule = "/node_modules/.vite/deps/@codemirror_state.js";
      const { editorController } = await import(/* @vite-ignore */ controllerModule);
      const { useKeymap } = await import(/* @vite-ignore */ keymapModule);
      const { setColumnMode } = await import(/* @vite-ignore */ columnModule);
      const { EditorSelection } = await import(/* @vite-ignore */ stateModule);
      // Alt+Button1 now drives both the add-caret and the rectangular gesture.
      useKeymap.setState({ overrides: { "editor.addOrRemoveCaret": ["Alt+Button1"] } });
      const view = editorController().activeSlot.view;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection: EditorSelection.create([
          EditorSelection.cursor(0),
          EditorSelection.cursor(text.indexOf("charl")),
          EditorSelection.cursor(text.length),
        ]),
        effects: setColumnMode.of(false),
      });
      view.focus();
      const a = view.coordsAtPos(0);
      const b = view.coordsAtPos(view.state.doc.line(4).from + 5);
      return {
        from: { x: a.left + 0.5, y: (a.top + a.bottom) / 2 },
        to: { x: b.left + 0.5, y: (b.top + b.bottom) / 2 },
      };
    }, text);
  const ranges = () =>
    page.evaluate(async () => {
      const controllerModule = "/src/editor/core/controller.ts";
      const { editorController } = await import(/* @vite-ignore */ controllerModule);
      const view = editorController().activeSlot.view;
      return view.state.selection.ranges.map((r: { from: number; to: number }) => view.state.sliceDoc(r.from, r.to));
    });
  const points = await prepare();
  await page.keyboard.down("Alt");
  await page.mouse.move(points.from.x, points.from.y);
  await page.mouse.down();
  await page.mouse.move(points.to.x, points.to.y, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await expect.poll(ranges).toEqual(["alpha", "bravo", "charl", "delta", ""]);
});

test("rapid text drags paint the latest selection and keep the endpoint on release", async ({ workbench: page }) => {
  await openFromTree(page, "build.gradle.kts");
  const result = await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const view = editorController().activeSlot.view;
    view.dispatch({ selection: { anchor: 0 } });
    view.focus();
    const mouse = (type: string, offset: number) => {
      const rect = view.coordsAtPos(offset);
      view.contentDOM.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          detail: 1,
          clientX: rect.left + 0.1,
          clientY: (rect.top + rect.bottom) / 2,
          buttons: type === "mouseup" ? 0 : 1,
        }),
      );
    };
    mouse("mousedown", 5);
    const heads = new Set<number>();
    for (const offset of [6, 7, 8, 9]) {
      mouse("mousemove", offset);
      heads.add(view.state.selection.main.head);
    }
    await new Promise(requestAnimationFrame);
    const painted = view.state.selection.main.head;
    mouse("mousemove", 4);
    mouse("mousemove", 2);
    mouse("mouseup", 2);
    const { anchor, head } = view.state.selection.main;
    await new Promise(requestAnimationFrame);
    return { updates: heads.size, painted, anchor, head, settled: view.state.selection.main.head };
  });
  expect(result).toEqual({ updates: 1, painted: 9, anchor: 5, head: 2, settled: 2 });
});
