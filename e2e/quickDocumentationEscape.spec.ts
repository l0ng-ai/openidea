import type { Locator, Page } from "@playwright/test";
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

async function openEditor(page: Page, vim = true) {
  if (vim) {
    await page.addInitScript(() =>
      localStorage.setItem("openidea.vim.v1", JSON.stringify({ enabled: true, handlers: {} })),
    );
  }
  await page.goto("/");
  await expect(page.locator("#splash")).toHaveCount(0);
  const editor = await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_hover = () => ({
      contents: { kind: "markdown", value: "**OrderController** handles order requests." },
      range: null,
    });
  });
  const content = editor.locator(".cm-content");
  const popup = page.getByRole("dialog", { name: "Documentation", exact: true });
  await editor.locator(".cm-line", { hasText: "class OrderController" }).click({ position: { x: 80, y: 8 } });
  if (vim) await expect(editor).toHaveAttribute("data-vim-mode", "normal");
  await page.mouse.move(5, 5);
  return { editor, content, popup };
}

async function requestDocumentation(page: Page) {
  const hover = await page.evaluateHandle(() => {
    const requested = Promise.withResolvers<void>();
    const response = Promise.withResolvers<void>();
    const answer = window.__ipc.handlers.lsp_hover!;
    window.__ipc.handlers.lsp_hover = async (args) => {
      requested.resolve();
      await response.promise;
      return answer(args);
    };
    return { requested: requested.promise, finish: response.resolve };
  });
  await page.keyboard.press("F1");
  await hover.evaluate((h) => h.requested);
  return () => hover.evaluate((h) => h.finish());
}

function selection(content: Locator) {
  return content.evaluate(async (el) => {
    const viewModule = "/node_modules/.vite/deps/@codemirror_view.js";
    const { EditorView } = await import(/* @vite-ignore */ viewModule);
    const { head, empty } = EditorView.findFromDOM(el).state.selection.main;
    return { head, empty };
  });
}

for (const mode of ["normal", "insert", "visual", "off"]) {
  const vim = mode !== "off";
  test(`Escape closes Quick Documentation with editor focus (Vim ${mode})`, async ({ page }) => {
    const { editor, content, popup } = await openEditor(page, vim);
    if (mode === "normal") {
      await page.keyboard.press(":");
      await page.keyboard.type("action code.quickDocumentation");
      await page.keyboard.press("Enter");
    } else {
      if (mode === "insert") await page.keyboard.press("i");
      if (mode === "visual") await page.keyboard.press("v");
      if (vim) await expect(editor).toHaveAttribute("data-vim-mode", mode);
      await page.keyboard.press("F1");
    }
    await expect(popup).toContainText("OrderController");
    await expect(content).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    await expect(content).toBeFocused();
    if (vim) await expect(editor).toHaveAttribute("data-vim-mode", "normal");
    if (mode === "normal") {
      await page.keyboard.press("i");
      await expect(editor).toHaveAttribute("data-vim-mode", "insert");
      await page.keyboard.press("Escape");
      await expect(editor).toHaveAttribute("data-vim-mode", "normal");
    }
  });
}

for (const mode of ["insert", "visual"]) {
  test(`Escape after Quick Documentation opens with Project focused (Vim ${mode})`, async ({ page }) => {
    const { editor, content, popup } = await openEditor(page);
    const { head } = await selection(content);
    await page.keyboard.press(mode === "insert" ? "i" : "v");
    const finish = await requestDocumentation(page);
    await page.keyboard.press("Meta+1");
    const tree = page.getByRole("tree", { name: "Project" });
    await expect(tree).toBeFocused();
    await finish();
    await expect(popup).toBeVisible();
    await expect(tree).toBeFocused();
    await page.keyboard.press("Meta+1");
    await expect(content).toBeFocused();
    await expect(editor).toHaveAttribute("data-vim-mode", mode);
    await expect(popup).toBeVisible();
    expect((await selection(content)).empty).toBe(mode === "insert");
    await page.keyboard.press("Escape");
    await expect(editor).toHaveAttribute("data-vim-mode", "normal");
    await expect(content).toBeFocused();
    await expect(popup).toBeHidden();
    const caret = mode === "insert" ? head - 1 : head;
    expect(await selection(content)).toEqual({ head: caret, empty: true });
    await page.keyboard.press("h");
    expect(await selection(content)).toEqual({ head: caret - 1, empty: true });
  });
}

for (const timing of ["during hover", "after opening"]) {
  test(`Escape closes Quick Documentation after switching splits ${timing}`, async ({ page }) => {
    const { popup } = await openEditor(page);
    await page.keyboard.press(":");
    await page.keyboard.type("vsp");
    await page.keyboard.press("Enter");
    const editors = page.locator(".cm-editor[data-openidea-vim]");
    await expect(editors).toHaveCount(2);
    const left = editors.first().locator(".cm-content");
    const right = editors.last().locator(".cm-content");
    await expect(right).toBeFocused();
    const finish = await requestDocumentation(page);
    if (timing === "after opening") {
      await finish();
      await expect(popup).toBeVisible();
    }
    await page.keyboard.press("Control+w");
    await page.keyboard.press("h");
    await expect(left).toBeFocused();
    if (timing === "during hover") {
      await finish();
      await expect(popup).toBeVisible();
      await page.keyboard.press("Control+w");
      await page.keyboard.press("l");
    }
    const editor = timing === "during hover" ? editors.last() : editors.first();
    const content = editor.locator(".cm-content");
    await expect(content).toBeFocused();
    await page.keyboard.press("i");
    await expect(editor).toHaveAttribute("data-vim-mode", "insert");
    await expect(popup).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(editor).toHaveAttribute("data-vim-mode", "normal");
    await expect(content).toBeFocused();
    await expect(popup).toBeHidden();
  });
}
