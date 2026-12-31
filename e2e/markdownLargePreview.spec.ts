import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const PATH = "/dev/acme-api/large-preview.md";
const SECTIONS = 300;
const ROWS = 6;
const TAIL = "TAIL_FIND_SENTINEL complete document.";
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

function largeDocument() {
  const lines = ["# Large Markdown regression", "", "[Jump to distant section](#section-280)", ""];
  const rendered = ["Large Markdown regression", "Jump to distant section"];
  const rows: { name: string; line: number }[][] = [];
  const codeLines: { marker: string; line: number }[] = [];
  for (let section = 0; section < SECTIONS; section++) {
    const tag = String(section).padStart(3, "0");
    lines.push("## Section " + tag, "", "| Field | Value |", "| --- | --- |");
    rendered.push("Section " + tag, "Field", "Value");
    const tableRows: { name: string; line: number }[] = [];
    for (let row = 0; row < ROWS; row++) {
      const name = "field_" + tag + "_" + row;
      const value = "value_" + tag + "_" + row + " remains readable when table cells wrap to another visual line.";
      tableRows.push({ name, line: lines.length });
      lines.push("| " + name + " | " + value + " |");
      rendered.push(name, value);
    }
    rows.push(tableRows);
    const declaration = "const section_" + tag + " = " + section + ";";
    const statement = 'console.log("code_' + tag + '", section_' + tag + ");";
    const paragraph =
      "Paragraph " +
      tag +
      ". " +
      "Wide layouts and larger type must preserve every source line. ".repeat(6) +
      "paragraph_" +
      tag +
      "_end.";
    const code =
      section === 180
        ? Array.from(
            { length: 30 },
            (_, index) => "const deep_line_" + String(index).padStart(2, "0") + " = " + index + ";",
          )
        : [declaration, statement];
    lines.push("", "```javascript");
    if (section === 180) {
      codeLines.push(
        ...code.map((_, index) => ({
          marker: "deep_line_" + String(index).padStart(2, "0"),
          line: lines.length + index,
        })),
      );
    }
    lines.push(...code, "```", "", paragraph, "");
    rendered.push(...code, paragraph);
  }
  lines.push(TAIL, "");
  rendered.push(TAIL);
  return { source: lines.join("\n"), text: normalize(rendered.join("\n")), rows, codeLines };
}

const DOCUMENT = largeDocument();
const BLOCKS = 3 + SECTIONS * 4;

async function openLargePreview(page: Page) {
  expect(DOCUMENT.source.length).toBeGreaterThan(64 * 1024);
  expect(BLOCKS).toBeGreaterThan(512);
  await page.evaluate(
    async ({ path, source }) => {
      const backendPath = "/src/editor/core/backend.ts";
      const servicePath = "/src/workbench/contributions.ts";
      const projectPath = "/src/platform/project.ts";
      const { docBackend } = await import(backendPath);
      const { editorService } = await import(servicePath);
      const { useProject } = await import(projectPath);
      const settings = useProject.getState().settings;
      useProject.setState({
        settings: {
          ...settings,
          languages: {
            ...settings?.languages,
            markdown: { ...settings?.languages?.markdown, defaultViewMode: "editor" },
          },
        },
      });
      docBackend().files.set(path, source);
      await editorService().openFile(path);
    },
    { path: PATH, source: DOCUMENT.source },
  );
  await expect(page.getByRole("button", { name: "Editor Only", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  const preview = page.getByRole("document", { name: "Markdown preview" });
  await completePreview(preview);
  return preview;
}

async function completePreview(preview: Locator) {
  await expect(preview).toBeVisible();
  await expect(preview).toHaveAttribute("aria-busy", "false");
  await expect(preview.locator(":scope > [data-preview-blocks] > [data-line]")).toHaveCount(BLOCKS);
  await expect(preview.locator("h2")).toHaveCount(SECTIONS);
  await expect(preview.locator("table[data-markdown-table]")).toHaveCount(SECTIONS);
  await expect(preview.locator("tbody tr")).toHaveCount(SECTIONS * ROWS);
  await expect(preview.locator("pre > code")).toHaveCount(SECTIONS);
  await expect(preview.getByRole("button", { name: "Copy Code", exact: true })).toHaveCount(SECTIONS);
}

async function selectAllPreview(preview: Locator) {
  await preview.focus();
  return preview.evaluate(async () => {
    document.execCommand("selectAll");
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return document.getSelection()?.toString() ?? "";
  });
}

async function expectInPreview(target: Locator) {
  try {
    await expect
      .poll(() => target.evaluate((el) => getComputedStyle(el.closest("[data-preview-contained]")!).contentVisibility))
      .toBe("auto");
    // A restored auto block and its neighbours settle on the following layout pass.
    await target.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    await expect(target).toBeInViewport();
  } catch (error) {
    const position = await target.evaluate(async (el) => {
      const root = el.closest<HTMLElement>('[aria-label="Markdown preview"]')!;
      const block = el.closest<HTMLElement>("[data-line]")!;
      const livePath = "/src/features/viewers/markdown/live.ts";
      const { useLiveMarkdown } = await import(livePath);
      const live = useLiveMarkdown.getState()["/dev/acme-api/large-preview.md"];
      return {
        target: el.textContent,
        root: root.getBoundingClientRect().toJSON(),
        element: el.getBoundingClientRect().toJSON(),
        block: block.getBoundingClientRect().toJSON(),
        scrollTop: root.scrollTop,
        scrollHeight: root.scrollHeight,
        blockOffset: block.offsetTop,
        sourceLine: block.dataset.line,
        contentVisibility: getComputedStyle(block).contentVisibility,
        contain: getComputedStyle(block).contain,
        inlineContentVisibility: block.style.getPropertyValue("content-visibility"),
        caretLine: live?.caretLine,
        caretSeq: live?.caretSeq,
        navSeq: live?.navSeq,
        previewTop: live?.previewTop,
      };
    });
    await test
      .info()
      .attach("preview-position", { body: JSON.stringify(position, null, 2), contentType: "application/json" });
    throw error;
  }
}

async function navigateToSourceLine(page: Page, line: number) {
  await page.evaluate(
    async ({ path, line }) => {
      const servicePath = "/src/workbench/contributions.ts";
      const { editorService } = await import(servicePath);
      await editorService().openFile(path, { selection: { line, col: 0 }, focus: false });
    },
    { path: PATH, line },
  );
}

async function navigateToRow(page: Page, preview: Locator, section: number, row: number) {
  const target = DOCUMENT.rows[section]![row]!;
  await navigateToSourceLine(page, target.line);
  const cell = preview.getByRole("cell", { name: target.name, exact: true });
  await expectInPreview(cell);
  await expect
    .poll(() =>
      cell.evaluate((el) => {
        const root = el.closest('[aria-label="Markdown preview"]')!;
        return el.getBoundingClientRect().top - root.getBoundingClientRect().top;
      }),
    )
    .toBeGreaterThanOrEqual(-2);
  await expect
    .poll(() =>
      cell.evaluate((el) => {
        const root = el.closest('[aria-label="Markdown preview"]')!;
        return el.getBoundingClientRect().top - root.getBoundingClientRect().top;
      }),
    )
    .toBeLessThan(60);
  return { cell, target };
}

const codeLinePosition = (code: Locator, marker: string) =>
  code.evaluate((el, marker) => {
    const root = el.closest('[aria-label="Markdown preview"]')!;
    const block = el.closest("[data-line]")!;
    const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const offset = (node.textContent ?? "").indexOf(marker);
      if (offset < 0) continue;
      const range = el.ownerDocument.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + marker.length);
      const line = range.getBoundingClientRect();
      const viewport = root.getBoundingClientRect();
      const wrapper = block.getBoundingClientRect();
      return {
        y: line.top - viewport.top,
        bottom: line.bottom - viewport.top,
        lineHeight: parseFloat(getComputedStyle(el.closest("pre")!).lineHeight),
        wrapperY: wrapper.top - viewport.top,
        wrapperHeight: wrapper.height,
      };
    }
    throw new Error("Missing rendered code line: " + marker);
  }, marker);

const sourceState = (page: Page) =>
  page.evaluate(async (path) => {
    const apiPath = "/src/editor/api.ts";
    const { editorsFor } = await import(apiPath);
    const { view } = editorsFor(path)[0];
    return { text: view.state.doc.toString(), line: view.state.doc.lineAt(view.state.selection.main.head).number - 1 };
  }, PATH);

test("Find in Preview reveals an unvisited line inside a distant code block", async ({ workbench: page }) => {
  const preview = await openLargePreview(page);
  const marker = "deep_line_28";
  const code = preview.locator("pre > code").filter({ hasText: marker });
  await preview.focus();
  expect(await preview.evaluate((root) => root.scrollTop)).toBe(0);
  await page.keyboard.press("Meta+f");
  const find = page.getByRole("search", { name: "Find in Preview" });
  await find.getByRole("textbox", { name: "Find in Preview" }).fill("const deep_line_28 = 28;");
  await expect(find.locator("[aria-live]")).toHaveText("1/1");
  await expectInPreview(code);
  const position = await codeLinePosition(code, marker);
  expect(position.y).toBeGreaterThanOrEqual(0);
  expect(position.bottom).toBeLessThanOrEqual(await preview.evaluate((root) => root.clientHeight));
});

test("large previews keep all content available for anchors, find, selection and copying", async ({
  workbench: page,
  context,
}) => {
  test.setTimeout(90_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const preview = await openLargePreview(page);
  const code = preview.locator("pre > code");

  await expect.poll(() => code.first().locator('span[class*="tok-"]').count()).toBeGreaterThan(0);
  const highlighted = await code.evaluateAll((blocks) =>
    blocks.flatMap((block, index) => (block.querySelector('span[class*="tok-"]') ? [index] : [])),
  );
  expect(highlighted.length).toBeGreaterThan(0);
  expect(highlighted.length).toBeLessThan(20);
  expect(highlighted.every((index) => index < 20)).toBe(true);
  await expect(code.last().locator('span[class*="tok-"]')).toHaveCount(0);

  const distant = preview.getByRole("heading", { name: "Section 280", exact: true });
  await expect(distant).not.toBeInViewport();
  await preview.getByRole("link", { name: "Jump to distant section", exact: true }).click();
  await expectInPreview(distant);

  await preview.focus();
  await page.keyboard.press("Meta+f");
  const find = page.getByRole("search", { name: "Find in Preview" });
  const query = find.getByRole("textbox", { name: "Find in Preview" });
  await query.fill("TAIL_FIND_SENTINEL");
  await expect(find.locator("[aria-live]")).toHaveText("1/1");
  const tail = preview.getByText(TAIL, { exact: true });
  await expectInPreview(tail);
  await query.press("Escape");

  const selected = normalize(await selectAllPreview(preview));
  expect(selected).toBe(DOCUMENT.text);
  await tail.click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Copy(?: ⌘C)?$/ }).click();
  await expect
    .poll(async () => normalize(await page.evaluate(() => navigator.clipboard.readText())))
    .toBe(DOCUMENT.text);
  expect((await sourceState(page)).text).toBe(DOCUMENT.source);
});

test("large previews preserve table navigation and rebuild complete content after mode changes", async ({
  workbench: page,
}) => {
  // Four full builds of the preview: 60 to 80 s on a hosted runner, over 90 s on a slow one.
  test.setTimeout(180_000);
  const preview = await openLargePreview(page);
  for (const [cycle, width] of [1400, 1020, 1180].entries()) {
    const { cell, target } = await navigateToRow(page, preview, 147 + cycle * 47, 4);
    await cell.click();
    await expect.poll(async () => (await sourceState(page)).line).toBe(target.line);
    const content = await preview.locator(":scope > [data-preview-blocks]").elementHandle();
    const targetHeading = await preview.getByRole("heading", { name: "Section 147", exact: true }).elementHandle();
    expect(content).not.toBeNull();
    expect(targetHeading).not.toBeNull();
    await page.getByRole("button", { name: "Editor Only", exact: true }).click();
    await expect(preview).toBeHidden();
    expect(await content!.evaluate((el) => el.isConnected)).toBe(false);
    expect(await targetHeading!.evaluate((el) => el.isConnected)).toBe(false);
    const source = await sourceState(page);
    expect(source.line).toBe(target.line);
    expect(source.text).toBe(DOCUMENT.source);

    await page.getByRole("button", { name: "Preview Only", exact: true }).click();
    await completePreview(preview);
    // Large previews release their DOM when closed and rebuild all blocks on reopen.
    expect(await preview.evaluate((root, original) => root.firstElementChild === original, content)).toBe(false);
    expect(
      await preview
        .getByRole("heading", { name: "Section 147", exact: true })
        .evaluate((el, original) => el === original, targetHeading),
    ).toBe(false);
    expect(await content!.evaluate((el) => el.isConnected)).toBe(false);
    await content!.dispose();
    await targetHeading!.dispose();

    await page.setViewportSize({ width, height: 800 });
    await expect
      .poll(() =>
        preview.evaluate((el) => {
          const style = getComputedStyle(el);
          const inner = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          return Math.abs(inner - parseFloat(style.getPropertyValue("--markdown-block-width")));
        }),
      )
      .toBeLessThanOrEqual(1);
    const fontSize = await preview.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    await preview.focus();
    await page.keyboard.press("Meta+=");
    await expect
      .poll(() => preview.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)))
      .toBeGreaterThan(fontSize);
    await navigateToRow(page, preview, 148 + cycle * 47, 2);
    await completePreview(preview);
  }

  const codeTarget = DOCUMENT.codeLines[18]!;
  await navigateToSourceLine(page, codeTarget.line);
  const targetCode = preview.locator("pre > code").filter({ hasText: codeTarget.marker });
  await expectInPreview(targetCode);
  await expect.poll(async () => (await sourceState(page)).line).toBe(codeTarget.line);
  await expect
    .poll(async () => {
      const position = await codeLinePosition(targetCode, codeTarget.marker);
      return Math.abs(position.y) / position.lineHeight;
    })
    .toBeLessThanOrEqual(1);
  const position = await codeLinePosition(targetCode, codeTarget.marker);
  expect(position.wrapperY).toBeLessThan(-position.wrapperHeight / 3);
  expect(position.bottom).toBeGreaterThan(0);
  await test.info().attach("code-line-position", {
    body: JSON.stringify({ ...codeTarget, ...position }, null, 2),
    contentType: "application/json",
  });

  expect(normalize(await selectAllPreview(preview))).toBe(DOCUMENT.text);
  expect((await sourceState(page)).text).toBe(DOCUMENT.source);
});
