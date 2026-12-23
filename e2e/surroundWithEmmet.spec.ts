import type { EditorView } from "@codemirror/view";
import { expect, openFromTree, test } from "./fixtures";

test("Surround with Live Template › Emmet turns the selected lines into a list", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "App.tsx");
  const content = editor.locator(".cm-content");
  const doc = "const menu = (\n  <nav>\n    Home\n    About\n  </nav>\n);\n";
  await content.evaluate((node, insert) => {
    const view = (node as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert },
      selection: { anchor: insert.indexOf("    Home"), head: insert.indexOf("  </nav>") },
    });
    view.focus();
  }, doc);
  await page.evaluate(async () => {
    const module = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ module);
    await executeAction("code.surroundWithLiveTemplate");
  });
  const popup = page.getByRole("dialog", { name: "Surround with Live Template", exact: true });
  await expect(popup.getByRole("option", { name: "Emmet" })).toBeVisible();
  await page.keyboard.press("e");

  const dialog = page.getByRole("dialog", { name: "Surround with Emmet", exact: true });
  const field = dialog.getByRole("textbox");
  const ok = dialog.getByRole("button", { name: "OK" });
  await expect(field).toBeFocused();
  await expect(ok).toBeDisabled();
  await page.keyboard.type("ul>li)");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(ok).toBeDisabled();
  await page.keyboard.press("Backspace");
  await page.keyboard.type(".item*");
  await expect(field).not.toHaveAttribute("aria-invalid");
  await page.keyboard.press("Enter");

  await expect(dialog).toBeHidden();
  await expect(content).toBeFocused();
  const text = () =>
    content.evaluate((node) =>
      (node as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view.state.doc.toString(),
    );
  expect(await text()).toBe(
    'const menu = (\n  <nav>\n    <ul>\n      <li className="item">Home</li>\n      <li className="item">About</li>\n    </ul>\n  </nav>\n);\n',
  );
  await page.keyboard.press("ControlOrMeta+z");
  expect(await text()).toBe(doc);
});
