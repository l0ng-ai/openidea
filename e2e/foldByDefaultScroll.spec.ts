import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Folding imports by default must keep a reopened file where it was, and keep a navigation target in view.

const PATH = "/dev/acme-api/src/Orders.java";
const TEXT = [
  "package com.acme;",
  "",
  ...Array.from({ length: 30 }, (_, i) => `import com.acme.dep.Dep${i};`),
  "",
  "class Orders {",
  ...Array.from({ length: 200 }, (_, i) => `  int v${i} = ${i};${i === 60 ? ` // ${"x".repeat(600)}` : ""}`),
  "}",
  "",
].join("\n");

type Gate = { __releaseFolds?: () => void; __onFolding?: () => void };

/** Opens the file; its folds (with the imports) arrive when `releaseFolds` is called. */
async function open(page: Page, selection?: { line: number; col: number } | "reopenClosedTab") {
  await page.evaluate(
    async ({ path, text, selection }) => {
      const modules = ["/src/editor/core/backend.ts", "/src/platform/actions.ts", "/src/workbench/contributions.ts"];
      const [backendModule, actions, contributions] = await Promise.all(
        modules.map((m) => import(/* @vite-ignore */ m)),
      );
      const backend = backendModule.docBackend();
      if (!backend.files.has(path)) {
        backend.files.set(path, text);
        // The in-memory backend has no import folds and answers before the editor exists.
        const folding = backend.folding.bind(backend);
        backend.folding = async (doc: number) => {
          const folds = await folding(doc);
          if (backend.docs.get(doc)?.path !== path) return folds;
          await new Promise<void>((resolve) => {
            (window as Gate).__releaseFolds = resolve;
            (window as Gate).__onFolding?.();
          });
          return [{ start_line: 2, end_line: 31, kind: "imports" }, ...folds];
        };
      }
      if (selection === "reopenClosedTab") await actions.executeAction("editor.reopenClosedTab");
      else await contributions.editorService().openFile(path, selection ? { selection } : {});
    },
    { path: PATH, text: TEXT, selection },
  );
  const editor = page.locator(".cm-editor").first();
  await expect(editor.locator(".cm-content")).toContainText("int v");
  return editor;
}

/** Delivers the pending folds and waits until the imports are folded (236 lines show as 207). */
async function releaseFolds(page: Page) {
  await expect.poll(() => page.evaluate(() => typeof (window as Gate).__releaseFolds)).toBe("function");
  await page.evaluate(() => {
    (window as Gate).__releaseFolds!();
    delete (window as Gate).__releaseFolds;
  });
  await waitForImportFold(page);
}

async function waitForImportFold(page: Page) {
  const scroller = page.locator(".cm-scroller").first();
  await expect
    .poll(() =>
      scroller.evaluate((el) => el.scrollHeight / el.querySelector(".cm-line")!.getBoundingClientRect().height),
    )
    .toBeLessThan(220);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

function topLine(page: Page) {
  return page
    .locator(".cm-scroller")
    .first()
    .evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const line = [...el.querySelectorAll(".cm-line")].find((l) => l.getBoundingClientRect().bottom > top + 1);
      return line?.textContent ?? "";
    });
}

type View = {
  state: { doc: { line(n: number): { from: number; to: number } }; selection: { main: { head: number } } };
  scrollDOM: HTMLElement;
  coordsAtPos(pos: number): { left: number; right: number; top: number; bottom: number } | null;
  dispatch(spec: unknown): void;
  constructor: { scrollIntoView(pos: number, options: unknown): unknown };
};

/** The caret is inside the scroller, both ways (the drawn cursor isn't redrawn after hiding). */
function caretOnScreen(page: Page) {
  return page.evaluate(() => {
    const view = (document.querySelector(".cm-content") as unknown as { cmTile: { view: View } }).cmTile.view;
    const at = view.coordsAtPos(view.state.selection.main.head);
    const box = view.scrollDOM.getBoundingClientRect();
    return !!at && at.top >= box.top && at.bottom <= box.bottom && at.left >= box.left && at.right <= box.right;
  });
}

/** Scrolls into the class body, puts the caret on the last visible line and closes the tab. */
async function scrollAndClose(page: Page) {
  const editor = await open(page);
  await releaseFolds(page);
  const scroller = editor.locator(".cm-scroller");
  await scroller.evaluate((el) => (el.scrollTop = 1200));
  await expect.poll(() => topLine(page)).toMatch(/^ {2}int v\d+/);
  const box = (await scroller.boundingBox())!;
  await page.mouse.click(box.x + 200, box.y + box.height - 30);
  await page.keyboard.press("Meta+w");
  await expect(page.locator(".cm-editor")).toHaveCount(0);
}

/** Delivers the folds in the task that mounts the editor, before CodeMirror measures (and scrolls). */
async function releaseFoldsOnMount(page: Page) {
  await page.evaluate(() => {
    const gate = window as Gate;
    const release = () => {
      if (!document.querySelector(".cm-editor") || !gate.__releaseFolds) return;
      gate.__releaseFolds();
      delete gate.__releaseFolds;
      delete gate.__onFolding;
      observer.disconnect();
    };
    const observer = new MutationObserver(release);
    observer.observe(document.body, { childList: true, subtree: true });
    gate.__onFolding = release;
  });
}

async function afterEarlyFolds(page: Page) {
  await expect.poll(() => page.evaluate(() => "__releaseFolds" in window)).toBe(false);
  await waitForImportFold(page);
}

test("reopening a closed tab keeps its first visible line when imports fold by default", async ({
  workbench: page,
}) => {
  await scrollAndClose(page);
  await open(page, "reopenClosedTab");
  await expect.poll(() => topLine(page)).toMatch(/^ {2}int v\d+/);
  const restored = await topLine(page);
  await releaseFolds(page);
  expect(await topLine(page)).toBe(restored);
});

test("folds that arrive before the restored scroll lands keep the restored position", async ({ workbench: page }) => {
  await scrollAndClose(page);
  await releaseFoldsOnMount(page);
  await open(page, "reopenClosedTab");
  await afterEarlyFolds(page);
  expect(await topLine(page)).toMatch(/^ {2}int v4\d/);
});

test("a navigation target stays in view when imports fold by default", async ({ workbench: page }) => {
  await open(page, { line: 180, col: 2 });
  await releaseFolds(page);
  expect(await caretOnScreen(page)).toBe(true);
});

test("navigating to a closed file shows the target, not the restored position", async ({ workbench: page }) => {
  await scrollAndClose(page);
  await releaseFoldsOnMount(page);
  await open(page, { line: 220, col: 2 });
  await afterEarlyFolds(page);
  expect(await caretOnScreen(page)).toBe(true);
});

/** Reopens the closed tab and waits until the restored scroll position has landed (folds still held). */
async function reopenRestored(page: Page) {
  await scrollAndClose(page);
  await open(page, "reopenClosedTab");
  await expect.poll(() => topLine(page)).toMatch(/^ {2}int v\d+/);
  await expect.poll(() => page.evaluate(() => typeof (window as Gate).__releaseFolds)).toBe("function");
}

test("a caret move with its own scroll wins over the restored position", async ({ workbench: page }) => {
  await reopenRestored(page);
  // Like Next Change: a selection plus a scrollIntoView effect, then the folds before the next measure.
  await page.evaluate(() => {
    const view = (document.querySelector(".cm-content") as unknown as { cmTile: { view: View } }).cmTile.view;
    const target = view.state.doc.line(230).from;
    view.dispatch({ selection: { anchor: target }, effects: view.constructor.scrollIntoView(target, { y: "center" }) });
    (window as Gate).__releaseFolds!();
    delete (window as Gate).__releaseFolds;
  });
  await waitForImportFold(page);
  expect(await caretOnScreen(page)).toBe(true);
});

test("folds that arrive while the editor is hidden keep it in the class body", async ({ workbench: page }) => {
  await reopenRestored(page);
  // A maximized tool window hides the editor's parent without unmounting the view.
  const host = page.locator(".cm-editor").first().locator("..");
  await host.evaluate((el) => ((el as HTMLElement).style.display = "none"));
  await page.evaluate(() => {
    (window as Gate).__releaseFolds!();
    delete (window as Gate).__releaseFolds;
  });
  await page.waitForTimeout(300);
  await host.evaluate((el) => ((el as HTMLElement).style.display = ""));
  await waitForImportFold(page);
  // Not back at the top of the file (a snapshot of the hidden view reads scrollTop 0).
  expect(await topLine(page)).toMatch(/^ {2}int v\d+/);
});

test("reopening with the caret far right on a long line keeps the caret in view", async ({ workbench: page }) => {
  const editor = await open(page);
  await releaseFolds(page);
  // Caret at the end of the 600-column line (no soft wrap), scrolled into view both ways.
  await page.evaluate(() => {
    const view = (document.querySelector(".cm-content") as unknown as { cmTile: { view: View } }).cmTile.view;
    const end = view.state.doc.line(95).to;
    view.dispatch({ selection: { anchor: end }, effects: view.constructor.scrollIntoView(end, { y: "center" }) });
  });
  await expect.poll(() => caretOnScreen(page)).toBe(true);
  await editor.locator(".cm-content").focus();
  await page.keyboard.press("Meta+w");
  await expect(page.locator(".cm-editor")).toHaveCount(0);
  await open(page, "reopenClosedTab");
  await releaseFolds(page);
  expect(await caretOnScreen(page)).toBe(true);
});

test("Scroll to Center right before the folds wins over the restored position", async ({ workbench: page }) => {
  const editor = await open(page);
  await releaseFolds(page);
  const scroller = editor.locator(".cm-scroller");
  await scroller.evaluate((el) => (el.scrollTop = 1200));
  await expect.poll(() => topLine(page)).toMatch(/^ {2}int v\d+/);
  const box = (await scroller.boundingBox())!;
  await page.mouse.click(box.x + 200, box.y + 60);
  // Scroll the caret out of view before closing.
  await scroller.evaluate((el) => (el.scrollTop = 3000));
  await expect.poll(() => caretOnScreen(page)).toBe(false);
  await page.keyboard.press("Meta+w");
  await expect(page.locator(".cm-editor")).toHaveCount(0);
  await open(page, "reopenClosedTab");
  await expect.poll(() => topLine(page)).toMatch(/^ {2}int v\d+/);
  await expect.poll(() => page.evaluate(() => typeof (window as Gate).__releaseFolds)).toBe("function");
  await page.evaluate(async () => {
    const { scrollToCenter } = await import(/* @vite-ignore */ ["/src/editor/core/cm/caretCommands.ts"][0]!);
    const view = (document.querySelector(".cm-content") as unknown as { cmTile: { view: View } }).cmTile.view;
    scrollToCenter(view);
    (window as Gate).__releaseFolds!();
    delete (window as Gate).__releaseFolds;
  });
  await waitForImportFold(page);
  expect(await caretOnScreen(page)).toBe(true);
});
