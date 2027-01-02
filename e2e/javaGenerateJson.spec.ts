import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

for (const sample of [
  {
    language: "Java",
    file: "Service.java",
    source:
      "class Service { Missing other; void run() { Order order = new Order(); } }\nclass Order { String id; int count; }",
    expected: { id: "", count: 0 },
  },
  {
    language: "Kotlin",
    file: "Service.kt",
    source:
      "package demo\ndata class Order(val id: Long, val buyer: Buyer?)\ndata class Buyer(val name: String)\nfun read(order: demo.Order, other: Missing) {}",
    expected: { id: 0, buyer: { name: "" } },
  },
]) {
  test(`Generate JSON copies the selected ${sample.language} type without changing the editor`, async ({
    workbench: page,
  }) => {
    await stubDesktop(page);
    const { source, file } = sample;
    await page.evaluate(
      async ({ source, file }) => {
        window.__ipc.handlers.clipboard_write_text = () => null;
        window.__ipc.handlers.fs_read_text = () => null;
        window.__ipc.handlers.find_files_named = () => [];
        const backendPath = "/src/editor/core/backend.ts";
        const contributionsPath = "/src/workbench/contributions.ts";
        const { docBackend } = await import(/* @vite-ignore */ backendPath);
        const { editorService } = await import(/* @vite-ignore */ contributionsPath);
        const path = "/dev/acme-api/" + file;
        docBackend().files.set(path, source);
        await editorService().openFile(path);
      },
      { source, file },
    );
    // Wait for asynchronous action registration before opening the first Java or Kotlin context menu.
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const actions = "/src/platform/actions.ts";
          const { getAction } = await import(/* @vite-ignore */ actions);
          return getAction("java.generateJson") !== undefined;
        }),
      )
      .toBe(true);
    const editor = page.locator(".cm-editor .cm-content");
    const type = editor.getByText("Order", { exact: true }).first();
    await type.dblclick();
    await type.click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: /^Copy\s/ }).first()).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Generate JSON", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    const search = page.getByRole("dialog", { name: "Search Everywhere", exact: true });
    const generate = search.getByRole("option", { name: /Generate JSON/ });
    const findGenerate = async () => {
      await page.keyboard.press("Meta+Shift+A");
      await search.getByRole("combobox").fill("Generate JSON");
    };
    await findGenerate();
    await expect(generate).toHaveAttribute("aria-selected", "true");
    await search.getByRole("combobox").press("Enter");
    await expect.poll(() => ipcCalls(page, "clipboard_write_text")).toHaveLength(1);
    const [copy] = await ipcCalls(page, "clipboard_write_text");
    expect(copy!.text).toBe(JSON.stringify(sample.expected, null, 2));
    await expect(editor).toHaveText(source.replaceAll("\n", ""));

    const variable = editor.getByText("order", { exact: true });
    await variable.dblclick();
    await findGenerate();
    await search.getByLabel("Include disabled actions").check();
    await expect(generate.locator('[aria-disabled="true"]')).toBeVisible();
    await page.keyboard.press("Escape");
    const missing = editor.getByText("Missing", { exact: true });
    await missing.dblclick();
    await findGenerate();
    await generate.click();
    await expect(page.getByText(`Cannot find the selected ${sample.language} class`, { exact: true })).toBeVisible();
    expect(await ipcCalls(page, "clipboard_write_text")).toHaveLength(1);

    // Verify that Find Action uses the original editor selection after the popup closes.
    await editor.getByText("Order", { exact: true }).last().dblclick();
    await findGenerate();
    await expect(generate).toHaveAttribute("aria-selected", "true");
    await search.getByRole("combobox").press("Enter");
    await expect.poll(() => ipcCalls(page, "clipboard_write_text")).toHaveLength(2);
    const copies = await ipcCalls(page, "clipboard_write_text");
    expect(copies[1]!.text).toBe(copy!.text);
  });
}
