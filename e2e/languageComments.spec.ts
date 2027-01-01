import { expect, stubDesktop, test } from "./fixtures";

test("a language= comment highlights the next string as that language", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    docBackend().files.set(
      "/dev/acme-api/src/main/java/acme/OrderDao.java",
      [
        "package acme;",
        "",
        "class OrderDao {",
        "  // language=SQL",
        '  static final String FIND = "SELECT id, total FROM orders WHERE customer_id = ?";',
        "",
        '  static final String PLAIN = "SELECT stays a string";',
        "",
        "  String payload() {",
        "    // language=JSON",
        '    return """',
        '        {"status": "PAID", "items": 3}',
        '        """;',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    await editorService().openFile("/dev/acme-api/src/main/java/acme/OrderDao.java");
  });
  const content = page.locator('.cm-editor[data-language="Java"] .cm-content');
  await expect(content).toBeVisible();
  // Each word of the embedded language is a token of its own; a string without the comment stays one.
  await expect(content.locator("span").filter({ hasText: /^SELECT$/ })).toBeVisible();
  await expect(content.locator("span").filter({ hasText: /^WHERE$/ })).toBeVisible();
  await expect(content.locator("span").filter({ hasText: /^3$/ })).toBeVisible();
  await expect(content.locator("span").filter({ hasText: /^"SELECT stays a string"$/ })).toBeVisible();

  // The id completes after `language=`.
  await content.evaluate((element) => {
    const view = (element as HTMLElement & { cmTile: { view: import("@codemirror/view").EditorView } }).cmTile.view;
    const at = view.state.doc.toString().indexOf("  static final String PLAIN");
    view.dispatch({ changes: { from: at, insert: "  // language=Po\n" }, selection: { anchor: at + 16 } });
    view.focus();
  });
  await page.keyboard.press("Control+Space");
  await expect(page.locator(".cm-tooltip-autocomplete")).toContainText("PostgreSQL");
});

test("a # language= comment highlights the next string in Python and follows edits", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    docBackend().files.set(
      "/dev/acme-api/orders.py",
      ["# language=sql", 'FIND = "SELECT id, total FROM orders"', "", 'PLAIN = "SELECT stays a string"', ""].join("\n"),
    );
    await editorService().openFile("/dev/acme-api/orders.py");
  });
  const content = page.locator('.cm-editor[data-language="Python"] .cm-content');
  await expect(content).toBeVisible();
  await expect(content.locator("span").filter({ hasText: /^SELECT$/ })).toBeVisible();
  await expect(content.locator("span").filter({ hasText: /^"SELECT stays a string"$/ })).toBeVisible();

  // Deleting the comment turns the string back into one token.
  await content.evaluate((element) => {
    const view = (element as HTMLElement & { cmTile: { view: import("@codemirror/view").EditorView } }).cmTile.view;
    view.dispatch({ changes: { from: 0, to: "# language=sql\n".length } });
  });
  await expect(content.locator("span").filter({ hasText: /^SELECT$/ })).toHaveCount(0);
  await expect(content.locator("span").filter({ hasText: /^"SELECT id, total FROM orders"$/ })).toBeVisible();
});

test("Inject language writes the comment for a picked language, and Uninject language removes it", async ({
  workbench: page,
}) => {
  const path = "/dev/acme-api/src/main/java/acme/Totals.java";
  const line = '  String find = "SELECT id FROM orders";';
  await page.evaluate(
    async ([path, line]) => {
      const backend = "/src/editor/core/backend.ts";
      (await import(/* @vite-ignore */ backend))
        .docBackend()
        .files.set(path, ["class Totals {", line, "}", ""].join("\n"));
      const service = "/src/workbench/contributions.ts";
      await (
        await import(/* @vite-ignore */ service)
      )
        .editorService()
        .openFile(path, { selection: { line: 1, col: line!.indexOf("SELECT") + 2 }, focus: true });
    },
    [path, line],
  );
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator('.cm-editor[data-language="Java"] .cm-content');
  const lines = editor.locator(".cm-line");
  const keyword = editor.locator("span").filter({ hasText: /^SELECT$/ });
  await expect(editor).toBeFocused();
  await expect(keyword).toHaveCount(0);

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Inject language…" }).click();
  await expect(page.getByRole("option", { name: "JSON", exact: true })).toBeVisible();
  await page.keyboard.type("postg");
  await expect(page.getByRole("option")).toHaveText(["PostgreSQL"]);
  await page.keyboard.press("Enter");
  await expect(lines.nth(1)).toHaveText("  // language=PostgreSQL");
  await expect(keyword).toBeVisible();
  await expect(editor).toBeFocused();

  await page.keyboard.press("Alt+Enter");
  await page.getByRole("option", { name: "Uninject language" }).click();
  await expect(lines.nth(1)).toHaveText(line);
  await expect(keyword).toHaveCount(0);
  await expect(editor).toBeFocused();
});
