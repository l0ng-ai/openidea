import type { Page } from "@playwright/test";
import { expect, openFromTree, test } from "./fixtures";

const LIVE_SAMPLE = [
  "# Getting started",
  "",
  "> Edit headings, lists, links, tables, math, and diagrams directly in place with TipTap WYSIWYG — strictly restricted to standard Markdown features.",
  "",
  "Format **bold**, *italic*, ~~strikethrough~~, `inline code`, and [OpenIDEA](https://example.com) with zero raw Markdown syntax.",
  "",
  "- [ ] Verify in-place table editing",
  "- [x] Restrict toolbar to Markdown-only controls",
  "",
  "---",
  "",
  "## Interactive GFM Table",
  "",
  "| Dimension | OpenIDEA TipTap | Notes |",
  "| :--- | :---: | ---: |",
  "| **Editing model** | True WYSIWYG | Zero raw syntax |",
  "| Tables | In-place cells | GFM alignment |",
  "",
  "## Math & Diagrams",
  "",
  "Inline formula $E = mc^2$ and display block:",
  "",
  "$$",
  "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}",
  "$$",
  "",
  "```ts",
  "export const livePreview = true;",
  "```",
  "",
  "```mermaid",
  "graph LR",
  "  Markdown[Markdown File] --> TipTap[TipTap WYSIWYG]",
  "```",
  "",
].join("\n");

const EVIDENCE = process.env.EVIDENCE;
const LINE_END_KEY = process.platform === "darwin" ? "Meta+ArrowRight" : "End";

async function openSample(page: Page, sample: string) {
  await openFromTree(page, "README.md");

  await page.evaluate(async (doc) => {
    const backendModule = "/src/editor/core/backend.ts";
    const apiModule = "/src/editor/api.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    const { editorsFor } = await import(/* @vite-ignore */ apiModule);
    const path = "/dev/acme-api/README.md";
    docBackend().files.set(path, doc);
    const ed = editorsFor(path)[0];
    if (ed) {
      ed.view.dispatch({
        changes: { from: 0, to: ed.view.state.doc.length, insert: doc },
        selection: { anchor: 0 },
      });
    }
  }, sample);
}

test("supports strictly Markdown-compatible TipTap WYSIWYG in-place editing", async ({ workbench: page }) => {
  await openSample(page, LIVE_SAMPLE);

  if (EVIDENCE) {
    await page.getByRole("button", { name: "Editor Only", exact: true }).click();
    await page.screenshot({ path: `${EVIDENCE}/01-before-editor-only-light.png`, animations: "disabled" });
  }

  const liveBtn = page.getByRole("button", { name: "Live Preview", exact: true });
  await expect(liveBtn).toBeVisible();
  await liveBtn.click();
  await expect(liveBtn).toHaveAttribute("aria-pressed", "true");

  // TipTap WYSIWYG editor mounts in place with Markdown-only formatting toolbar.
  const rich = page.locator("[data-markdown-rich-editor]");
  await expect(rich).toBeVisible();
  const toolbar = rich.getByRole("toolbar", { name: "Markdown formatting" });
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Bold", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: /Underline|Highlight|Superscript|Subscript/i })).toHaveCount(0);

  // Heading & blockquote render in place with zero `#` or `>` syntax even when clicked/selected.
  const heading = rich.locator("h1");
  await expect(heading).toHaveText("Getting started");
  await heading.click();
  await expect(heading).toHaveText("Getting started");
  await expect(rich).not.toContainText("# Getting started");

  // Edit heading text directly in place and verify no raw syntax appears.
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(" with TipTap");
  await expect(heading).toHaveText("Getting started with TipTap");

  // Toggle task list checkbox interactively.
  const firstCheckbox = rich.locator('ul[data-type="taskList"] input[type="checkbox"]').first();
  await expect(firstCheckbox).not.toBeChecked();
  await firstCheckbox.click();
  await expect(firstCheckbox).toBeChecked();

  // Click into the GFM table: contextual Table actions toolbar appears with alignment & row/col controls.
  const table = rich.locator("table");
  await table.scrollIntoViewIfNeeded();
  await expect(table).toBeVisible();
  // Row 0 is header (<th>), row 1 is "Editing model", row 2 is "Tables".
  const targetCell = table.locator("tr").nth(2).locator("td").nth(1);
  await targetCell.click();

  const tableBar = rich.getByRole("toolbar", { name: "Table actions" });
  await expect(tableBar).toBeVisible();

  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(" edited");

  if (EVIDENCE) {
    await rich
      .locator('[class*="scroll"]')
      .first()
      .evaluate((el) => {
        el.scrollTop = 0;
      });
    await page.screenshot({ path: `${EVIDENCE}/02-after-tiptap-live-light.png`, animations: "disabled" });
  }

  // Insert a row and align the active column right via the contextual table bar.
  await tableBar.getByRole("button", { name: "Insert Row", exact: true }).click();
  await expect(table.locator("tr")).toHaveCount(4);
  await tableBar.getByRole("button", { name: "Align right", exact: true }).click();

  // Math & Mermaid render inline.
  await expect(rich.locator('[data-md-math="inline"] .katex')).toBeVisible();
  await expect(rich.locator('[data-md-math="display"] .katex')).toBeVisible();
  await expect(rich.locator("[data-md-mermaid-preview] svg")).toBeVisible();

  for (const [mode, label] of [
    ["inline", "Inline math TeX"],
    ["display", "Display math TeX"],
  ] as const) {
    await rich.locator(`button:has([data-md-math="${mode}"])`).click();
    const source = rich.getByLabel(label, { exact: true });
    await expect(source).toBeFocused();
    const textColor = await source.evaluate((field) => getComputedStyle(field).color);
    await expect(source).toHaveCSS("caret-color", textColor);
    const range = await source.evaluate((field: HTMLInputElement | HTMLTextAreaElement) => ({
      start: field.selectionStart,
      end: field.selectionEnd,
      length: field.value.length,
    }));
    expect(range).toEqual({ start: range.length, end: range.length, length: range.length });
    await source.press("Escape");
    await expect(source).toHaveCount(0);
    await expect(rich.locator(`button:has([data-md-math="${mode}"])`)).toBeFocused();
  }

  if (EVIDENCE) {
    await rich.locator("[data-md-mermaid-preview]").scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${EVIDENCE}/03-tiptap-math-mermaid-light.png`, animations: "disabled" });

    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(rich.locator("[data-md-mermaid-preview] svg")).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/05-tiptap-math-mermaid-dark.png`, animations: "disabled" });

    await rich
      .locator('[class*="scroll"]')
      .first()
      .evaluate((el) => {
        el.scrollTop = 0;
      });
    await targetCell.click();
    await expect(tableBar).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/04-after-tiptap-live-dark.png`, animations: "disabled" });

    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // Switch back to Editor Only and verify clean standard GFM Markdown was synced back to CodeMirror.
  await page.getByRole("button", { name: "Editor Only", exact: true }).click();
  await expect(rich).toHaveCount(0);
  const rawSource = await page.evaluate(async () => {
    const apiModule = "/src/editor/api.ts";
    const { editorsFor } = await import(/* @vite-ignore */ apiModule);
    return editorsFor("/dev/acme-api/README.md")[0]?.view.state.doc.toString() ?? "";
  });
  expect(rawSource).toContain("# Getting started with TipTap");
  expect(rawSource).toContain("- [x] Verify in-place table editing");
  expect(rawSource).toContain("| Tables | In-place cells edited | GFM alignment |");
  expect(rawSource).toContain("| :--- | ---: | ---: |");
});

test("resizes an image by its corner and retains the width across Markdown modes", async ({
  workbench: page,
  browserName,
}) => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="steelblue"/></svg>';
  await openSample(page, `![Diagram](data:image/svg+xml;base64,${btoa(svg)})\n`);
  const live = page.getByRole("button", { name: "Live Preview", exact: true });
  await live.click();
  const image = page.getByRole("img", { name: "Diagram" });
  await expect(image).toHaveCSS("width", "400px");
  await image.hover();
  const handle = page.getByRole("slider", { name: "Image width (px)" });
  await expect(handle).toHaveCSS("opacity", "1");
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 100, y - 50, { steps: 5 });
  await expect(image).toHaveCSS("width", "300px");
  await page.mouse.up();
  await page.keyboard.press("Meta+z");
  await expect(image).toHaveCSS("width", "400px");
  await page.keyboard.press("Meta+Shift+z");
  await expect(image).toHaveCSS("width", "300px");

  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect(handle).toHaveCount(0);
  await expect(image).toHaveCSS("width", "300px");
  await expect(image).toHaveCSS("height", "150px");
  await live.click();
  await expect(image).toHaveCSS("width", "300px");
  const tab = browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";
  await page.getByRole("textbox", { name: "Rich Markdown editor" }).press(tab);
  await expect(handle).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(image).toHaveCSS("width", "299px");
  await handle.dblclick();
  await expect(image).toHaveCSS("width", "400px");
});

test("matches Preview Only typography and block styling in Live Preview", async ({ workbench: page }) => {
  const sample = [
    "# `storage_bench` Workload & `Create Session`",
    "",
    "- **Author:** Alex Rivera (`alex@example.com`)",
    "- **Code:** [`lib/blobfile`](https://example.com/blobfile) (commit `4f81dfeb`)",
    "",
    "> Blockquote comparing typography and spacing.",
    "",
    "| Metric | Value |",
    "| :--- | ---: |",
    "| **Latency** | `12.4 ms` |",
    "",
    "```ts",
    "export const x = 1;",
    "```",
    "",
  ].join("\n");

  await openSample(page, sample);

  const measure = async (rootSelector: string) =>
    page.locator(rootSelector).evaluate((root) => {
      const styleOf = (sel: string) => getComputedStyle(root.querySelector(sel)!);
      const h1 = styleOf("h1");
      const h1Code = styleOf("h1 code");
      const strong = styleOf("li strong");
      const code = styleOf("li code");
      const link = styleOf("li a");
      const list = styleOf("ul");
      const items = [...root.querySelectorAll("ul > li")];
      const itemPitch = Math.round(items[1]!.getBoundingClientRect().top - items[0]!.getBoundingClientRect().top);
      const quote = styleOf("blockquote");
      const th = styleOf("th");
      const preCode = styleOf("pre code");
      return {
        h1: {
          fontFamily: h1.fontFamily,
          fontSize: h1.fontSize,
          fontWeight: h1.fontWeight,
          lineHeight: h1.lineHeight,
          paddingBottom: h1.paddingBottom,
        },
        h1Code: { fontFamily: h1Code.fontFamily, fontSize: h1Code.fontSize, fontWeight: h1Code.fontWeight },
        strong: { fontWeight: strong.fontWeight },
        code: { fontFamily: code.fontFamily, fontSize: code.fontSize },
        link: {
          textDecorationLine: link.textDecorationLine,
          textDecorationThickness: link.textDecorationThickness,
          textUnderlineOffset: link.textUnderlineOffset,
          textDecorationColor: link.textDecorationColor,
        },
        list: { paddingInlineStart: list.paddingInlineStart, itemPitch },
        quote: { opacity: quote.opacity, paddingTop: quote.paddingTop, paddingBottom: quote.paddingBottom },
        th: { fontSize: th.fontSize, fontWeight: th.fontWeight, paddingTop: th.paddingTop },
        preCode: { fontSize: preCode.fontSize, lineHeight: preCode.lineHeight },
      };
    });

  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect(page.getByRole("document", { name: "Markdown preview" }).locator("h1")).toBeVisible();
  const previewMetrics = await measure('[role="document"][aria-label="Markdown preview"]');

  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  await expect(page.locator("[data-markdown-rich-editor] h1")).toBeVisible();
  const liveMetrics = await measure('[data-markdown-rich-editor] [role="textbox"][aria-label="Rich Markdown editor"]');

  expect(liveMetrics).toEqual(previewMetrics);
  expect(liveMetrics.h1.fontWeight).toBe("700");
  expect(liveMetrics.strong.fontWeight).toBe("700");
  expect(liveMetrics.link.textDecorationLine).toBe("underline");
  expect(liveMetrics.link.textDecorationThickness).toBe("1px");

  // Hovering a link strengthens its muted hairline underline to full currentColor.
  const liveLink = page.locator('[data-markdown-rich-editor] [role="textbox"][aria-label="Rich Markdown editor"] li a');
  const restDecoration = await liveLink.evaluate((el) => ({
    color: getComputedStyle(el).color,
    decorationColor: getComputedStyle(el).textDecorationColor,
  }));
  expect(restDecoration.decorationColor).not.toBe(restDecoration.color);
  await liveLink.hover();
  const hoverDecoration = await liveLink.evaluate((el) => ({
    color: getComputedStyle(el).color,
    decorationColor: getComputedStyle(el).textDecorationColor,
  }));
  expect(hoverDecoration.decorationColor).toBe(hoverDecoration.color);
});

test("keeps image-only badge links un-underlined in Preview Only and Live Preview", async ({ workbench: page }) => {
  const badge =
    "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2260%22%20height%3D%2218%22%3E%3Crect%20width%3D%2260%22%20height%3D%2218%22%20fill%3D%22%232f855a%22%2F%3E%3C%2Fsvg%3E";
  await openSample(page, `[Text link](https://example.com) and [![badge](${badge})](https://example.com/ci)\n`);

  const check = async (rootSelector: string) => {
    const links = page.locator(`${rootSelector} a`);
    await expect(links).toHaveCount(2);
    const lines = await links.evaluateAll((els) => els.map((el) => getComputedStyle(el).textDecorationLine));
    expect(lines).toEqual(["underline", "none"]);
  };

  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await check('[role="document"][aria-label="Markdown preview"]');

  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  await check('[data-markdown-rich-editor] [role="textbox"][aria-label="Rich Markdown editor"]');
});

test("retains the reading position when switching between Preview Only and Live Preview", async ({
  workbench: page,
}) => {
  const sample = [
    "# Long Markdown Document",
    "",
    ...Array.from({ length: 10 }, (_, i) => [
      `## Intro Section ${i + 1}`,
      "",
      `Introductory paragraph ${i + 1} with enough content to push later sections well below the initial viewport.`,
      "",
      "```ts",
      `export const intro_${i + 1} = ${i + 1};`,
      "```",
      "",
    ]).flat(),
    "## Target Section",
    "",
    "This heading should remain at the same position when switching from Preview Only to Live Preview.",
    "",
    ...Array.from({ length: 14 }, (_, i) => [
      `Middle paragraph ${i + 1} separating the two anchor sections across multiple screens of rendered Markdown.`,
      "",
    ]).flat(),
    "## Later Section",
    "",
    "This heading should remain at the same position when switching from Live Preview back to Preview Only.",
    "",
    ...Array.from({ length: 20 }, (_, i) => [
      `Trailing paragraph ${i + 1} providing scroll room beneath the final anchor heading.`,
      "",
    ]).flat(),
  ].join("\n");

  await openSample(page, sample);

  const previewBtn = page.getByRole("button", { name: "Preview Only", exact: true });
  const liveBtn = page.getByRole("button", { name: "Live Preview", exact: true });

  await previewBtn.click();
  const preview = page.getByRole("document", { name: "Markdown preview" });
  await expect(preview.getByRole("heading", { name: "Target Section" })).toBeVisible();
  await expect(preview).toHaveAttribute("aria-busy", "false");

  const previewScrollTop = await preview.evaluate((el) => {
    const heading = [...el.querySelectorAll("h2")].find((h) => h.textContent === "Target Section")!;
    el.scrollTop += heading.getBoundingClientRect().top - el.getBoundingClientRect().top - 20;
    return el.scrollTop;
  });
  const previewTargetTop = await preview.evaluate((el) => {
    const heading = [...el.querySelectorAll("h2")].find((h) => h.textContent === "Target Section")!;
    return heading.getBoundingClientRect().top - el.getBoundingClientRect().top;
  });
  expect(Math.abs(previewTargetTop - 20)).toBeLessThan(2);

  await expect
    .poll(() =>
      page.evaluate(async () => {
        const liveModule = "/src/features/viewers/markdown/live.ts";
        const { useLiveMarkdown } = await import(/* @vite-ignore */ liveModule);
        return useLiveMarkdown.getState()["/dev/acme-api/README.md"]?.previewAnchor?.line;
      }),
    )
    .toBeGreaterThan(0);

  // Preview Only -> Live Preview retains `## Target Section` at ~20px from top despite 10 taller code blocks above it.
  await liveBtn.click();
  const rich = page.locator("[data-markdown-rich-editor]");
  const richScroller = rich.locator('[class*="scroll"]').first();
  await expect(rich.getByRole("heading", { name: "Target Section" })).toBeVisible();
  await expect
    .poll(() =>
      richScroller.evaluate((el) => {
        const heading = [...el.querySelectorAll("h2")].find((h) => h.textContent === "Target Section")!;
        return Math.abs(heading.getBoundingClientRect().top - el.getBoundingClientRect().top - 20);
      }),
    )
    .toBeLessThan(4);
  const richScrollTop = await richScroller.evaluate((el) => el.scrollTop);
  expect(Math.abs(richScrollTop - previewScrollTop)).toBeGreaterThan(50);

  // Scroll in Live Preview down to `## Later Section` (~20px from top) after real pointer interaction.
  const laterLine = sample.split("\n").indexOf("## Later Section");
  const box = (await richScroller.boundingBox())!;
  await page.mouse.click(box.x + 10, box.y + 10);
  await richScroller.evaluate((el) => {
    const heading = [...el.querySelectorAll("h2")].find((h) => h.textContent === "Later Section")!;
    el.scrollTop += heading.getBoundingClientRect().top - el.getBoundingClientRect().top - 20;
  });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const liveModule = "/src/features/viewers/markdown/live.ts";
        const { useLiveMarkdown } = await import(/* @vite-ignore */ liveModule);
        return useLiveMarkdown.getState()["/dev/acme-api/README.md"]?.previewAnchor?.line ?? -1;
      }),
    )
    .toBeGreaterThanOrEqual(laterLine - 2);
  await expect
    .poll(() =>
      richScroller.evaluate((el) => {
        const heading = [...el.querySelectorAll("h2")].find((h) => h.textContent === "Later Section")!;
        return Math.abs(heading.getBoundingClientRect().top - el.getBoundingClientRect().top - 20);
      }),
    )
    .toBeLessThan(2);

  // Live Preview -> Preview Only retains `## Later Section` at ~20px from top.
  await previewBtn.click();
  await expect(preview.getByRole("heading", { name: "Later Section" })).toBeVisible();
  await expect
    .poll(() =>
      preview.evaluate((el) => {
        const heading = [...el.querySelectorAll("h2")].find((h) => h.textContent === "Later Section")!;
        return Math.abs(heading.getBoundingClientRect().top - el.getBoundingClientRect().top - 20);
      }),
    )
    .toBeLessThan(4);
});

test("keeps short code tokens intact and wraps long paths cleanly in Preview Only and Live Preview tables", async ({
  workbench: page,
}) => {
  const sample = [
    "| Column | Type | Used For |",
    "| --- | --- | --- |",
    "| `time`, `ArrivalHour` | `datetime` | Event timestamp & hourly `y=.../h=...` archive folder partition |",
    "| `Tenant`, `Namespace`, `Workspace` | `string` | Archive partition keys (**lowercase** in `EventLog`; uppercase in `MetricSummary`) |",
    "| `operationName`, `statusCode`, `statusText` | `string` | `FetchItem` / `ListItems` / `GetItemMetadata`; `206` (range) vs `200` (full-body) |",
    "| `--dry-run`, `--strict` | `boolean` | Preview actions without modifying remote state |",
    "",
    "| Method | Source Path | Status | Notes |",
    "| :--- | --- | :---: | ---: |",
    "| `GET` | `packages/checkout-api/src/handlers/inventory/ReservationController.ts` | `200` | Long path wraps instead of overflowing |",
    "| `POST` | https://example.com/docs/guides/markdown/tables/column-width-layout | `201` | Long URLs wrap cleanly |",
    "",
  ].join("\n");

  await page.setViewportSize({ width: 920, height: 760 });
  await openSample(page, sample);

  const inspectTables = async (rootSelector: string) =>
    page.locator(rootSelector).evaluate((root) => {
      const [schema, paths] = [...root.querySelectorAll("table")];
      const lineCount = (el: Element) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const tops = new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)));
        return tops.size;
      };
      const shortCodeLines = [...schema!.querySelectorAll("td code")].map((code) => ({
        text: code.textContent,
        lines: lineCount(code),
      }));
      const alignOf = (th: Element) => getComputedStyle(th).textAlign.replace(/^-webkit-/, "");
      const schemaHeaders = [...schema!.querySelectorAll("th")].map(alignOf);
      const pathHeaders = [...paths!.querySelectorAll("th")].map(alignOf);
      const cellVerticalAlign = [...schema!.querySelectorAll("td")].map((td) => getComputedStyle(td).verticalAlign);
      const longPathLines = lineCount(paths!.querySelectorAll("td code")[1]!);
      return {
        schemaOverflow: schema!.scrollWidth - schema!.clientWidth,
        pathsOverflow: paths!.scrollWidth - paths!.clientWidth,
        shortCodeLines,
        schemaHeaders,
        pathHeaders,
        cellVerticalAlign,
        longPathLines,
      };
    });

  for (const [buttonName, rootSelector] of [
    ["Preview Only", '[role="document"][aria-label="Markdown preview"]'],
    ["Live Preview", '[data-markdown-rich-editor] [role="textbox"][aria-label="Rich Markdown editor"]'],
  ] as const) {
    const modeButton = page.getByRole("button", { name: buttonName, exact: true });
    await modeButton.click();
    await expect(modeButton).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".cm-content")).toBeHidden();
    await expect(page.locator(rootSelector).locator("table")).toHaveCount(2);

    await expect.poll(async () => (await inspectTables(rootSelector)).schemaOverflow).toBeLessThanOrEqual(1);
    const result = await inspectTables(rootSelector);
    expect(result.schemaOverflow).toBeLessThanOrEqual(1);
    expect(result.pathsOverflow).toBeLessThanOrEqual(1);
    for (const token of result.shortCodeLines) {
      expect(token.lines, `${buttonName}: \`${token.text}\` should stay on one line`).toBe(1);
    }
    expect(result.schemaHeaders).toEqual(["center", "center", "center"]);
    expect(result.pathHeaders).toEqual(["left", "center", "center", "right"]);
    expect(result.cellVerticalAlign.every((v) => v === "top")).toBe(true);
    expect(result.longPathLines).toBeGreaterThanOrEqual(2);
  }
});

test("switches Markdown layout from an inactive split while a non-text tab is active (WebKit non-focusing click)", async ({
  workbench: page,
}) => {
  await openSample(page, "# Split Markdown\n\nBody paragraph.\n");

  const previewBtn = page.getByRole("button", { name: "Preview Only", exact: true });
  await previewBtn.click();
  await expect(previewBtn).toHaveAttribute("aria-pressed", "true");

  // Simulate an active non-text tab (such as an Agent tab in another split) where textEditorActive is false,
  // and click Live Preview without focusing the button first (matching macOS WKWebView button clicks).
  await page.evaluate(async () => {
    const contextModule = "/src/platform/context.ts";
    const apiModule = "/src/editor/api.ts";
    const { setContext } = await import(/* @vite-ignore */ contextModule);
    const { _setActiveEditor } = await import(/* @vite-ignore */ apiModule);
    _setActiveEditor(null);
    setContext("textEditorActive", false);
  });

  const liveBtn = page.getByRole("button", { name: "Live Preview", exact: true });
  await liveBtn.evaluate((btn: HTMLButtonElement) => btn.click());

  await expect(liveBtn).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-markdown-rich-editor]")).toBeVisible();
});

test("edits hyperlinks in place via the anchored Preview Pill and Dual-Field Edit Card", async ({
  workbench: page,
}) => {
  const sample = [
    "# Service Runbook",
    "",
    "Monitor telemetry on dashboard [`dash-42`](https://example.com/dashboard/dash-42) or read [API Guide](./docs/api.md).",
    "",
    "## Alerts",
    "",
    "Jump to [Alerts](#alerts) for escalation steps.",
    "",
  ].join("\n");

  await openSample(page, sample);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  const rich = page.locator("[data-markdown-rich-editor]");
  await expect(rich).toBeVisible();

  const codeLink = rich.locator('a[href="https://example.com/dashboard/dash-42"]');
  await expect(codeLink).toBeVisible();
  await codeLink.click();

  // State 1: non-modal Preview Pill anchored directly beside the clicked link.
  const previewPill = page.locator("[data-link-preview-pill]");
  await expect(previewPill).toBeVisible();
  await expect(previewPill.getByRole("button", { name: "https://example.com/dashboard/dash-42" })).toBeVisible();

  const linkBox = (await codeLink.boundingBox())!;
  const pillBox = (await previewPill.boundingBox())!;
  expect(Math.abs(pillBox.y - (linkBox.y + linkBox.height))).toBeLessThan(24);

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/p1-after-preview-light.png`, animations: "disabled" });
  }

  // State 2: Edit Card opens anchored to the same link with both Text and Link fields.
  await previewPill.getByRole("button", { name: "Edit link" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit link" });
  await expect(dialog).toBeVisible();

  const textInput = dialog.getByLabel("Link text");
  const urlInput = dialog.getByLabel("Link URL");
  await expect(textInput).toHaveValue("dash-42");
  await expect(urlInput).toHaveValue("https://example.com/dashboard/dash-42");
  await expect(urlInput).toBeFocused();

  const dialogBox = (await dialog.boundingBox())!;
  expect(Math.abs(dialogBox.y - (linkBox.y + linkBox.height))).toBeLessThan(24);

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/p1-after-edit-light.png`, animations: "disabled" });

    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: `${EVIDENCE}/p1-after-edit-dark.png`, animations: "disabled" });

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await codeLink.click();
    await expect(previewPill).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/p1-after-preview-dark.png`, animations: "disabled" });

    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await previewPill.getByRole("button", { name: "Edit link" }).click();
    await expect(dialog).toBeVisible();
  }

  // Edit both text and URL together; nested inline code mark is preserved.
  await textInput.fill("dash-99");
  await urlInput.fill("https://example.com/dashboard/dash-99");
  await urlInput.press("Enter");
  await expect(dialog).toHaveCount(0);

  const updatedLink = rich.locator('a[href="https://example.com/dashboard/dash-99"]');
  await expect(updatedLink).toHaveText("dash-99");
  await expect(updatedLink.locator("code")).toHaveText("dash-99");

  // Mod+K inserts a new link at the caret.
  const heading = rich.locator("h2", { hasText: "Alerts" });
  await heading.click();
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.type(" ");
  await page.keyboard.press("Meta+Shift+u");
  const insertDialog = page.getByRole("dialog", { name: "Insert link" });
  await expect(insertDialog).toBeVisible();
  const insertText = insertDialog.getByLabel("Link text");
  await expect(insertText).toBeFocused();
  await insertText.fill("Runbook");
  await insertText.press("Enter");
  const insertUrl = insertDialog.getByLabel("Link URL");
  await expect(insertUrl).toBeFocused();
  await insertUrl.fill("./runbook.md");
  await insertUrl.press("Enter");
  await expect(insertDialog).toHaveCount(0);

  // Synced back cleanly to the backing CodeMirror Markdown document.
  const rawSource = await page.evaluate(async () => {
    const apiModule = "/src/editor/api.ts";
    const { editorsFor } = await import(/* @vite-ignore */ apiModule);
    return editorsFor("/dev/acme-api/README.md")[0]?.view.state.doc.toString() ?? "";
  });
  expect(rawSource).toContain("[`dash-99`](https://example.com/dashboard/dash-99)");
  expect(rawSource).toContain("## Alerts [Runbook](./runbook.md)");
});

test("autocompletes #headings and relative ./ files inside the Live Preview Link Editor", async ({
  workbench: page,
}) => {
  const sample = ["# Service Runbook", "", "## Telemetry Overview", "", "## Escalation Steps", "", "See ", ""].join(
    "\n",
  );

  await openSample(page, sample);
  await page.evaluate(async () => {
    const backendModule = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    docBackend().files.set("/dev/acme-api/docs/architecture.md", "# Architecture\n");
    docBackend().files.set("/dev/acme-api/docs/oncall.md", "# On-Call\n");
  });

  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  const rich = page.locator("[data-markdown-rich-editor]");
  await expect(rich).toBeVisible();

  const para = rich.locator("p", { hasText: "See" });
  await para.click();
  await page.keyboard.press(LINE_END_KEY);
  await page.keyboard.press("Meta+Shift+u");

  const dialog = page.getByRole("dialog", { name: "Insert link" });
  await expect(dialog).toBeVisible();
  const textInput = dialog.getByLabel("Link text");
  const urlInput = dialog.getByLabel("Link URL");

  // Type `#` to autocomplete in-document headings.
  await urlInput.click();
  await urlInput.fill("#");
  const listbox = dialog.getByRole("listbox", { name: "Link suggestions" });
  await expect(listbox).toBeVisible();
  await expect(listbox.getByRole("option")).toHaveCount(3);

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/p2-headings-light.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: `${EVIDENCE}/p2-headings-dark.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // First Escape closes only the suggestions list; dialog remains open.
  await urlInput.press("Escape");
  await expect(listbox).toHaveCount(0);
  await expect(dialog).toBeVisible();

  // Type `./` to browse relative folders/files and drill into `./docs/`.
  await urlInput.fill("./");
  await expect(listbox).toBeVisible();
  await expect(listbox.getByRole("option", { name: /docs\// })).toBeVisible();
  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/p2-files-light.png`, animations: "disabled" });
  }
  await listbox.getByRole("option", { name: /docs\// }).click();
  await expect(urlInput).toHaveValue("./docs/");
  await expect(listbox.getByRole("option", { name: /architecture\.md/ })).toBeVisible();
  if (EVIDENCE) {
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: `${EVIDENCE}/p2-files-dark.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }
  await listbox.getByRole("option", { name: /architecture\.md/ }).click();
  await expect(urlInput).toHaveValue("./docs/architecture.md");
  await expect(textInput).toHaveValue("architecture.md");
  await urlInput.press("Enter");
  await expect(dialog).toHaveCount(0);

  const rawSource = await page.evaluate(async () => {
    const apiModule = "/src/editor/api.ts";
    const { editorsFor } = await import(/* @vite-ignore */ apiModule);
    return editorsFor("/dev/acme-api/README.md")[0]?.view.state.doc.toString() ?? "";
  });
  expect(rawSource).toContain("[architecture.md](./docs/architecture.md)");
});

test("balances wide Markdown table columns in Preview Only and Live Preview", async ({ workbench: page }) => {
  const columns = Array.from({ length: 16 }, (_, i) => i);
  const sample = [
    "# Engine Comparison",
    "",
    "| Dimension | Option A: Dedicated Engine (`cluster-west-staging`) | Option B: Native Cloud Tables (`analytics-db.west`) |",
    "| --- | --- | --- |",
    "| **Query Latency** | **10–30 ms** dedicated (100% hot in worker RAM) | ~100–300 ms (and `< 10 ms` behind API cache) |",
    "| **Mergeable Sketches** | Native `AGGREGATE KEY` (`HLL_UNION`, `PERCENTILE_UNION`) | Native `hll_merge` + `merge_tdigest` |",
    "| **Self-Service Iteration** | Full DDL control in your own namespace today | Needs `infra-config` PR (`tables.tf`) for DB/Admin/Ingestor grants |",
    "| **Co-location & Ops** | Runs 1 FE + 1 BE + 200 GiB PVC in cluster (isolated DB) | **Zero DB ops**; co-located with `ClusterState`, `EventTelemetry.PartitionUsageByDirectory` (tombstones!), and `MetricsStore.AccountSummaryV3` |",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    "| Latency | `12.4 ms` |",
    "",
    "- A wide table in a list:",
    "",
    `  | ${columns.map((i) => `Heading${i}`).join(" | ")} |`,
    `  | ${columns.map(() => "---").join(" | ")} |`,
    `  | ${columns.map((i) => `some_long_value_${i}`).join(" | ")} |`,
    "",
  ].join("\n");

  await openSample(page, sample);

  const measure = (rootSelector: string) =>
    page.locator(rootSelector).evaluate((root) => {
      const [comp, small] = [...root.querySelectorAll("table")];
      const compCols = [...comp!.rows[0]!.cells].map((c) => Math.round(c.getBoundingClientRect().width));
      const compTotal = compCols.reduce((a, b) => a + b, 0);
      return {
        compBalanced: comp!.hasAttribute("data-col-balanced"),
        compCols,
        compRatios: compCols.map((w) => w / compTotal),
        overflow: root.scrollWidth - root.clientWidth,
        smallBalanced: small!.hasAttribute("data-col-balanced"),
      };
    });

  const previewSelector = '[role="document"][aria-label="Markdown preview"]';
  const liveSelector = '[data-markdown-rich-editor] [role="textbox"][aria-label="Rich Markdown editor"]';

  const previewBtn = page.getByRole("button", {
    name: "Preview Only",
    exact: true,
  });
  await previewBtn.click();
  await expect(page.locator(".cm-content")).toBeHidden();
  await expect(page.locator(previewSelector).locator("table")).toHaveCount(3);
  await expect
    .poll(async () => (await measure(previewSelector)).compCols.reduce((a, b) => a + b, 0))
    .toBeGreaterThan(800);

  const preview = await measure(previewSelector);
  expect(preview.compBalanced).toBe(true);
  expect(preview.smallBalanced).toBe(false);
  // The table in the list scrolls by itself, not the whole preview.
  expect(preview.overflow).toBe(0);
  expect(preview.compRatios[2]! - preview.compRatios[1]!).toBeLessThan(0.12);

  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  await expect(page.locator(liveSelector).locator("table")).toHaveCount(3);
  const live = await measure(liveSelector);
  expect(live.compBalanced).toBe(true);
  expect(live.smallBalanced).toBe(false);
  expect(live.compRatios[2]! - live.compRatios[1]!).toBeLessThan(0.12);
});

test("opens a link with Mod+Click in Live Preview and keeps its URL", async ({ workbench: page }) => {
  const source = "Read [the `setup` guide](docs/setup.md) first.\n";
  await openSample(page, source);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  const rich = page.locator("[data-markdown-rich-editor]");
  const link = rich.locator("a", { hasText: "guide" });
  await expect(link).toBeVisible();
  await page.evaluate(async () => {
    const contributionsPath = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    const opened: string[] = [];
    Object.assign(window, { opened });
    editorService().openFile = async (path: string) => void opened.push(path);
  });
  const opened = () => page.evaluate(() => (window as unknown as { opened: string[] }).opened);
  const text = () =>
    page.evaluate(async () => {
      const apiPath = "/src/editor/api.ts";
      const { editorsFor } = await import(/* @vite-ignore */ apiPath);
      return editorsFor("/dev/acme-api/README.md")[0].view.state.doc.toString();
    });

  await link.locator("code").click();
  await page.waitForTimeout(300);
  expect(await opened()).toEqual([]);
  expect(await text()).toBe(source);

  await link.locator("code").click({ modifiers: ["ControlOrMeta"] });
  await expect.poll(opened).toEqual(["/dev/acme-api/docs/setup.md"]);
  await expect(link).toHaveAttribute("href", "docs/setup.md");
  expect(await text()).toBe(source);
});

test("drags table column borders to resize across Preview Only, Split, and Live Preview, survives pane resize, supports keyboard, and scopes list table scroll", async ({
  workbench: page,
}) => {
  const sample = [
    "# Engine Comparison",
    "",
    "| Dimension | Option A: Dedicated Engine | Option B: Native Cloud Tables |",
    "| --- | --- | --- |",
    "| **Query Latency** | **10–30 ms** dedicated (100% hot in worker RAM) | ~100–300 ms (and `< 10 ms` behind API cache) |",
    "| **Co-location & Ops** | Runs 1 FE + 1 BE + 200 GiB PVC (isolated DB) | **Zero DB ops**; co-located with `ClusterState`, `EventTelemetry.PartitionUsageByDirectory` (tombstones!), and `MetricsStore.AccountSummaryV3` |",
    "",
    "- Table inside a list:",
    "",
    "  | Service | Endpoint | Notes |",
    "  | --- | --- | --- |",
    "  | API | `/v1/items` | Primary gateway |",
    "",
  ].join("\n");

  await openSample(page, sample);

  const measureCols = (rootSelector: string, index = 0) =>
    page
      .locator(rootSelector)
      .locator("table")
      .nth(index)
      .evaluate((table: HTMLTableElement) => {
        const cells = [...table.rows[0]!.cells];
        return {
          widths: cells.map((c) => Math.round(c.getBoundingClientRect().width)),
          rights: cells.map((c) => c.getBoundingClientRect().right),
          midY: table.getBoundingClientRect().top + table.getBoundingClientRect().height / 2,
          resized: table.dataset.colResized ?? null,
          balanced: table.hasAttribute("data-col-balanced"),
          colgroupCount: table.querySelectorAll(":scope > colgroup > col").length,
          scrollWrapperOwned: table.parentElement?.getAttribute("data-table-scroll") ?? null,
        };
      });

  // 1) Preview Only: table starts auto-balanced; dragging divider between Option A (col 1) and Option B (col 2) rightward by 120px switches it cleanly to user-resized.
  const previewSelector = '[role="document"][aria-label="Markdown preview"]';
  const previewBtn = page.getByRole("button", { name: "Preview Only", exact: true });
  await previewBtn.click();
  await expect(previewBtn).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".cm-content")).toBeHidden();
  await expect(page.locator(previewSelector).locator("table")).toHaveCount(2);
  await expect
    .poll(async () => (await measureCols(previewSelector)).widths.reduce((a, b) => a + b, 0))
    .toBeGreaterThan(800);

  const initial = await measureCols(previewSelector);
  expect(initial.balanced).toBe(true);
  expect(initial.resized).toBeNull();

  await page.mouse.move(initial.rights[1]!, initial.midY);
  const previewHandle = page.locator("[data-table-col-handle]").first();
  await expect(previewHandle).toHaveAttribute("data-active", "true");
  await page.mouse.down();
  await page.mouse.move(initial.rights[1]! + 120, initial.midY, { steps: 6 });
  await page.mouse.up();

  const afterPreviewDrag = await measureCols(previewSelector);
  expect(afterPreviewDrag.resized).toBe("fill");
  expect(afterPreviewDrag.balanced).toBe(false);
  expect(afterPreviewDrag.colgroupCount).toBe(3);
  expect(Math.abs(afterPreviewDrag.widths[0]! - initial.widths[0]!)).toBeLessThanOrEqual(3);
  expect(afterPreviewDrag.widths[1]!).toBeGreaterThan(initial.widths[1]! + 100);
  expect(afterPreviewDrag.widths[2]!).toBeLessThan(initial.widths[2]! - 100);

  // 1b) Balance -> drag -> resize the pane: ResizeObserver re-runs auto-balancing, which must skip the resized table and keep its colgroup & ratios intact.
  const draggedTotal = afterPreviewDrag.widths.reduce((a, b) => a + b, 0);
  const draggedRatio1 = afterPreviewDrag.widths[1]! / draggedTotal;
  const origViewport = page.viewportSize()!;
  await page.setViewportSize({ width: origViewport.width - 220, height: origViewport.height });
  await expect
    .poll(async () => (await measureCols(previewSelector)).widths.reduce((a, b) => a + b, 0))
    .toBeLessThan(draggedTotal - 120);
  const afterPaneShrink = await measureCols(previewSelector);
  expect(afterPaneShrink.resized).toBe("fill");
  expect(afterPaneShrink.colgroupCount).toBe(3);
  const shrinkTotal = afterPaneShrink.widths.reduce((a, b) => a + b, 0);
  expect(Math.abs(afterPaneShrink.widths[1]! / shrinkTotal - draggedRatio1)).toBeLessThan(0.02);

  await page.setViewportSize(origViewport);
  await expect
    .poll(async () => (await measureCols(previewSelector)).widths.reduce((a, b) => a + b, 0))
    .toBeGreaterThan(draggedTotal - 20);
  const afterPaneRestore = await measureCols(previewSelector);
  expect(afterPaneRestore.resized).toBe("fill");
  expect(afterPaneRestore.colgroupCount).toBe(3);
  expect(Math.abs(afterPaneRestore.widths[1]! - afterPreviewDrag.widths[1]!)).toBeLessThanOrEqual(4);

  // 2) Dragging a table inside a list wider than the pane wraps it in its own scroll block so the preview never scrolls sideways.
  const listTableBefore = await measureCols(previewSelector, 1);
  await page.mouse.move(listTableBefore.rights[2]!, listTableBefore.midY);
  await page.mouse.down();
  await page.mouse.move(listTableBefore.rights[2]! + 900, listTableBefore.midY, { steps: 6 });
  await page.mouse.up();

  const listTableAfter = await measureCols(previewSelector, 1);
  expect(listTableAfter.resized).toBe("px");
  expect(listTableAfter.scrollWrapperOwned).toBe("owned");
  const previewOverflow = await page.locator(previewSelector).evaluate((root) => root.scrollWidth - root.clientWidth);
  expect(previewOverflow).toBe(0);

  // 3) Switching to Live Preview keeps the same custom proportions and leaves the `.md` source untouched.
  const liveSelector = '[data-markdown-rich-editor] [role="textbox"][aria-label="Rich Markdown editor"]';
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  await expect(page.locator(liveSelector).locator("table")).toHaveCount(2);

  const inLive = await measureCols(liveSelector);
  expect(inLive.resized).toBe("fill");
  expect(Math.abs(inLive.widths[1]! - afterPreviewDrag.widths[1]!)).toBeLessThanOrEqual(4);
  expect(Math.abs(inLive.widths[2]! - afterPreviewDrag.widths[2]!)).toBeLessThanOrEqual(4);

  const docAfterResize = await page.evaluate(async () => {
    const apiModule = "/src/editor/api.ts";
    const { editorsFor } = await import(/* @vite-ignore */ apiModule);
    return editorsFor("/dev/acme-api/README.md")[0]?.view.state.doc.toString() ?? "";
  });
  expect(docAfterResize).toBe(sample);

  // 4) Pressing Escape mid-drag in Live Preview cancels and reverts widths.
  await page.mouse.move(inLive.rights[1]!, inLive.midY);
  await page.mouse.down();
  await page.mouse.move(inLive.rights[1]! - 80, inLive.midY, { steps: 4 });
  await page.keyboard.press("Escape");
  await page.mouse.up();

  const afterEscape = await measureCols(liveSelector);
  expect(Math.abs(afterEscape.widths[1]! - inLive.widths[1]!)).toBeLessThanOrEqual(3);

  // 4b) Editing a header in Live Preview keeps the widths.
  await page.locator(liveSelector).locator("th").first().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" X");
  await expect(page.locator(liveSelector).locator("th").first()).toHaveText("Dimension X");
  const afterHeaderEdit = await measureCols(liveSelector);
  expect(afterHeaderEdit.resized).toBe("fill");
  expect(Math.abs(afterHeaderEdit.widths[1]! - inLive.widths[1]!)).toBeLessThanOrEqual(3);

  // 5) Dragging in Live Preview updates widths and syncs proportionally to Editor and Preview split.
  await page.mouse.move(afterEscape.rights[1]!, afterEscape.midY);
  await page.mouse.down();
  await page.mouse.move(afterEscape.rights[1]! - 60, afterEscape.midY, { steps: 5 });
  await page.mouse.up();

  const afterLiveDrag = await measureCols(liveSelector);
  expect(afterLiveDrag.widths[1]!).toBeLessThan(afterEscape.widths[1]! - 40);
  const liveTotal = afterLiveDrag.widths.reduce((a, b) => a + b, 0);
  const liveCol1Ratio = afterLiveDrag.widths[1]! / liveTotal;

  await page.getByRole("button", { name: "Editor and Preview", exact: true }).click();
  await expect(page.locator(previewSelector).locator("table")).toHaveCount(2);
  const inSplit = await measureCols(previewSelector);
  expect(inSplit.resized).toBe("fill");
  const splitTotal = inSplit.widths.reduce((a, b) => a + b, 0);
  expect(Math.abs(inSplit.widths[1]! / splitTotal - liveCol1Ratio)).toBeLessThan(0.02);

  // 6) Keyboard focus on the column handle resizes with ArrowRight and resets cleanly back to auto-balanced with Delete.
  const splitHandle = page.locator("[data-table-col-handle]").first();
  await expect(splitHandle).toHaveAttribute("tabindex", "0");
  await splitHandle.focus();
  await expect(splitHandle).toHaveAttribute("data-active", "true");
  const beforeKey = await measureCols(previewSelector);
  await page.keyboard.press("ArrowRight");
  const afterKey = await measureCols(previewSelector);
  expect(afterKey.widths[0]!).toBeGreaterThan(beforeKey.widths[0]! + 10);

  // Down picks the next border; the tables take a single Tab stop.
  await page.keyboard.press("ArrowDown");
  await expect(splitHandle).toHaveAttribute("data-column-divider", "1");
  await page.keyboard.press("Tab");
  await expect(splitHandle).not.toBeFocused();
  await splitHandle.focus();

  await page.keyboard.press("Delete");
  const afterKeyReset = await measureCols(previewSelector);
  expect(afterKeyReset.resized).toBeNull();
  expect(afterKeyReset.balanced).toBe(true);
});

test("opens Find in Preview with Cmd+F in Live Preview, steps matches, and closes with Escape", async ({
  workbench: page,
}) => {
  const sample = [
    "# Live Preview Find",
    "",
    "The first **needle** lives in the intro paragraph.",
    "",
    "| Column | Value |",
    "| :--- | :--- |",
    "| Match | Second needle in table |",
    "",
    "```ts",
    'const third = "needle";',
    "```",
    "",
  ].join("\n");

  await openSample(page, sample);
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  const rich = page.locator('[data-markdown-rich-editor] [role="textbox"][aria-label="Rich Markdown editor"]');
  await expect(rich).toBeVisible();

  // Cmd+F works immediately in Live Preview (even before clicking inside prose) and opens Find in Preview.
  await page.keyboard.press("Meta+f");
  const findInput = page.getByRole("textbox", { name: "Find in Preview" });
  await expect(findInput).toBeVisible();
  await expect(findInput).toBeFocused();

  await findInput.fill("needle");
  await expect(page.locator("[data-markdown-rich-editor]")).toContainText("1/3");

  // Verify CSS Custom Highlights are active in Live Preview.
  const highlightCounts = await page.evaluate(() => ({
    current: CSS.highlights.get("markdown-preview-find-current")?.size ?? 0,
    others: CSS.highlights.get("markdown-preview-find")?.size ?? 0,
  }));
  expect(highlightCounts).toEqual({ current: 1, others: 2 });

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/live-preview-find-light.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themeModule = "/src/workbench/theme.ts";
      const { setTheme } = await import(/* @vite-ignore */ themeModule);
      await setTheme("dark");
    });
    await page.screenshot({ path: `${EVIDENCE}/live-preview-find-dark.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themeModule = "/src/workbench/theme.ts";
      const { setTheme } = await import(/* @vite-ignore */ themeModule);
      await setTheme("light");
    });
  }

  // Enter steps to the next match; Escape closes the bar and restores focus to the rich editor.
  await findInput.press("Enter");
  await expect(page.locator("[data-markdown-rich-editor]")).toContainText("2/3");

  await page.keyboard.press("Escape");
  await expect(findInput).toHaveCount(0);
  await expect(rich).toBeFocused();

  // Pressing Cmd+F again from inside the focused rich editor reopens the bar with the previous query.
  await page.keyboard.press("Meta+f");
  await expect(findInput).toBeVisible();
  await expect(findInput).toHaveValue("needle");
});
