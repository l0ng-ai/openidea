import { expect, stubDesktop, test } from "./fixtures";

const FILE = "/dev/acme-api/main.go";
const TEXT = 'package main\n\nfunc main() {\n\tprintln("hi")\n}\n\n// not selected\n';

test("Open In › Go Playground asks, uploads the selected code and links to it", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ file, text }) => {
      window.__ipc.handlers.go_playground_share = () => "https://go.dev/play/p/abc";
      const backendModule = "/src/editor/core/backend.ts";
      const servicesModule = "/src/workbench/contributions.ts";
      const [{ docBackend }, { editorService }] = await Promise.all([
        import(/* @vite-ignore */ backendModule),
        import(/* @vite-ignore */ servicesModule),
      ]);
      docBackend().files.set(file, text);
      await editorService().openFile(file);
    },
    { file: FILE, text: TEXT },
  );
  await expect(page.locator(".cm-content")).toContainText("not selected");
  const point = await page.evaluate(async (end) => {
    const editorModule = "/src/editor/api.ts";
    const { view } = (await import(/* @vite-ignore */ editorModule)).activeEditor();
    view.dispatch({ selection: { anchor: 0, head: end } });
    view.focus();
    const rect = view.coordsAtPos(2);
    return { x: rect.left + 1, y: (rect.top + rect.bottom) / 2 };
  }, TEXT.indexOf("\n\n//"));
  const shared = () =>
    page.evaluate(() => window.__ipc.calls.filter((c) => c.cmd === "go_playground_share").map((c) => c.args.text));
  const dialog = page.getByRole("dialog", { name: "Share in Go Playground" });
  const choose = async () => {
    await page.mouse.click(point.x, point.y, { button: "right" });
    await page.getByRole("menuitem", { name: "Open In" }).click();
    await page.getByRole("menuitem", { name: "Go Playground" }).click();
    await expect(dialog).toContainText("The selected code will be uploaded to go.dev/play.");
  };

  await choose();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(await shared()).toEqual([]);

  await choose();
  await page.keyboard.press("Enter");
  await expect(page.getByText("https://go.dev/play/p/abc")).toBeVisible();
  expect(await shared()).toEqual([TEXT.slice(0, TEXT.indexOf("\n\n//"))]);
});
