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
