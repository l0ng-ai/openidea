import { expect, openFromTree, test } from "./fixtures";

const LIVE_SAMPLE = [
  "# Live Preview Architecture",
  "",
  "Edit **bold**, *italic*, ~~strikethrough~~, `inline code`, and [OpenIDEA](https://example.com) directly in place.",
  "",
  "> Blockquotes stay clean and reveal syntax only at the caret.",
  "",
  "- [ ] Implement table cell navigation",
  "- [x] Support lossless Markdown editing",
  "",
  "---",
  "",
  "## Interactive Table",
  "",
  "| Dimension | OpenIDEA CM6 | Notes |",
  "| :--- | :---: | ---: |",
  "| **Source of truth** | `Text` buffer | Lossless diffs |",
  "| Tables | In-place cells | Floating toolbar |",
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
  "  Source[Raw Markdown] --> Live[CM6 Live Preview]",
  "```",
  "",
  "End of document.",
].join("\n");

const EVIDENCE = process.env.EVIDENCE;

test("supports in-place rich Live Preview editing across all 3 phases", async ({ workbench: page }) => {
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
        selection: { anchor: doc.indexOf("End of document.") },
      });
      ed.view.scrollDOM.scrollTop = 0;
    }
  }, LIVE_SAMPLE);

  if (EVIDENCE) {
    await page.getByRole("button", { name: "Editor Only", exact: true }).click();
    await page.locator(".cm-scroller").evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.screenshot({ path: `${EVIDENCE}/01-before-editor-only-light.png`, animations: "disabled" });
  }

  const liveBtn = page.getByRole("button", { name: "Live Preview", exact: true });
  await expect(liveBtn).toBeVisible();
  await liveBtn.click();
  await expect(liveBtn).toHaveAttribute("aria-pressed", "true");

  // Preview split pane is hidden while CM6 renders rich in-place Live Preview.
  await expect(page.getByRole("document", { name: "Markdown preview" })).toHaveCount(0);
  const cm = page.locator(".cm-editor.cm-md-live");
  await expect(cm).toBeVisible();
  await cm.locator(".cm-scroller").evaluate((el) => {
    el.scrollTop = 0;
  });

  // Phase 1: headings & inline formatting hide syntax delimiters when unfocused.
  await expect(cm.locator(".cm-md-h1")).toHaveText("Live Preview Architecture");
  await expect(cm.locator(".cm-md-strong").first()).toHaveText("bold");
  await expect(cm.locator(".cm-md-link").first()).toHaveText("OpenIDEA");

  // Phase 2: interactive task checkbox toggles the underlying Markdown document.
  const firstCheckbox = cm.locator("input.cm-md-task-checkbox").first();
  await expect(firstCheckbox).not.toBeChecked();
  await firstCheckbox.click();
  await expect(firstCheckbox).toBeChecked();

  // Phase 3: interactive GFM table renders in place; clicking a cell shows toolbar & edits losslessly.
  const table = cm.locator("table.cm-md-table");
  await table.scrollIntoViewIfNeeded();
  await expect(table).toBeVisible();
  const toolbar = cm.locator(".cm-md-table-toolbar");
  await expect(toolbar).toBeHidden();

  await table.locator('td[data-row="2"][data-col="1"]').click();
  await expect(toolbar).toBeVisible();

  const cellInput = table.locator("textarea.cm-md-table-input");
  await expect(cellInput).toBeVisible();
  await expect(cellInput).toHaveValue("In-place cells");
  await cellInput.fill("Editable cells");

  if (EVIDENCE) {
    await cm.locator(".cm-scroller").evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.screenshot({ path: `${EVIDENCE}/02-after-live-preview-light.png`, animations: "disabled" });
  }

  // Insert a row via floating toolbar and align active column right.
  await toolbar.getByRole("button", { name: "Insert Row", exact: true }).click();
  await expect(table.locator("tbody tr")).toHaveCount(3);
  await toolbar.getByRole("button", { name: "Align right", exact: true }).click();

  // Phase 2: KaTeX math & Mermaid render inline.
  await cm.locator(".cm-scroller").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await expect(cm.locator(".cm-md-math-inline .katex")).toBeVisible();
  await expect(cm.locator(".cm-md-math-block .katex")).toBeVisible();
  await expect(cm.locator(".cm-md-mermaid-output svg")).toBeVisible();

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/03-live-preview-math-mermaid-light.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(cm.locator(".cm-md-mermaid-output svg")).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/05-live-preview-math-mermaid-dark.png`, animations: "disabled" });
    await cm.locator(".cm-scroller").evaluate((el) => {
      el.scrollTop = 0;
    });
    await table.locator('td[data-row="2"][data-col="1"]').click();
    await expect(toolbar).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/04-after-live-preview-dark.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // Switching to Editor Only reveals the exact lossless Markdown changes.
  await page.getByRole("button", { name: "Editor Only", exact: true }).click();
  await expect(page.locator(".cm-editor.cm-md-live")).toHaveCount(0);
  const rawSource = await page.evaluate(async () => {
    const apiModule = "/src/editor/api.ts";
    const { editorsFor } = await import(/* @vite-ignore */ apiModule);
    return editorsFor("/dev/acme-api/README.md")[0]?.view.state.doc.toString() ?? "";
  });
  expect(rawSource).toContain("- [x] Implement table cell navigation");
  expect(rawSource).toContain("| Tables | Editable cells | Floating toolbar |");
  expect(rawSource).toContain("| :--- | ---: | ---: |");
  expect(rawSource).toContain("| **Source of truth** | `Text` buffer | Lossless diffs |");
});
