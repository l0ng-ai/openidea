import { expect, stubDesktop, test } from "./fixtures";

const FILE = "/dev/acme-api/totals.ts";
const TEXT = "/* totals\n   of <b>orders</b> */\n\n\texport const total = 1;\n";

test("Export to HTML writes a page that looks like the editor and copies without line numbers", async ({
  workbench: page,
  context,
}) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ file, text }) => {
      const h = window.__ipc.handlers;
      h.fs_entry_kind = () => {
        throw { kind: "NotFound", message: "no such file" };
      };
      h.fs_create_file_bytes = () => null;
      h.fs_open_with_system = () => null;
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
  const editor = page.locator('.cm-editor[data-language="TypeScript"]').last();
  await editor.locator(".cm-content").click();
  const background = await editor.evaluate((el) => getComputedStyle(el).backgroundColor);
  // Glass makes the editor itself transparent; the page still needs its colour.
  await page.evaluate(() => document.documentElement.setAttribute("data-glass", ""));
  await expect(editor).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    await (await import(/* @vite-ignore */ actionsModule)).executeAction("file.exportToHtml");
  });
  const dialog = page.getByRole("dialog", { name: "Export to HTML" });
  const directory = dialog.getByRole("textbox", { name: "Output directory" });
  await expect(directory).toHaveValue("/dev/acme-api/exportToHTML");
  await expect(directory).toBeFocused();
  await expect(dialog.getByRole("radio", { name: "Selected text" })).toBeDisabled();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();

  const html = await page.evaluate(() => {
    const call = window.__ipc.calls.find((c) => c.cmd === "fs_create_file_bytes")!;
    return new TextDecoder().decode(Uint8Array.from(atob(call.args.data as string), (c) => c.charCodeAt(0)));
  });
  const styleOf = (el: Element) => [getComputedStyle(el).color, getComputedStyle(el).fontStyle];
  const keyword = await editor.getByText("export", { exact: true }).evaluate(styleOf);

  const tabSize = Number(await editor.locator(".cm-content").evaluate((el) => getComputedStyle(el).tabSize));

  const exported = await context.newPage();
  const requests: string[] = [];
  exported.on("request", (r) => requests.push(r.url()));
  await exported.setContent(html);
  expect(await exported.getByText("export", { exact: true }).evaluate(styleOf)).toEqual(keyword);
  const result = await exported.evaluate(() => {
    const pre = document.querySelector("pre")!;
    const range = document.createRange();
    const x = (text: string) => {
      const node = [...pre.querySelectorAll("span[style]")].find((s) => s.textContent!.startsWith(text))!;
      range.selectNodeContents(node);
      return range.getBoundingClientRect().left;
    };
    const start = x("/* totals");
    const column = pre.querySelector(".line")!.lastElementChild!.getBoundingClientRect().width / "/* totals".length;
    const tab = (x("export") - start) / column;
    getSelection()!.selectAllChildren(pre);
    const lines = [...document.querySelectorAll(".line")];
    return {
      tab,
      copied: getSelection()!.toString(),
      numbers: lines.map((l) => getComputedStyle(l, "::before").content),
      tops: lines.map((l) => l.getBoundingClientRect().top),
      background: getComputedStyle(pre).backgroundColor,
    };
  });
  expect(result.copied.trimEnd()).toBe(TEXT.trimEnd());
  expect(result.tab).toBeCloseTo(tabSize, 1);
  // One numbered row per line, the empty ones included.
  expect(result.numbers).toEqual(Array(5).fill("counter(line)"));
  expect(new Set(result.tops).size).toBe(5);
  expect(result.background).toBe(background);
  expect(requests).toEqual([]);
});
