import type { Page } from "@playwright/test";
import { expect, openFromTree, test } from "./fixtures";

async function openSmartKeys(page: Page) {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("textbox", { name: "Search settings" }).fill("Smart Keys");
  await dialog.getByRole("treeitem", { name: "Smart Keys", exact: true }).click();
  return dialog;
}

test("backspace and paste controls align below Enter options in Smart Keys", async ({ workbench: page }) => {
  const dialog = await openSmartKeys(page);
  const enter = dialog.getByRole("region", { name: "Enter", exact: true });
  const unindent = dialog.getByRole("button", { name: /^Unindent(?: on Backspace)?$/ });
  const paste = dialog.getByRole("button", { name: "Reformat on paste", exact: true });
  const escape = dialog.getByRole("checkbox", { name: "Escape text on paste in string literals", exact: true });

  for (const width of [1120, 520]) {
    await page.setViewportSize({ width, height: 760 });
    // The page scrolls once its options outgrow the dialog; the controls must be whole once in view.
    await paste.scrollIntoViewIfNeeded();
    await expect(unindent).toBeInViewport({ ratio: 0.98 });
    await expect(paste).toBeInViewport({ ratio: 0.98 });
    const enterBox = (await enter.boundingBox())!;
    const unindentBox = (await unindent.boundingBox())!;
    const pasteBox = (await paste.boundingBox())!;
    expect(unindentBox.y).toBeGreaterThan(enterBox.y + enterBox.height);
    expect(pasteBox.y).toBeGreaterThanOrEqual(unindentBox.y + unindentBox.height);
    expect(Math.abs(pasteBox.x - unindentBox.x)).toBeLessThan(1);
    expect((await escape.boundingBox())!.y).toBeGreaterThanOrEqual(pasteBox.y + pasteBox.height);
  }

  await paste.click();
  await expect(page.getByRole("option", { name: "Indent Each Line", exact: true })).toBeInViewport();
});

test("Smart Keys keeps backspace and paste preferences independent across Apply and Cancel", async ({
  workbench: page,
}) => {
  const setOption = async (label: string, option: string) => {
    await page
      .getByRole("dialog", { name: "Settings", exact: true })
      .getByRole("button", { name: label, exact: true })
      .click();
    await page.getByRole("option", { name: option, exact: true }).click();
  };

  const dialog = await openSmartKeys(page);
  await setOption("Unindent on Backspace", "To nearest indent position");
  await setOption("Reformat on paste", "Indent Block");
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

  const reopened = await openSmartKeys(page);
  await expect(reopened.getByRole("button", { name: "Unindent on Backspace", exact: true })).toHaveText(
    "To nearest indent position",
  );
  await expect(reopened.getByRole("button", { name: "Reformat on paste", exact: true })).toHaveText("Indent Block");
  await setOption("Reformat on paste", "None");
  await reopened.getByRole("button", { name: "Cancel", exact: true }).click();

  const final = await openSmartKeys(page);
  await expect(final.getByRole("button", { name: "Unindent on Backspace", exact: true })).toHaveText(
    "To nearest indent position",
  );
  await expect(final.getByRole("button", { name: "Reformat on paste", exact: true })).toHaveText("Indent Block");
});

test("typing '#' in a Ruby string starts an interpolation once its option is on", async ({ workbench: page }) => {
  const path = "/dev/acme-api/lib/greeting.rb";
  const text = 'greeting = "Hello, "\n';
  await page.evaluate(
    async ({ path, text }) => {
      const backend = "/src/editor/core/backend.ts";
      (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
      const contributions = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ contributions);
      await editorService().openFile(path, { selection: { line: 0, col: text.lastIndexOf('"') }, focus: true });
    },
    { path, text },
  );
  const editor = page.locator(".cm-content");
  const line = editor.locator(".cm-line").first();
  await expect(editor).toBeFocused();
  await page.keyboard.type("#1 ");
  await expect(line).toHaveText('greeting = "Hello, #1 "');

  const dialog = await openSmartKeys(page);
  const toggle = dialog.getByRole("checkbox", { name: "Start Ruby interpolation in strings on '#'" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();

  await expect(editor).toBeFocused();
  await page.keyboard.type("#name}!");
  await expect(line).toHaveText('greeting = "Hello, #1 #{name}!"');
});

test("retyping '}' re-indents its multi-line block and respects Smart Keys option", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");

  const setEditorDoc = async (text: string) =>
    page.evaluate(async (doc) => {
      const path = "/src/editor/core/controller.ts";
      const ctrl = await import(/* @vite-ignore */ path);
      const active = ctrl.useEditorStatus.getState().status!.path;
      const view = ctrl.editorController().manager.get(active)!.primarySlot()!.view!;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: doc }, selection: { anchor: 0 } });
      view.dispatch({ selection: { anchor: doc.length } });
      view.focus();
    }, text);

  const readEditorDoc = async () =>
    page.evaluate(async () => {
      const path = "/src/editor/core/controller.ts";
      const ctrl = await import(/* @vite-ignore */ path);
      const active = ctrl.useEditorStatus.getState().status!.path;
      return ctrl.editorController().manager.get(active)!.primarySlot()!.view!.state.doc.toString();
    });

  await setEditorDoc("if (ok) {\ndoIt()\n");
  await page.keyboard.type("}");
  await expect.poll(readEditorDoc).toBe("if (ok) {\n    doIt()\n}");

  // Single undo step reverts both the typed '}' and the block re-indentation.
  await page.keyboard.press("Meta+z");
  await expect.poll(readEditorDoc).toBe("if (ok) {\ndoIt()\n");

  // Disable Smart Keys › Reformat block on typing '}' and verify typing '}' leaves the body untouched.
  const dialog = await openSmartKeys(page);
  const toggle = dialog.getByRole("checkbox", { name: "Reformat block on typing '}'", exact: true });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();

  await setEditorDoc("if (ok) {\ndoIt()\n");
  await page.keyboard.type("}");
  await expect.poll(readEditorDoc).toBe("if (ok) {\ndoIt()\n}");
  await expect(editor.locator(".cm-content")).toBeVisible();
});

test("a JSON file gets the missing comma on Enter and quotes around a typed name", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    docBackend().files.set("/dev/acme-api/app.json", '{\n  "name": "acme"\n}\n');
    await editorService().openFile("/dev/acme-api/app.json");
  });
  const editor = page.locator('.cm-editor[data-language="JSON"]');
  const lines = editor.locator(".cm-line");
  await lines.nth(1).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("port: 80");
  await expect(lines).toHaveText(["{", '  "name": "acme",', '  "port": 80', "}", ""]);
});

test("typing '${' turns a JavaScript string into a template string and respects its option", async ({
  workbench: page,
}) => {
  const path = "/dev/acme-api/src/greeting.ts";
  const text = 'const greeting = "Hello, ";\n';
  await page.evaluate(
    async ({ path, text }) => {
      const backend = "/src/editor/core/backend.ts";
      (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      await (
        await import(/* @vite-ignore */ service)
      )
        .editorService()
        .openFile(path, { selection: { line: 0, col: text.indexOf('";') }, focus: true });
    },
    { path, text },
  );
  const editor = page.locator(".cm-content");
  const line = editor.locator(".cm-line").first();
  await expect(editor).toBeFocused();

  await page.keyboard.type("${name}!");
  await expect(line).toHaveText("const greeting = `Hello, ${name}!`;");

  const dialog = await openSmartKeys(page);
  const toggle = dialog.getByRole("checkbox", { name: /^Automatically replace string literal with template string/ });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();

  await editor.click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.type('x = "${');
  await expect(line).toHaveText('x = "${}"');
});

test("End on a blank line goes to the indent position once Smart Keys has it on", async ({ workbench: page }) => {
  await openFromTree(page, "build.gradle.kts");
  // The caret starts on the blank line of `if (ok) {`; returns the text with `|` at the caret.
  const pressEnd = async () => {
    const editorState = (doc: string | null) =>
      page.evaluate(async (doc) => {
        const path = "/src/editor/core/controller.ts";
        const ctrl = await import(/* @vite-ignore */ path);
        const active = ctrl.useEditorStatus.getState().status!.path;
        const view = ctrl.editorController().manager.get(active)!.primarySlot()!.view!;
        if (doc !== null) {
          const changes = { from: 0, to: view.state.doc.length, insert: doc };
          view.dispatch({ changes, selection: { anchor: doc.indexOf("\n") + 1 } });
          view.focus();
        }
        const { head } = view.state.selection.main;
        return `${view.state.sliceDoc(0, head)}|${view.state.sliceDoc(head)}`;
      }, doc);
    await editorState("if (ok) {\n\n}");
    await page.keyboard.press("End");
    return editorState(null);
  };
  expect(await pressEnd()).toBe("if (ok) {\n|\n}");

  const dialog = await openSmartKeys(page);
  const toggle = dialog.getByRole("checkbox", {
    name: "End on blank line moves caret to indent position",
    exact: true,
  });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(await pressEnd()).toBe("if (ok) {\n    |\n}");
});

test("a key sequence pasted into a YAML file becomes nested keys", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    docBackend().files.set("/dev/acme-api/application.yml", "server:\n  port: 80\n\napp:\n  name: acme\n");
    await editorService().openFile("/dev/acme-api/application.yml");
  });
  const editor = page.locator('.cm-editor[data-language="YAML"]');
  const lines = editor.locator(".cm-line");
  await lines.nth(2).click();
  await editor.locator(".cm-content").evaluate((content) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "server.ssl.enabled");
    content.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await page.keyboard.type(" true");
  await expect(lines).toHaveText([
    "server:",
    "  port: 80",
    "  ssl:",
    "    enabled: true",
    "",
    "app:",
    "  name: acme",
    "",
  ]);
});
