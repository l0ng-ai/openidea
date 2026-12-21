import type { EditorView } from "@codemirror/view";
import { expect, stubDesktop, test } from "./fixtures";
import type { Page } from "@playwright/test";

/** The CodeMirror view of an editor element. */
type CmContent = HTMLElement & { cmTile: { view: EditorView } };

const source = Array.from({ length: 400 }, (_, i) => `  int value${i} = compute(${i}); // line ${i + 1}`).join("\n");
const javaFile = `class Orders {\n${source}\n}\n`;

/** Opens `path` showing `text`; with `line`, opens it again there (Jump to Source's reveal). */
async function openFile(page: Page, path: string, text: string, line?: number) {
  await page.evaluate(
    async ({ path, text }) => {
      window.__ipc.handlers.fs_probe = () => ({ size: text.length, binary: false, tooLarge: false });
      window.__ipc.handlers.fs_read_text = () => text;
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile(path);
    },
    { path, text },
  );
  const content = page.locator(".cm-editor .cm-content:visible").first();
  await expect(content).toBeVisible();
  await content.evaluate((el, text) => {
    const { view } = (el as CmContent).cmTile;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 } });
    view.scrollDOM.scrollTop = 0;
  }, text);
  if (line === undefined) return;
  await page.evaluate(
    async ({ path, line }) => {
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile(path, { selection: { line, col: 0 } });
    },
    { path, line },
  );
}

const FIXTURE = "/e2e/editorNavigationLayout.fixture.ts";

/** Gives the editor at `selector` a hover popup on every word, as quick documentation is. */
async function addHover(page: Page, selector: string) {
  await page
    .locator(selector)
    .first()
    .evaluate(async (content, fixture) => {
      const { addHover } = await import(/* @vite-ignore */ fixture);
      addHover((content as CmContent).cmTile.view);
    }, FIXTURE);
}

async function hoverText(page: Page, selector: string, text: string) {
  // The word's own coordinates: past the end of a line, CodeMirror shows no hover.
  const at = await page
    .locator(selector)
    .first()
    .evaluate((content, text) => {
      const { view } = (content as CmContent).cmTile;
      const pos = view.state.doc.toString().indexOf(text) + 2;
      view.dispatch({ effects: (view.constructor as typeof EditorView).scrollIntoView(pos, { y: "center" }) });
      const box = view.coordsAtPos(pos)!;
      return { x: box.left + 1, y: (box.top + box.bottom) / 2 };
    }, text);
  await page.waitForTimeout(100);
  await page.mouse.move(at.x - 5, at.y);
  await page.mouse.move(at.x, at.y);
  await expect(page.locator(".test-quick-doc")).toBeVisible();
}

test("navigating from an editor closes its hover popup (#7433)", async ({ workbench: page }) => {
  await stubDesktop(page);
  await openFile(page, "/dev/acme-api/Orders.java", javaFile);
  const content = ".cm-editor .cm-content";
  await expect(page.locator(content)).toBeVisible();
  await addHover(page, content);
  await hoverText(page, content, "compute(3)");
  await page
    .locator(content)
    .first()
    .evaluate(async (el) => {
      const { view } = (el as CmContent).cmTile;
      const navigation = "/src/editor/lsp/navigation.ts";
      const { gotoTargets } = await import(/* @vite-ignore */ navigation);
      void gotoTargets(view, "implementation", view.state.selection.main.head).catch(() => {});
    });
  await expect(page.locator(".test-quick-doc")).toHaveCount(0);
});

test("a diff in a tool window that hides takes its hover popup along (#7433)", async ({ workbench: page }) => {
  await stubDesktop(page);
  // The Commit window's diff preview: the tool window hides (the editor took the focus, or the
  // user hid it) and stays mounted; its editors' popups live under document.body.
  await page.evaluate(
    async ({ text, fixture }) => {
      const { mountToolWindowDiff } = await import(/* @vite-ignore */ fixture);
      const setShown = await mountToolWindowDiff({
        path: "/dev/acme-api/Orders.java",
        left: { type: "text", text, label: "HEAD" },
        right: { type: "text", text: text.replace("compute(3)", "computeAll(3)"), label: "Your version" },
      });
      Object.assign(window, { setToolWindowShown: setShown });
    },
    { text: javaFile, fixture: FIXTURE },
  );
  const side = "#tool-window-diff .cm-editor .cm-content";
  await expect(page.locator(side).last()).toBeVisible();
  await addHover(page, `${side} >> nth=-1`);
  await hoverText(page, `${side} >> nth=-1`, "computeAll(3)");
  // The pointer rests on the popup, which document.body keeps on screen.
  await page.locator(".test-quick-doc").hover();
  await page.evaluate(() =>
    (window as unknown as { setToolWindowShown: (shown: boolean) => void }).setToolWindowShown(false),
  );
  await expect(page.locator(".test-quick-doc")).toHaveCount(0);
});

test("a revealed line stays put while block widgets arrive above it (#7433)", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await stubDesktop(page);
  await openFile(page, "/dev/acme-api/Orders.java", javaFile, 200);
  const content = page.locator(".cm-editor .cm-content").first();
  const line = content.getByText("// line 200", { exact: false });
  await expect(line).toBeVisible();
  await page.waitForTimeout(200);
  const top = async () => (await line.boundingBox())!.y;
  const before = await top();
  // Code vision ("N usages") and rendered docs arrive later, as block widgets between the top of the
  // viewport and the target line.
  await content.evaluate(async (el, fixture) => {
    const { addBlockWidgets } = await import(/* @vite-ignore */ fixture);
    addBlockWidgets((el as CmContent).cmTile.view, [190, 192, 194, 196, 198]);
  }, FIXTURE);
  // They are there: the five "3 usages" lines.
  await expect(content.getByText("3 usages")).toHaveCount(5);
  await page.waitForTimeout(300);
  expect(Math.abs((await top()) - before)).toBeLessThan(2);
});

/** The top of `text` from the top of the editor's viewport, or null when it is not in view. */
async function textTop(page: Page, text: string) {
  return page
    .locator(".cm-editor .cm-content")
    .first()
    .evaluate((el, text) => {
      const { view } = (el as CmContent).cmTile;
      const at = view.state.doc.toString().indexOf(text);
      const rect = view.coordsAtPos(at, 1);
      const box = view.scrollDOM.getBoundingClientRect();
      if (!rect || rect.top < box.top || rect.bottom > box.top + view.scrollDOM.clientHeight) return null;
      return rect.top - box.top;
    }, text);
}

async function addWidgets(page: Page, lines: number[]) {
  const content = page.locator(".cm-editor .cm-content").first();
  await content.evaluate(
    async (el, { fixture, lines }) => {
      const { addBlockWidgets } = await import(/* @vite-ignore */ fixture);
      addBlockWidgets((el as CmContent).cmTile.view, lines);
    },
    { fixture: FIXTURE, lines },
  );
  await expect(content.getByText("3 usages")).toHaveCount(lines.length);
  await page.waitForTimeout(300);
}

test("a revealed line stays put when the editor gets shorter before block widgets arrive", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await stubDesktop(page);
  await openFile(page, "/dev/acme-api/Orders.java", javaFile);
  const content = page.locator(".cm-editor .cm-content").first();
  const crumbs = page.getByLabel("Code breadcrumbs");
  /** Shows or hides the editor's code breadcrumbs, as View | Appearance | Breadcrumbs does per tab. */
  const showCrumbs = (shown: boolean) =>
    page.evaluate(async (shown) => {
      const range = { start: { line: 0, col: 0 }, end: { line: 402, col: 1 } };
      const modules = [
        "/src/editor/core/model/document.ts",
        "/src/editor/core/breadcrumbs.ts",
        "/src/editor/core/controller.ts",
      ];
      const [{ useOutline }, { useBreadcrumbOverrides }, { editorController }] = await Promise.all(
        modules.map((path) => import(/* @vite-ignore */ path)),
      );
      useOutline.setState({
        "/dev/acme-api/Orders.java": [{ name: "Orders", kind: "class", range, selection_range: range, children: [] }],
      });
      const tabs = [...editorController().slots.keys()];
      useBreadcrumbOverrides.setState(Object.fromEntries(tabs.map((tab) => [tab, shown])));
    }, shown);
  await showCrumbs(false);
  await expect(crumbs).toHaveCount(0);
  await page.evaluate(async () => {
    const service = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ service);
    await editorService().openFile("/dev/acme-api/Orders.java", { selection: { line: 200, col: 0 } });
  });
  await expect(content.getByText("// line 200", { exact: false })).toBeVisible();
  await page.waitForTimeout(200);
  const height = () => content.evaluate((el) => (el as CmContent).cmTile.view.scrollDOM.clientHeight);
  const tall = await height();
  const before = (await textTop(page, "// line 200"))!;
  // The bottom code breadcrumbs arrive after the reveal and take their height off the editor.
  await showCrumbs(true);
  await expect(crumbs).toBeVisible();
  expect(await height()).toBeLessThan(tall);
  expect(Math.abs((await textTop(page, "// line 200"))! - before)).toBeLessThan(2);
  await addWidgets(page, [190, 192, 194, 196, 198]);
  expect(Math.abs((await textTop(page, "// line 200"))! - before)).toBeLessThan(2);
});

test("a revealed line keeps its place past a block widget on its own line", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await stubDesktop(page);
  await openFile(page, "/dev/acme-api/Orders.java", javaFile, 200);
  await expect(page.getByText("// line 200", { exact: false })).toBeVisible();
  await page.waitForTimeout(200);
  const before = (await textTop(page, "// line 200"))!;
  // Code vision sits at the start of the line it is about.
  await addWidgets(page, [196, 198, 201]);
  expect(Math.abs((await textTop(page, "// line 200"))! - before)).toBeLessThan(2);
});

test("the second of two quick reveals is the one kept in place", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await stubDesktop(page);
  await openFile(page, "/dev/acme-api/Orders.java", javaFile, 200);
  await page.evaluate(async () => {
    const service = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ service);
    await editorService().openFile("/dev/acme-api/Orders.java", { selection: { line: 220, col: 0 } });
  });
  await expect(page.getByText("// line 220", { exact: false })).toBeVisible();
  await page.waitForTimeout(200);
  const before = (await textTop(page, "// line 220"))!;
  await addWidgets(page, [212, 214, 216, 218]);
  expect(Math.abs((await textTop(page, "// line 220"))! - before)).toBeLessThan(2);
});

test("a revealed column stays in view when the editor gets narrower", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1200, height: 600 });
  await stubDesktop(page);
  const wide = javaFile.replace("// line 200", `// line 200 ${"x".repeat(200)} target`);
  await openFile(page, "/dev/acme-api/Orders.java", wide);
  await page.evaluate(
    async (col) => {
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile("/dev/acme-api/Orders.java", { selection: { line: 200, col } });
    },
    wide.indexOf("target") - wide.indexOf("  int value199"),
  );
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 700, height: 600 });
  await page.waitForTimeout(200);
  await addWidgets(page, [190, 192, 194, 196, 198]);
  const content = page.locator(".cm-editor .cm-content").first();
  const shown = await content.evaluate((el) => {
    const { view } = (el as CmContent).cmTile;
    const rect = view.coordsAtPos(view.state.doc.toString().indexOf("target"), 1);
    const box = view.scrollDOM.getBoundingClientRect();
    return !!rect && rect.left >= box.left && rect.right <= box.left + view.scrollDOM.clientWidth;
  });
  expect(shown).toBe(true);
});

test("a revealed column is not left under the gutter when block widgets arrive", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await stubDesktop(page);
  const wide = javaFile.replace("// line 200", `// line 200 ${"x".repeat(80)} target ${"y".repeat(300)}`);
  await openFile(page, "/dev/acme-api/Orders.java", wide, 200);
  const content = page.locator(".cm-editor .cm-content").first();
  // Reveal the column, then let the layout scroll the text sideways under the line numbers,
  // as an inlay hint before it going away does.
  await page.evaluate(
    async (col) => {
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile("/dev/acme-api/Orders.java", { selection: { line: 200, col: col + 200 } });
      await editorService().openFile("/dev/acme-api/Orders.java", { selection: { line: 200, col } });
    },
    wide.indexOf("target") - wide.indexOf("  int value199"),
  );
  await page.waitForTimeout(200);
  await content.evaluate((el) => {
    const { view } = (el as CmContent).cmTile;
    const rect = view.coordsAtPos(view.state.doc.toString().indexOf("target"), 1)!;
    view.scrollDOM.scrollLeft += rect.left - view.scrollDOM.getBoundingClientRect().left - 10;
  });
  await page.waitForTimeout(200);
  await addWidgets(page, [190, 192, 194, 196, 198]);
  const clear = await content.evaluate((el) => {
    const { view } = (el as CmContent).cmTile;
    const rect = view.coordsAtPos(view.state.doc.toString().indexOf("target"), 1);
    const gutters = view.dom.querySelector(".cm-gutters")!.getBoundingClientRect();
    return !!rect && rect.left >= gutters.right;
  });
  expect(clear).toBe(true);
});

for (const line of [200, 399])
  test(`a revealed line ${line} stays in view when the editor gets much shorter`, async ({ workbench: page }) => {
    await page.setViewportSize({ width: 900, height: 600 });
    await stubDesktop(page);
    await openFile(page, "/dev/acme-api/Orders.java", javaFile, line);
    await expect(page.getByText(`// line ${line}`, { exact: false })).toBeVisible();
    await page.waitForTimeout(200);
    await page.setViewportSize({ width: 900, height: 320 });
    await page.waitForTimeout(200);
    await addWidgets(page, [line - 8, line - 6, line - 4, line - 2]);
    expect(await textTop(page, `// line ${line}`)).not.toBeNull();
  });

test("user scrollbar drag releases a pending reveal", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await stubDesktop(page);
  await openFile(page, "/dev/acme-api/Orders.java", javaFile, 200);
  const content = page.locator(".cm-editor .cm-content:visible").first();
  const editor = page.locator(".cm-editor:visible").first();
  const thumb = editor.locator(".cm-openidea-overviewThumb");
  await expect(thumb).toBeVisible();
  const top = () => content.evaluate((el) => (el as CmContent).cmTile.view.scrollDOM.scrollTop);
  await page.waitForTimeout(200);
  const start = await top();
  const after = await thumb.evaluate((el) => {
    const r = el.getBoundingClientRect(),
      x = r.left + r.width / 2,
      y = r.top + r.height / 2;
    el.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1 }),
    );
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y + 65, buttons: 1 }));
    window.dispatchEvent(new MouseEvent("mouseup", { clientX: x, clientY: y + 65, button: 0 }));
    return el.closest(".cm-editor")!.querySelector(".cm-scroller")!.scrollTop;
  });
  expect(after - start).toBeGreaterThan(250);
  await content.evaluate(async (el, fixture) => {
    const { addBlockWidgets } = await import(/* @vite-ignore */ fixture);
    addBlockWidgets((el as CmContent).cmTile.view, [190, 192, 194, 196, 198]);
  }, FIXTURE);
  await page.waitForTimeout(300);
  const final = await top();
  expect(final).toBeGreaterThanOrEqual(after - 10);
});
