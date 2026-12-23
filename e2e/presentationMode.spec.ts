import type { Page } from "@playwright/test";
import { expect, stubDesktop, test } from "./fixtures";

async function openFile(page: Page, lines: number) {
  await stubDesktop(page);
  await page.evaluate(async (lines) => {
    // The desktop window's full-screen state, as the backend reports it.
    let fullscreen = false;
    window.__ipc.handlers.window_is_fullscreen = () => fullscreen;
    window.__ipc.handlers.window_toggle_fullscreen = () => (fullscreen = !fullscreen);
    const { docBackend } = await import(/* @vite-ignore */ "/src/editor/core/backend.ts" as string);
    const { editorService } = await import(/* @vite-ignore */ "/src/workbench/contributions.ts" as string);
    const path = "/dev/acme-api/ledger.ts";
    const text = Array.from({ length: lines }, (_, i) => `export const entry${i + 1} = ${i + 1};`).join("\n");
    docBackend().files.set(path, text);
    for (let i = 0; i < 100; i++) {
      try {
        await editorService().openFile(path);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }, lines);
  await expect(page.locator(".cm-line", { hasText: "entry1 " }).first()).toBeVisible();
}

const run = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const { executeAction } = await import(/* @vite-ignore */ "/src/platform/actions.ts" as string);
    await executeAction(id);
  }, id);

/** The drawn font and line, and the line height CodeMirror lays the document out with. */
const measure = (page: Page) =>
  page.evaluate(async () => {
    const { useEditorRegistry } = await import(/* @vite-ignore */ "/src/editor/api.ts" as string);
    const view = useEditorRegistry.getState().active.view;
    const line = getComputedStyle(view.dom.querySelector(".cm-line"));
    return {
      font: line.fontSize,
      line: line.lineHeight,
      laidOut: Math.round(view.defaultLineHeight),
      fullscreen: window.__ipc.handlers.window_is_fullscreen?.({}),
    };
  });

// From Zen Mode neither the pane nor a file shorter than it changes its box when the font does.
for (const [from, lines] of [
  ["the normal layout", 200],
  ["Zen Mode", 3],
] as const)
  test(`Presentation Mode enlarges the editor and hides the rest, from ${from}`, async ({ workbench: page }) => {
    await openFile(page, lines);
    if (from === "Zen Mode") await run(page, "view.toggleZenMode");
    const before = await measure(page);
    expect(before.font).not.toBe("24px");
    const statusBar = page.locator('footer[aria-label="Status bar"]');
    const stripes = page.locator("[data-stripe-button]");
    const tab = page.getByRole("tab", { name: "ledger.ts" });

    await run(page, "view.togglePresentationMode");
    await expect.poll(() => measure(page)).toMatchObject({ font: "24px", fullscreen: true });
    const laidOutAsDrawn = async () => {
      const { line, laidOut } = await measure(page);
      return line === `${laidOut}px`;
    };
    await expect.poll(laidOutAsDrawn).toBe(true);
    await expect(page.locator("header[data-titlebar=compact]")).toBeVisible();
    await expect(statusBar).toHaveCount(0);
    await expect(stripes).toHaveCount(0);
    if (from !== "Zen Mode") {
      await expect(tab).toBeVisible();
      await expect(page.locator(".cm-lineNumbers").first()).toBeVisible();
    }

    await run(page, "view.togglePresentationMode");
    await expect.poll(() => measure(page)).toEqual(before);
    if (from !== "Zen Mode") {
      await expect(statusBar).toBeVisible();
      await expect(stripes.first()).toBeVisible();
    }
  });
