import { expect, test } from "@playwright/test";

for (const theme of ["light", "dark"] as const) {
  test(`deferred documentation stays in the mouse hover (${theme})`, async ({ page }, info) => {
    await page.setViewportSize({ width: 750, height: 450 });
    await page.goto("/");
    await page.evaluate(async (color) => {
      const { EditorView, activateHover } = await import("/node_modules/.vite/deps/@codemirror_view.js" as string);
      const { EditorState } = await import("/node_modules/.vite/deps/@codemirror_state.js" as string);
      const { lspTheme } = await import("/src/editor/lsp/theme.ts" as string);
      const { hoverExtension } = await import("/src/editor/lsp/hover.ts" as string);
      const { lspDoc } = await import("/src/editor/lsp/lsp.ts" as string);
      const { setInvokeRoute } = await import("/src/platform/tauriCore.ts" as string);
      const source = { kind: "markdown", value: "Creates a widget for the current configuration." };
      let finish!: (markdown: string[]) => void;
      const pending = new Promise<string[]>((resolve) => {
        finish = resolve;
      });
      setInvokeRoute((cmd: string) => {
        if (cmd === "lsp_mouse_hover") return Promise.resolve([{ contents: source, range: null }, [1, source]]);
        if (cmd === "lsp_hover_append") return pending;
        return null;
      });
      document.documentElement.dataset.theme = color;
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;inset:0;z-index:99999;padding:50px;background:var(--bg-elev)";
      document.body.append(host);
      window.addEventListener("resolve-hover-fixture", () => finish(["为当前配置创建一个组件。"]), { once: true });
      const view = new EditorView({
        state: EditorState.create({
          doc: "WidgetFactory factory;",
          extensions: [
            lspTheme,
            hoverExtension(),
            lspDoc.of({ doc: 42, path: "/fixture/Demo.java", language: "java", uiMode: "Java", readOnly: true }),
          ],
        }),
        parent: host,
      });
      activateHover(view, 3, 1);
    }, theme);

    const hover = page.locator(".cm-lsp-hover-doc");
    await expect(hover).toContainText("Creates a widget for the current configuration.");
    await expect(hover.locator(".cm-lsp-hover-append")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("01-original.png"), animations: "disabled" });
    await page.evaluate(() => window.dispatchEvent(new Event("resolve-hover-fixture")));
    await expect(hover.locator(".cm-lsp-hover-append")).toHaveText("为当前配置创建一个组件。");
    await expect(hover).toContainText("Creates a widget for the current configuration.");
    await page.screenshot({ path: info.outputPath("02-appended.png"), animations: "disabled" });
  });
}
