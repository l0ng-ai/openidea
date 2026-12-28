import type { EditorView } from "@codemirror/view";
import type { Locator } from "@playwright/test";
import { expect, stubDesktop, stubSettingsWrites, test } from "./fixtures";

function codeStart(line: Locator) {
  return line.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const content = node.textContent ?? "";
      const start = content.search(/\S/);
      if (start === -1) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + 1);
      return range.getBoundingClientRect().left;
    }
    throw new Error("Expected source text");
  });
}

test("Sticky Lines follows editor text, line numbers and the viewport below Find", async ({ workbench: page }) => {
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await page.setViewportSize({ width: 1200, height: 760 });
  const header = "for (const value of entries)";
  const path = "/dev/acme-api/sticky-layout.ts";
  const source = [
    "export function summarizeLedger(entries: number[]) {",
    "\tlet total = 0;",
    `\t${header} {`,
    "\t\tif (value > 0) {",
    ...Array.from({ length: 110 }, (_, index) => {
      const extra = index === 30 ? " + value".repeat(140) : "";
      return `\t\t\ttotal += value * ${index + 1}${extra};`;
    }),
    "\t\t}",
    "\t}",
    "\treturn total;",
    "}",
  ].join("\n");
  await page.evaluate(
    async ({ path, source }) => {
      const backendPath = "/src/editor/core/backend.ts";
      const servicesPath = "/src/workbench/contributions.ts";
      const projectPath = "/src/platform/project.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendPath);
      const { editorService } = await import(/* @vite-ignore */ servicesPath);
      const { useProject } = await import(/* @vite-ignore */ projectPath);
      const settings = useProject.getState().settings;
      useProject.setState({
        settings: {
          ...settings,
          editor: {
            ...settings?.editor,
            fontSize: 16,
            appearance: { ...settings?.editor?.appearance, lineNumbers: true, lineNumberMode: "relative" },
          },
        },
      });
      docBackend().files.set(path, source);
      await editorService().openFile(path);
    },
    { path, source },
  );

  const editor = page.locator('.cm-editor[data-language="TypeScript"]');
  const content = editor.locator(".cm-content");
  const scroller = editor.locator(".cm-scroller");
  const liveHeader = content.locator(".cm-line").filter({ hasText: header });
  await expect(liveHeader).toBeVisible();
  const liveX = await codeStart(liveHeader);
  await content.evaluate((element) => {
    const view = (element as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    const target = view.state.doc.line(28).from;
    view.dispatch({ selection: { anchor: target } });
    view.focus();
    view.scrollDOM.scrollTop = view.lineBlockAt(target).top;
  });

  const sticky = editor.locator(".cm-openidea-sticky");
  const top = sticky.first();
  const pinned = sticky.locator('.cm-openidea-stickyLine[data-line="3"]');
  const gutter = pinned.locator(".cm-openidea-stickyGutter");
  const text = pinned.locator(".cm-openidea-stickyInner");
  await expect(gutter).toBeVisible();
  await expect(sticky.locator(".cm-openidea-stickyNumber")).toHaveText(["27", "25", "24"]);
  const [liveGutter, pinnedGutter] = await Promise.all([
    editor.locator(".cm-gutters").boundingBox(),
    gutter.boundingBox(),
  ]);
  expect(pinnedGutter!.x).toBeCloseTo(liveGutter!.x, 0);
  expect(pinnedGutter!.width).toBeCloseTo(liveGutter!.width, 0);
  expect(await codeStart(text)).toBeCloseTo(liveX, 0);
  await expect(top).toHaveCSS("font-size", "16px");
  await expect(sticky.locator(".cm-openidea-stickyNumber").first()).toHaveCSS("font-size", "15px");
  await expect(editor.locator(".cm-lineNumbers .cm-gutterElement").first()).toHaveCSS("font-size", "15px");
  await expect(top).toHaveCSS("tab-size", await content.evaluate((element) => getComputedStyle(element).tabSize));
  await scroller.evaluate((element) => {
    element.scrollLeft = 32;
  });
  await expect.poll(() => codeStart(text)).toBeCloseTo(liveX - 32, 0);
  await scroller.evaluate((element) => {
    element.scrollLeft = 0;
  });

  await page.keyboard.press("Meta+f");
  const find = page.getByRole("search", { name: "Find in file" }).getByRole("textbox", { name: "Find", exact: true });
  await expect(find).toBeFocused();
  await expect(pinned).toBeVisible();
  expect((await top.boundingBox())!.y).toBeCloseTo((await scroller.boundingBox())!.y, 0);
  expect((await find.boundingBox())!.y).toBeLessThan((await top.boundingBox())!.y);

  await page.setViewportSize({ width: 470, height: 520 });
  await expect(top).toBeInViewport({ ratio: 1 });
  const overview = editor.locator(".cm-openidea-overview");
  const [stickyBox, lane, row] = await Promise.all([top.boundingBox(), overview.boundingBox(), pinned.boundingBox()]);
  expect(stickyBox!.x + stickyBox!.width).toBeCloseTo(lane!.x + lane!.width, 0);
  expect(row!.x + row!.width).toBeCloseTo(lane!.x, 0);
  expect(
    await overview.evaluate((element, y) => {
      const { x, width } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(x + width / 2, y));
    }, row!.y + 4),
  ).toBe(true);
  await find.press("Escape");
  await pinned.locator(".cm-openidea-stickyText").click({ position: { x: 32, y: 4 } });
  await expect(content.locator(".cm-activeLine")).toContainText(header);

  await page.evaluate(async () => {
    const actionsModule = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actionsModule);
    await executeAction("editor.disableStickyLinesForLanguage");
  });
  await expect(sticky).toHaveCount(0);
  const disabled = await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    return useProject.getState().settings?.editor?.codeEditing?.stickyLinesDisabledLanguages;
  });
  expect(disabled).toContain("typescript");
});

test("a sticky line waits at its header, and the end of its scope pushes it out", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicesPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicesPath);
    const source = Array.from({ length: 40 }, (_, i) =>
      [`export function entry${i}(input: number) {`, ...Array(18).fill("  input += 1;"), "}"].join("\n"),
    ).join("\n");
    docBackend().files.set("/dev/acme-api/sticky-push.ts", source);
    await editorService().openFile("/dev/acme-api/sticky-push.ts");
  });
  const editor = page.locator('.cm-editor[data-language="TypeScript"]');
  const scroller = editor.locator(".cm-scroller");
  await expect(editor.locator(".cm-line").first()).toContainText("entry0");
  const lineHeight = (await editor.locator(".cm-line").first().boundingBox())!.height;

  // The second function's header is still two lines below the top as the view scrolls towards it.
  const waiting = await scroller.evaluate(async (element, lh) => {
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    for (let line = 12; line <= 18; line++) {
      element.scrollTop = line * lh;
      await frame();
    }
    await frame();
    const row = element.querySelector('.cm-openidea-stickyLine[data-line="21"]');
    return row && row.getBoundingClientRect().top - element.getBoundingClientRect().top;
  }, lineHeight);
  expect(waiting).toBeCloseTo(2 * lineHeight, 0);

  // At rest only what sticks is kept.
  await expect(editor.locator(".cm-openidea-stickyLine")).toHaveCount(1);
  await expect(editor.locator(".cm-openidea-stickyLine")).toHaveAttribute("data-line", "1");

  // Half a line of the first function is left.
  await scroller.evaluate((element, y) => element.scrollTo(0, y), 19.5 * lineHeight);
  await expect(editor.locator(".cm-openidea-stickyLine")).toHaveCount(1);
  const [row, view] = await Promise.all([
    editor.locator('.cm-openidea-stickyLine[data-line="1"]').boundingBox(),
    scroller.boundingBox(),
  ]);
  expect(row!.y - view!.y).toBeCloseTo(-lineHeight / 2, 0);
});

test("Sticky Lines keep the syntax colours the backend gives a language without an editor mode (#13281)", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicesPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicesPath);
    const source = [
      "defmodule Acme.Ledger do",
      "  def summarize(entries, currency) do",
      ...Array.from({ length: 60 }, (_, i) => `    total_${i} = Enum.count(entries) + ${i}`),
      "  end",
      "end",
    ].join("\n");
    const kinds = ["keyword", "type", "function", "parameter", "number"];
    const token = /\b(?:(defmodule|def|do|end)|([A-Z][\w.]*)|(summarize)|(entries|currency)|(\d+))\b/g;
    const data = [...source.matchAll(token)].flatMap((m) => [
      m.index,
      m.index + m[0].length,
      m.slice(1).findIndex((group) => group !== undefined),
    ]);
    const backend = docBackend();
    backend.highlights = async () => ({ kinds, data });
    backend.folding = async () => [
      { start_line: 0, end_line: 63, kind: "region" },
      { start_line: 1, end_line: 62, kind: "region" },
    ];
    backend.files.set("/dev/acme-api/ledger.ex", source);
    await editorService().openFile("/dev/acme-api/ledger.ex");
  });

  const editor = page.locator(".cm-editor", {
    has: page.getByRole("textbox", { name: "Editor for /dev/acme-api/ledger.ex" }),
  });
  const colours = (line: Locator) =>
    line.evaluate((el) =>
      [...el.querySelectorAll("span")]
        .filter((span) => !span.children.length)
        .map((span) => [span.textContent, getComputedStyle(span).color]),
    );
  const headers = editor.locator(".cm-content .cm-line");
  await expect(headers.first().locator("span").first()).toBeVisible();
  const expected = [await colours(headers.nth(0)), await colours(headers.nth(1))];
  await editor.locator(".cm-scroller").evaluate((el) => el.scrollTo(0, 600));

  const sticky = editor.locator(".cm-openidea-stickyLine");
  await expect(sticky).toHaveCount(2);
  expect([
    await colours(sticky.nth(0).locator(".cm-openidea-stickyInner")),
    await colours(sticky.nth(1).locator(".cm-openidea-stickyInner")),
  ]).toEqual(expected);
});
