import { expect, openFromTree, test } from "./fixtures";

for (const theme of ["light", "dark"] as const) {
  test(`inline review comments show their caret and selection in ${theme} mode`, async ({ workbench: page }) => {
    const editor = await openFromTree(page, "build.gradle.kts");
    const code = editor.locator(":scope > .cm-scroller > .cm-content");
    const colors = await code.evaluate(async (content, theme) => {
      const themePath = "/src/workbench/theme.ts";
      (await import(themePath)).previewTheme(theme);
      const fixture = "/e2e/inlineReviewComment.fixture.tsx";
      (await import(fixture)).openReviewComment(content);
      const probe = document.createElement("span");
      probe.style.cssText = "caret-color:var(--caret); background:var(--bg-editor-selection)";
      content.parentElement!.append(probe);
      const style = getComputedStyle(probe);
      const colors = { caret: style.caretColor, selection: style.backgroundColor };
      probe.remove();
      return colors;
    }, theme);
    const comment = editor.getByRole("textbox", { name: "Add Review Comment" });
    await expect(comment).toBeFocused();
    await comment.pressSequentially("Check rounding");
    const line = comment.locator(".cm-line");
    await expect(line).toHaveCSS("caret-color", colors.caret);
    await comment.press("Shift+ArrowLeft");
    await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("g");
    expect(await line.evaluate((el) => getComputedStyle(el, "::selection").backgroundColor)).toBe(colors.selection);

    await code.focus();
    await expect(code.locator(":scope > .cm-line").first()).toHaveCSS("caret-color", "rgba(0, 0, 0, 0)");
    await expect(editor.locator(":scope > .cm-scroller > .cm-cursorLayer .cm-cursor-primary")).toBeVisible();
    await code.press("Home");
    await code.press("Shift+ArrowRight");
    const selectedCode = editor.locator(":scope > .cm-scroller > .cm-openidea-selectionLayer .cm-selectionBackground");
    await expect(selectedCode.first()).toBeVisible();

    await page.evaluate(async () => {
      const path = "/src/features/vim/settings.ts";
      (await import(path)).setVimEnabled(true);
    });
    await comment.focus();
    const commentEditor = editor.locator(".cm-lineInlay .cm-editor");
    await expect(commentEditor).toHaveAttribute("data-vim-mode", "normal");
    await expect(line).toHaveCSS("caret-color", "rgba(0, 0, 0, 0)");
    await expect(commentEditor.locator(".cm-fat-cursor").first()).toHaveCSS("background-color", colors.caret);
    await comment.press("i");
    await expect(commentEditor).toHaveAttribute("data-vim-mode", "insert");
    await expect(line).toHaveCSS("caret-color", colors.caret);
  });
}
