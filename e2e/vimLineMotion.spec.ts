import { expect, stubDesktop, test } from "./fixtures";

test("Vim j and k count Rust source lines while gj and gk follow wrapped rows", async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() =>
    localStorage.setItem("openidea.vim.v1", JSON.stringify({ enabled: true, handlers: {} })),
  );
  await page.goto("/");
  await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
  await stubDesktop(page);
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const path = "/dev/acme-api/src/main.rs";
    const longLine = '    println!("' + "word ".repeat(100) + '");';
    docBackend().files.set(
      path,
      ["fn main() {", longLine, '    println!("next");', "", '    println!("last");', "}"].join("\n"),
    );
    await editorService().openFile(path);
  });
  const editor = page.locator(".cm-editor[data-openidea-vim]").first();
  const content = editor.locator(".cm-content");
  await content.evaluate(async (el) => {
    const viewModule = "/node_modules/.vite/deps/@codemirror_view.js";
    const stateModule = "/node_modules/.vite/deps/@codemirror_state.js";
    const { EditorView } = await import(/* @vite-ignore */ viewModule);
    const { StateEffect } = await import(/* @vite-ignore */ stateModule);
    const view = EditorView.findFromDOM(el as HTMLElement)!;
    view.dispatch({
      selection: { anchor: view.state.doc.line(2).from + 4 },
      effects: StateEffect.appendConfig.of(EditorView.lineWrapping),
    });
    view.focus();
  });
  const position = () =>
    content.evaluate(async (el) => {
      const viewModule = "/node_modules/.vite/deps/@codemirror_view.js";
      const { EditorView } = await import(/* @vite-ignore */ viewModule);
      const { doc, selection } = EditorView.findFromDOM(el as HTMLElement)!.state;
      const line = doc.lineAt(selection.main.head);
      return { line: line.number, column: selection.main.head - line.from };
    });
  const press = (key: string) => page.keyboard.press(key);
  await expect.poll(position).toEqual({ line: 2, column: 4 });
  await press("g");
  await press("j");
  expect((await position()).line).toBe(2);
  expect((await position()).column).toBeGreaterThan(4);
  await press("g");
  await press("k");
  await expect.poll(position).toEqual({ line: 2, column: 4 });
  await press("j");
  await expect.poll(position).toEqual({ line: 3, column: 4 });
  await press("j");
  await expect.poll(position).toEqual({ line: 4, column: 0 });
  await press("j");
  await expect.poll(position).toEqual({ line: 5, column: 4 });
  await press("2");
  await press("k");
  await expect.poll(position).toEqual({ line: 3, column: 4 });
});
