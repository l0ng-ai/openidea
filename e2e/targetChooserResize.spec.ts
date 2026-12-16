/**
 * Target choosers (Choose Implementation, Choose Declaration, etc.) resize by their edges and
 * corner, fill the new size with more rows and wider paths, and reopen at that size across reloads.
 */
import type { Page } from "@playwright/test";
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";

const IMPLS = Array.from({ length: 18 }, (_, i) => {
  const n = String(i + 1).padStart(2, "0");
  const name = `PaymentCheckoutServiceImpl${n}`;
  const path = `${ROOT}/src/main/java/com/acme/commerce/payments/checkout/service/impl/${name}.java`;
  const source = `package com.acme.commerce.payments.checkout.service.impl;\npublic class ${name} implements PaymentService {}\n`;
  return { name, path, source, line: 1, col: 13 };
});

async function setupImplementations(page: Page) {
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(async (impls) => {
    const backendModule = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    const files = docBackend().files;
    for (const item of impls) files.set(item.path, item.source);
    const locs = impls.map((item) => ({
      path: item.path,
      range: {
        start: { line: item.line, col: item.col },
        end: { line: item.line, col: item.col + item.name.length },
      },
    }));
    window.__ipc.handlers.lsp_goto_implementation = () => locs;
    window.__ipc.handlers.lsp_goto = () => locs;
    window.__ipc.handlers.fs_read_texts = ({ paths }) => (paths as string[]).map((p) => files.get(p) ?? null);
    window.__ipc.handlers.fs_read_text = ({ path }) => {
      const text = files.get(String(path));
      if (text === undefined) throw { kind: "notFound", message: `missing ${String(path)}`, detail: null };
      return text;
    };
  }, IMPLS);
  return editor;
}

/** Puts the caret on `OrderController` on line 8 so the popup opens below-start with room to grow right and down. */
async function caretOnTargetSymbol(page: Page) {
  await page.evaluate(async () => {
    const controllerModule = "/src/editor/core/controller.ts";
    const { editorController } = await import(/* @vite-ignore */ controllerModule);
    const view = editorController().activeSlot!.view!;
    const pos = view.state.doc.toString().indexOf("OrderController");
    view.dispatch({ selection: { anchor: pos } });
    view.focus();
  });
}

async function openImplementations(page: Page) {
  await page.keyboard.press("Meta+Alt+b");
  const popup = page.getByRole("dialog", { name: /^Choose Implementation of OrderController/ });
  await expect(popup.getByRole("listbox")).toBeVisible();
  await popup.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  return popup;
}

test("Choose Implementation resizes by its edges and corner, shows more rows and paths, and reopens at that size", async ({
  workbench: page,
}) => {
  await setupImplementations(page);
  await caretOnTargetSymbol(page);

  let popup = await openImplementations(page);
  const list = popup.getByRole("listbox");
  const before = (await popup.boundingBox())!;
  const listBefore = (await list.boundingBox())!;
  const pathBefore = (await popup.getByRole("option").first().locator("[title$='.java:2']").boundingBox())!;
  const visibleRowsBefore = await popup.evaluate((el) => {
    const lb = el.querySelector('[role="listbox"]')!.getBoundingClientRect();
    return [...el.querySelectorAll('[role="option"]')].filter((r) => {
      const b = r.getBoundingClientRect();
      return b.top >= lb.top - 1 && b.bottom <= lb.bottom + 1;
    }).length;
  });
  expect(before.width).toBeLessThanOrEqual(720);
  expect(visibleRowsBefore).toBe(12);

  // Corner resize: both width (beyond 720 px) and height (showing all 18 rows), keeping top-left anchored.
  const corner = (await popup.getByRole("separator", { name: "Resize" }).boundingBox())!;
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
  await page.mouse.down();
  await page.mouse.move(corner.x + corner.width / 2 + 220, corner.y + corner.height / 2 + 180, { steps: 5 });
  await page.mouse.up();

  const grown = (await popup.boundingBox())!;
  expect(grown.width).toBeGreaterThan(850);
  expect(grown.height).toBeCloseTo(before.height + 180, 0);
  expect(grown.x).toBeCloseTo(before.x, 0);
  expect(grown.y).toBeCloseTo(before.y, 0);
  expect((await list.boundingBox())!.height).toBeCloseTo(listBefore.height + 180, 0);

  const pathAfter = (await popup.getByRole("option").first().locator("[title$='.java:2']").boundingBox())!;
  expect(pathAfter.width).toBeGreaterThan(pathBefore.width + 60);

  const visibleRowsAfter = await popup.evaluate((el) => {
    const lb = el.querySelector('[role="listbox"]')!.getBoundingClientRect();
    return [...el.querySelectorAll('[role="option"]')].filter((r) => {
      const b = r.getBoundingClientRect();
      return b.top >= lb.top - 1 && b.bottom <= lb.bottom + 1;
    }).length;
  });
  expect(visibleRowsAfter).toBe(18);

  // Right edge: width only.
  await page.mouse.move(grown.x + grown.width - 2, grown.y + grown.height / 2);
  await page.mouse.down();
  await page.mouse.move(grown.x + grown.width - 62, grown.y + grown.height / 2 + 40, { steps: 5 });
  await page.mouse.up();
  const narrowed = (await popup.boundingBox())!;
  expect(narrowed.width).toBeCloseTo(grown.width - 60, 0);
  expect(narrowed.height).toBeCloseTo(grown.height, 0);

  // Bottom edge: height only.
  await page.mouse.move(narrowed.x + narrowed.width / 2, narrowed.y + narrowed.height - 2);
  await page.mouse.down();
  await page.mouse.move(narrowed.x + narrowed.width / 2 + 50, narrowed.y + narrowed.height - 42, { steps: 5 });
  await page.mouse.up();
  const shortened = (await popup.boundingBox())!;
  expect(shortened.width).toBeCloseTo(narrowed.width, 0);
  expect(shortened.height).toBeCloseTo(narrowed.height - 40, 0);

  // Close and reopen: keeps the last size, including across sibling Go to choosers.
  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  popup = await openImplementations(page);
  const reopened = (await popup.boundingBox())!;
  expect(reopened.width).toBeCloseTo(shortened.width, 0);
  expect(reopened.height).toBeCloseTo(shortened.height, 0);

  await page.keyboard.press("Escape");
  await expect(popup).toBeHidden();
  await page.keyboard.press("Meta+b");
  const declPopup = page.getByRole("dialog", { name: /^Choose Declaration of OrderController/ });
  await expect(declPopup.getByRole("listbox")).toBeVisible();
  await declPopup.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const declBox = (await declPopup.boundingBox())!;
  expect(declBox.width).toBeCloseTo(shortened.width, 0);
  expect(declBox.height).toBeCloseTo(shortened.height, 0);

  // Shrinking a viewport-shifted popup from its right/bottom corner keeps its top-left edge anchored.
  await page.keyboard.press("Escape");
  await expect(declPopup).toBeHidden();
  await page.setViewportSize({ width: 1000, height: 620 });
  const shiftedPopup = await openImplementations(page);
  const shiftedBefore = (await shiftedPopup.boundingBox())!;
  const shiftedCorner = (await shiftedPopup.getByRole("separator", { name: "Resize" }).boundingBox())!;
  await page.mouse.move(shiftedCorner.x + shiftedCorner.width / 2, shiftedCorner.y + shiftedCorner.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    shiftedCorner.x + shiftedCorner.width / 2 - 120,
    shiftedCorner.y + shiftedCorner.height / 2 - 80,
    { steps: 5 },
  );
  await page.mouse.up();
  const shiftedAfter = (await shiftedPopup.boundingBox())!;
  expect(shiftedAfter.width).toBeCloseTo(shiftedBefore.width - 120, 0);
  expect(shiftedAfter.height).toBeCloseTo(shiftedBefore.height - 80, 0);
  expect(shiftedAfter.x).toBeCloseTo(shiftedBefore.x, 0);
  expect(shiftedAfter.y).toBeCloseTo(shiftedBefore.y, 0);

  // An oversized saved size (e.g. from a larger monitor) clamps within a smaller window.
  await page.keyboard.press("Escape");
  await expect(shiftedPopup).toBeHidden();
  await page.setViewportSize({ width: 760, height: 420 });
  await page.evaluate(() => {
    localStorage.setItem("openidea.lsp.targetPopupSize", JSON.stringify({ w: 1600, h: 1200 }));
  });
  const clampedPopup = await openImplementations(page);
  await expect(clampedPopup).toHaveAttribute("data-resized", "");
  await expect(clampedPopup).toBeInViewport({ ratio: 1 });
  const clamped = (await clampedPopup.boundingBox())!;
  expect(clamped.width).toBeCloseTo(760 - 12, 0);
  expect(clamped.height).toBeCloseTo(420 - 12, 0);
});

test("Choose Implementation remembers its resized size across a reload", async ({ workbench: page }) => {
  await setupImplementations(page);
  await caretOnTargetSymbol(page);

  const popup = await openImplementations(page);
  const before = (await popup.boundingBox())!;
  const corner = (await popup.getByRole("separator", { name: "Resize" }).boundingBox())!;
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
  await page.mouse.down();
  await page.mouse.move(corner.x + corner.width / 2 + 160, corner.y + corner.height / 2 + 120, { steps: 5 });
  await page.mouse.up();
  const resized = (await popup.boundingBox())!;
  expect(resized.width).toBeCloseTo(before.width + 160, 0);
  expect(resized.height).toBeCloseTo(before.height + 120, 0);

  await page.reload();
  await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
  await expect(page.getByRole("treeitem", { name: /acme-api/ })).toBeVisible();
  await expect(page.locator("#splash")).toHaveCount(0);
  await setupImplementations(page);
  await caretOnTargetSymbol(page);

  const restored = (await (await openImplementations(page)).boundingBox())!;
  expect(restored.width).toBeCloseTo(resized.width, 0);
  expect(restored.height).toBeCloseTo(resized.height, 0);
});
