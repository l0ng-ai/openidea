import { expect, stubDesktop, test } from "./fixtures";

test("Alt+Enter adds a key to a translation that lacks it and selects the value", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const { docBackend } = await import(backendPath);
    const { files } = docBackend();
    files.set("/dev/acme-api/i18n/messages.properties", "bye=Goodbye\nhello=Hello\n");
    files.set("/dev/acme-api/i18n/messages_de.properties", "bye=Tschüss\n");
    files.set("/dev/acme-api/i18n/messages_fr.properties", "bye=Au revoir\n");
  });
  await stubDesktop(page);
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const { files } = docBackend();
    const { handlers } = window.__ipc;
    const directory = "/dev/acme-api/i18n";
    handlers.lsp_code_actions = () => [];
    handlers.fs_read_dir = () =>
      ["messages.properties", "messages_de.properties", "messages_fr.properties"].map((name) => ({
        name,
        path: `${directory}/${name}`,
        kind: "file",
      }));
    handlers.fs_read_texts = ({ paths }) => (paths as string[]).map((path) => files.get(path) ?? null);
    handlers.doc_open = ({ path }) => ({ id: 900, path, text: files.get(path as string), version: 1, readOnly: false });
    handlers.doc_close = () => null;
    handlers.apply_workspace_edit = ({ edit }) => {
      const [file] = (edit as { files: { path: string; edits: { new_text: string }[] }[] }).files;
      // The only edit of this test appends after the last entry.
      files.set(file!.path, files.get(file!.path)!.trimEnd() + file!.edits[0]!.new_text + "\n");
      return null;
    };
    await editorService().openFile(`${directory}/messages.properties`, { selection: { line: 1, col: 2 }, focus: true });
  });
  const editor = page.locator(".cm-content:visible");
  await expect(editor.locator(".cm-lintRange-warning")).toHaveText("hello");
  await expect(editor).toBeFocused();
  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Add missing translation" }).click();
  const dialog = page.getByRole("dialog", { name: "Add Missing Translation" });
  await expect(dialog).toContainText("messages_de.properties");
  await dialog.getByText("messages_fr.properties").click();
  await expect(editor.locator(".cm-line")).toHaveText(["bye=Au revoir", "hello=Hello", ""]);
  await expect(editor).toBeFocused();
  await page.keyboard.type("Bonjour");
  await expect(editor.locator(".cm-line")).toHaveText(["bye=Au revoir", "hello=Bonjour", ""]);
});
