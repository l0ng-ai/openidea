import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("Generate JSON copies the selected Java type without changing the editor", async ({ workbench: page }) => {
  await stubDesktop(page);
  const source =
    "class Service { Missing other; void run() { Order order = new Order(); } }\nclass Order { String id; int count; }";
  await page.evaluate(async (source) => {
    window.__ipc.handlers.clipboard_write_text = () => null;
    window.__ipc.handlers.fs_read_text = () => null;
    window.__ipc.handlers.find_files_named = () => [];
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    const path = "/dev/acme-api/Service.java";
    docBackend().files.set(path, source);
    await editorService().openFile(path);
  }, source);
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
  expect(copy!.text).toBe(JSON.stringify({ id: "", count: 0 }, null, 2));
  await expect(editor).toHaveText(source.replace("\n", ""));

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
  await expect(page.getByText("Cannot find the selected Java class", { exact: true })).toBeVisible();
  expect(await ipcCalls(page, "clipboard_write_text")).toHaveLength(1);
});
