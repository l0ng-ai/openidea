import type { EditorView } from "@codemirror/view";
import type { Locator, Page } from "@playwright/test";
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

async function choosePreviewLayout(page: Page, layout: "Side by side" | "Stacked") {
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("textbox", { name: "Search settings" }).fill("Markdown");
  await settings.getByRole("treeitem", { name: "Markdown", exact: true, level: 2 }).click();
  const select = settings.getByRole("button", { name: "Preview layout", exact: true });
  await expect(select).toBeVisible();
  await select.click();
  await page.getByRole("option", { name: layout, exact: true }).click();
  await settings.getByRole("button", { name: "OK", exact: true }).click();
  await expect(settings).toBeHidden();
}

async function chooseSoftLineBreaks(page: Page, mode: "Standard Markdown" | "Break on single newline") {
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("textbox", { name: "Search settings" }).fill("Soft line breaks");
  await settings.getByRole("treeitem", { name: "Markdown", exact: true, level: 2 }).click();
  const select = settings.getByRole("button", { name: "Soft line breaks", exact: true });
  await expect(select).toBeVisible();
  await select.click();
  await page.getByRole("option", { name: mode, exact: true }).click();
  await settings.getByRole("button", { name: "OK", exact: true }).click();
  await expect(settings).toBeHidden();
}

async function ratio(editor: Locator, preview: Locator, axis: "height" | "width") {
  const [source, rendered] = await Promise.all([editor.boundingBox(), preview.boundingBox()]);
  return source![axis] / (source![axis] + rendered![axis]);
}

test("opens a repository version with all three read-only Markdown layouts", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const repo = "/dev/acme-api";
    const revision = "a".repeat(40);
    const path = "docs/history.md";
    const source = "# Committed heading\n\nThis text belongs to the selected commit.\n";
    const revisionInput = "/src/features/vcs/revisionInput.ts";
    const vcsStore = "/src/features/vcs/store.ts";
    const editorBackend = "/src/editor/core/backend.ts";
    const { openRevisionFile } = await import(revisionInput);
    const { useVcs } = await import(vcsStore);
    const { docBackend } = await import(editorBackend);

    docBackend().files.set(`${repo}/${path}`, "# Working copy heading\n");
    useVcs.setState({ root: repo });
    window.__ipc.handlers.lsp_virtual_document = ({ uri }) => {
      docBackend().files.set(uri, source);
      return {
        uri,
        text: source,
        title: "history.md",
        description: revision,
        languageId: "markdown",
        decompiled: false,
        encoding: "utf-8",
        hasBom: false,
        canReloadEncoding: true,
      };
    };
    openRevisionFile(repo, revision, path);
  });

  const editor = page.locator(".cm-content").filter({ hasText: "Committed heading" });
  const preview = page.getByRole("document", { name: "Markdown preview" });
  await expect(editor).toBeVisible();
  await expect(editor).toHaveAttribute("aria-readonly", "true");

  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect(editor).toBeHidden();
  await expect(preview.getByRole("heading", { name: "Committed heading", exact: true })).toBeVisible();
  await expect(preview).toContainText("This text belongs to the selected commit.");

  await page.getByRole("button", { name: "Editor and Preview", exact: true }).click();
  await expect(editor).toBeVisible();
  await expect(preview).toBeVisible();
  await editor.click();
  await page.keyboard.type("unexpected edit");
  await expect(editor).not.toContainText("unexpected edit");
  await expect(preview).not.toContainText("unexpected edit");

  await page.getByRole("button", { name: "Editor Only", exact: true }).click();
  await expect(editor).toBeVisible();
  await expect(preview).toBeHidden();
});

test("follows explicit Markdown anchors before generated heading IDs", async ({ workbench: page }) => {
  const source = [
    "[Reference](#ref-1) and [Heading](#ref-1-heading)",
    ...Array.from({ length: 30 }, (_, index) => `Paragraph ${index + 1}`),
    "## Ref 1",
    ...Array.from({ length: 30 }, (_, index) => `More text ${index + 1}`),
    '<a id="ref-1"></a>',
    "Reference text",
    ...Array.from({ length: 30 }, (_, index) => `Further text ${index + 1}`),
    "## Ref 1 heading",
  ].join("\n\n");
  await page.evaluate(async (source) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    const path = "/dev/acme-api/references.md";
    docBackend().files.set(path, source);
    await editorService().openFile(path);
  }, source);

  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  const preview = page.getByRole("document", { name: "Markdown preview" });
  const referenceText = preview.getByText("Reference text", { exact: true });
  const heading = preview.getByRole("heading", { name: "Ref 1 heading", exact: true });
  await expect(preview.locator('[id="ref-1"]')).toHaveCount(1);
  await expect(referenceText).not.toBeInViewport();
  await preview.getByRole("link", { name: "Reference", exact: true }).click();
  await expect(referenceText).toBeInViewport();
  await expect(heading).not.toBeInViewport();
  await preview.getByRole("link", { name: "Heading", exact: true }).click();
  await expect(heading).toBeInViewport();
});

test("finds rendered text in Markdown Preview Only", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    const path = "/dev/acme-api/preview-find.md";
    docBackend().files.set(
      path,
      [
        "# Search",
        "A **blue** foxglove.",
        ...Array.from({ length: 40 }, (_, index) => `Paragraph ${index + 1}`),
        "A second Blue foxglove.",
        "[Reference](#hidden-target)",
      ].join("\n\n"),
    );
    await editorService().openFile(path);
  });

  const replace = page.getByRole("search", { name: "Replace in file" });
  await page.getByRole("button", { name: "Editor Only", exact: true }).click();
  await page.locator(".cm-content").click();
  await page.keyboard.press("Meta+R");
  const sourceQuery = replace.getByRole("textbox", { name: "Find", exact: true });
  const replacement = replace.getByRole("textbox", { name: "Replace", exact: true });
  await sourceQuery.fill("Search");
  await replacement.fill("New heading");
  await page.getByRole("button", { name: "Editor and Preview", exact: true }).click();
  await expect(replace).toBeVisible();
  expect(await replace.evaluate((bar) => !!bar.closest("[data-panel]")?.querySelector(".cm-content"))).toBe(true);

  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  const preview = page.getByRole("document", { name: "Markdown preview" });
  await expect(preview).toBeVisible();
  await expect(replace).toBeHidden();
  await preview.focus();
  await page.keyboard.press("Meta+R");
  await expect(replace).toBeHidden();
  expect(
    await page.evaluate(async () => {
      const actions = "/src/platform/actions.ts";
      return (await import(actions)).executeAction("find.replaceInFile");
    }),
  ).toBe(false);

  await page.keyboard.press("Meta+F");
  const find = page.getByRole("search", { name: "Find in Preview" });
  const field = find.getByRole("textbox", { name: "Find in Preview" });
  const count = find.locator("[aria-live]");
  await expect(field).toBeFocused();
  await field.fill("blue foxglove");
  await expect(count).toHaveText("1/2");
  const second = preview.getByText("A second Blue foxglove.", { exact: true });
  await expect(second).not.toBeInViewport();
  await field.press("Enter");
  await expect(count).toHaveText("2/2");
  await expect(second).toBeInViewport();
  await field.press("Shift+Enter");
  await expect(count).toHaveText("1/2");
  await field.press("Meta+g");
  await expect(count).toHaveText("2/2");
  await preview.focus();
  await page.keyboard.press("Meta+Shift+g");
  await expect(count).toHaveText("1/2");
  await find.getByRole("button", { name: "Match Case", exact: true }).click();
  await expect(count).toHaveText("1/1");
  await find.getByRole("button", { name: "Match Case", exact: true }).click();
  await find.getByRole("button", { name: "Regex", exact: true }).click();
  await field.fill("blue fox(glove");
  await expect(count).toHaveText("Bad regex");
  await field.fill("blue fox\\w+");
  await expect(count).toHaveText("1/2");
  await find.getByRole("button", { name: "Regex", exact: true }).click();
  await field.fill("hidden-target");
  await expect(count).toHaveText("0 results");
  await field.press("Escape");
  await expect(find).toBeHidden();
  await expect(replace).toBeHidden();
  await expect(preview).toBeFocused();
  await page.keyboard.press("Meta+F");
  await expect(field).toBeFocused();

  await page.getByRole("button", { name: "Editor Only", exact: true }).click();
  await expect(find).toBeHidden();
  await expect(sourceQuery).toHaveValue("Search");
  await expect(replacement).toHaveValue("New heading");
  await page.keyboard.press("Meta+F");
  await expect(replace).toBeHidden();
  const sourceFind = page.getByRole("search", { name: "Find in file" });
  const sourceField = sourceFind.getByRole("textbox", { name: "Find", exact: true });
  await sourceField.fill("second");
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect(sourceFind).toBeHidden();
  await expect(find).toBeHidden();
  await page.getByRole("button", { name: "Editor Only", exact: true }).click();
  await expect(sourceField).toHaveValue("second");
  await sourceField.press("Escape");
  await expect(sourceFind).toBeHidden();
});

test("finds in the focused pane of a Markdown split", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    const path = "/dev/acme-api/split-find.md";
    docBackend().files.set(path, "# Search\n\nA **blue** foxglove.\n\nA second blue foxglove.");
    await editorService().openFile(path);
  });

  await page.getByRole("button", { name: "Editor and Preview", exact: true }).click();
  const editor = page.locator(".cm-content");
  const preview = page.getByRole("document", { name: "Markdown preview" });
  const sourceReplace = page.getByRole("search", { name: "Replace in file" });
  const sourceFind = page.getByRole("search", { name: "Find in file" });
  const sourceField = sourceFind.getByRole("textbox", { name: "Find", exact: true });
  const previewFind = page.getByRole("search", { name: "Find in Preview" });
  const previewField = previewFind.getByRole("textbox", { name: "Find in Preview" });

  await preview.getByText("A blue foxglove.", { exact: true }).click();
  await expect(preview).toBeFocused();
  await page.keyboard.press("Meta+R");
  await expect(sourceReplace).toBeHidden();
  await expect(preview).toBeFocused();

  await editor.click();
  await page.keyboard.press("Meta+R");
  const replacementField = sourceReplace.getByRole("textbox", { name: "Replace", exact: true });
  await expect(replacementField).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sourceReplace).toBeHidden();
  await page.keyboard.press("Meta+F");
  await expect(sourceField).toBeFocused();
  await sourceField.fill("Search");

  await preview.getByText("A blue foxglove.", { exact: true }).click();
  await page.keyboard.press("Meta+F");
  await expect(previewField).toBeFocused();
  await page.keyboard.press("Meta+R");
  await expect(sourceReplace).toBeHidden();
  await expect(previewField).toBeFocused();
  await previewField.fill("blue foxglove");
  await expect(previewFind.locator("[aria-live]")).toHaveText("1/2");
  await previewField.press("Enter");
  await expect(previewFind.locator("[aria-live]")).toHaveText("2/2");
  await expect(sourceField).toHaveValue("Search");

  await previewField.press("Escape");
  await expect(previewFind).toBeHidden();
  await expect(preview).toBeFocused();
  await expect(sourceField).toHaveValue("Search");
  await editor.focus();
  await page.keyboard.press("Meta+F");
  await expect(sourceField).toBeFocused();
});

test("a reassigned Replace shortcut still runs in the Markdown preview", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const actionsPath = "/src/platform/actions.ts";
    const keymapPath = "/src/platform/keymap.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    const { onActionExecuted } = await import(actionsPath);
    const { useKeymap } = await import(keymapPath);
    const path = "/dev/acme-api/replace-override.md";
    docBackend().files.set(path, "# Preview keyboard shortcuts");
    await editorService().openFile(path);
    useKeymap.setState({ overrides: { "file.save": ["Meta+R"] } });
    onActionExecuted((id: string) => {
      if (id === "file.save") document.body.dataset.saved = "true";
    });
  });
  await page.getByRole("button", { name: "Editor and Preview", exact: true }).click();
  const preview = page.getByRole("document", { name: "Markdown preview" });
  await preview.getByRole("heading", { name: "Preview keyboard shortcuts" }).click();
  await expect(preview).toBeFocused();
  await page.keyboard.press("Meta+R");
  await expect(page.locator("body")).toHaveAttribute("data-saved", "true");
  await expect(page.getByRole("search", { name: "Replace in file" })).toBeHidden();
});

test("keeps unchanged preview blocks mounted while their source lines move", async ({ workbench: page }) => {
  const path = "/dev/acme-api/incremental-markdown.md";
  const workerCounts = await page.evaluateHandle(() => {
    const counts = { started: 0, stopped: 0 };
    const BrowserWorker = window.Worker;
    window.Worker = class extends BrowserWorker {
      private readonly tracksPreview: boolean;

      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        this.tracksPreview = String(url).includes("/preview.worker.ts");
        if (this.tracksPreview) counts.started++;
      }

      terminate() {
        if (this.tracksPreview) counts.stopped++;
        super.terminate();
      }
    };
    return counts;
  });
  await page.evaluate(async (path) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    docBackend().files.set(path, "Edit this paragraph.\n\nKeep this paragraph.\n");
    await editorService().openFile(path);
  }, path);

  const preview = page.getByRole("document", { name: "Markdown preview" });
  const unchanged = preview.getByText("Keep this paragraph.", { exact: true });
  await expect(unchanged).toBeVisible();
  await expect(preview).toHaveAttribute("style", /--markdown-block-width:/);
  const widthChanges = await preview.evaluateHandle((el) => {
    const records: MutationRecord[] = [];
    const observer = new MutationObserver((changes) => records.push(...changes));
    observer.observe(el, { attributes: true, attributeFilter: ["style"], attributeOldValue: true });
    return { observer, records };
  });
  const previous = await unchanged.elementHandle();
  expect(await previous.evaluate((el) => el.parentElement?.getAttribute("data-line"))).toBe("2");

  await page.evaluate(async (path) => {
    const editorApi = "/src/editor/api.ts";
    const { editorsFor } = await import(editorApi);
    const { view } = editorsFor(path)[0];
    view.dispatch({ changes: { from: 0, to: 20, insert: "The edited paragraph.\n\nA new paragraph." } });
  }, path);

  await expect(preview.getByText("The edited paragraph.", { exact: true })).toBeVisible();
  const inserted = preview.getByText("A new paragraph.", { exact: true });
  await expect(inserted).toBeVisible();
  await expect(inserted.locator("..")).toHaveAttribute("data-in-viewport", "");
  expect(await unchanged.evaluate((el, previous) => el === previous, previous)).toBe(true);
  expect(await previous.evaluate((el) => el.parentElement?.getAttribute("data-line"))).toBe("4");
  const lostWidth = await widthChanges.evaluate(({ observer, records }) => {
    const changes = [...records, ...observer.takeRecords()];
    observer.disconnect();
    return changes.some((record) => !record.oldValue?.includes("--markdown-block-width:"));
  });
  expect(lostWidth).toBe(false);
  expect(await workerCounts.jsonValue()).toEqual({ started: 1, stopped: 0 });

  await openFromTree(page, "App.tsx");
  await expect.poll(() => workerCounts.jsonValue()).toEqual({ started: 1, stopped: 1 });
  await page.getByRole("tab", { name: /incremental-markdown\.md/ }).click();
  await expect(unchanged).toBeVisible();
  expect(await unchanged.evaluate((el, previous) => el === previous, previous)).toBe(true);
  expect(await workerCounts.jsonValue()).toEqual({ started: 1, stopped: 1 });
});

test("defers Mermaid while editing prose after leaving its fence", async ({ workbench: page }) => {
  const path = "/dev/acme-api/diagram.md";
  await page.evaluate(async (path) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    docBackend().files.set(
      path,
      "# Diagram\n\n~~~mermaid\nflowchart TD\nA[Start] --> B[Finish]\n~~~\n\nAfter the diagram.\n",
    );
    await editorService().openFile(path);
  }, path);

  const preview = page.getByRole("document", { name: "Markdown preview" });
  const drawing = preview.locator(".mermaid-output svg");
  await expect(drawing).toContainText("Finish");
  const originalDrawing = await drawing.elementHandle();

  await page.evaluate(async (path) => {
    const api = "/src/editor/api.ts";
    const { editorsFor } = await import(api);
    const { view } = editorsFor(path)[0];
    const line = view.state.doc.line(5);
    const from = line.from + line.text.indexOf("Finish");
    view.focus();
    view.dispatch({
      changes: { from, to: from + "Finish".length, insert: "Revised end" },
      selection: { anchor: from + "Revised end".length },
    });
  }, path);
  await page.waitForFunction(async (path) => {
    const liveModule = "/src/features/viewers/markdown/live.ts";
    const { useLiveMarkdown } = await import(liveModule);
    return useLiveMarkdown.getState()[path]?.text.line(5).text.includes("Revised end");
  }, path);
  await expect(preview.locator("[data-mermaid] pre code")).toContainText("Finish");
  expect(await drawing.evaluate((svg, original) => svg === original, originalDrawing)).toBe(true);

  await page.evaluate(async (path) => {
    const api = "/src/editor/api.ts";
    const { editorsFor } = await import(api);
    const { view } = editorsFor(path)[0];
    const line = view.state.doc.line(8);
    view.dispatch({ selection: { anchor: line.from } });
    view.dispatch({ changes: { from: line.from + "After ".length, insert: "editing " } });
  }, path);
  await expect(preview.getByText("After editing the diagram.", { exact: true })).toBeVisible();
  await expect(drawing).toContainText("Finish");

  await preview.focus();
  await expect(drawing).toContainText("Revised end");
});

test("copies fenced Markdown code with hover or keyboard in both preview layouts", async ({
  workbench: page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const bash = "  printf '%s\\n' '<&>'\n\n  echo done";
  const python = "if True:\n    print('hello')";
  const plain = "first\n\n  second";
  const mermaid = "flowchart TD\n    A --> B";
  const source = [
    "# Examples",
    "```bash\n\n" + bash + "\n\n```",
    "- Python\n\n  ~~~python\n  " + python.replace("\n", "\n  ") + "\n  ~~~",
    "```\n" + plain + "  \n```",
    "    indented code",
    '<pre data-markdown-fence><code class="language-bash">raw HTML</code></pre>',
    "```mermaid\n" + mermaid + "\n```",
  ].join("\n\n");
  await page.evaluate(async (source) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    const path = "/dev/acme-api/code-examples.md";
    docBackend().files.set(path, source);
    await editorService().openFile(path);
  }, source);

  const preview = page.getByRole("document", { name: "Markdown preview" });
  const copies = preview.getByRole("button", { name: /^(Copy Code|Copied!)$/ });
  // Windows clipboard reads expose CRLF; keep all code whitespace except that platform newline spelling.
  const readClipboard = () => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n"));
  await expect(copies).toHaveCount(4);
  await expect(preview.locator("pre")).toHaveCount(6);
  await page.mouse.move(0, 0);
  await expect(copies.first()).toHaveCSS("opacity", "0");
  await preview.locator("pre").first().hover();
  await expect(copies.first()).toHaveCSS("opacity", "1");
  await copies.first().click();
  await expect(copies.first()).toHaveAccessibleName("Copied!");
  await expect.poll(readClipboard).toBe(bash);
  await expect(copies.first()).toHaveAccessibleName("Copy Code");

  await page.mouse.move(0, 0);
  await copies.first().focus();
  await page.keyboard.press("Tab");
  // Only the shell block can run; its button follows Copy Code.
  const run = preview.getByRole("button", { name: "Run in Terminal", exact: true });
  await expect(run).toHaveCount(1);
  await expect(run).toBeFocused();
  await expect(run).toHaveCSS("opacity", "1");
  await page.keyboard.press("Tab");
  await expect(copies.nth(1)).toBeFocused();
  await expect(copies.nth(1)).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");
  await expect.poll(readClipboard).toBe(python);

  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect(copies).toHaveCount(4);
  await preview.locator("pre").nth(2).hover();
  await copies.nth(2).click();
  await expect.poll(readClipboard).toBe(plain);
  const diagram = preview.locator('[data-mermaid-state="ok"]');
  await expect(diagram.getByRole("button", { name: "Full screen", exact: true })).toBeVisible();
  await diagram.hover();
  await diagram.getByRole("button", { name: "Copy Code", exact: true }).click();
  await expect.poll(readClipboard).toBe(mermaid);
  await page.getByRole("button", { name: "Editor and Preview", exact: true }).click();
  await expect(copies).toHaveCount(4);
});

test("keeps the preview block width while switching layouts", async ({ workbench: page }) => {
  await openFromTree(page, "README.md");
  const preview = page.getByRole("document", { name: "Markdown preview" });
  const width = () =>
    preview.evaluate((el) => Number.parseFloat((el as HTMLElement).style.getPropertyValue("--markdown-block-width")));
  await expect.poll(width).toBeGreaterThan(0);
  const splitWidth = await width();
  const widthChanges = await preview.evaluateHandle((el) => {
    const records: MutationRecord[] = [];
    const observer = new MutationObserver((changes) => records.push(...changes));
    observer.observe(el, { attributes: true, attributeFilter: ["style"], attributeOldValue: true });
    return { observer, records };
  });

  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect.poll(width).toBeGreaterThan(splitWidth);
  await page.getByRole("button", { name: "Editor and Preview", exact: true }).click();
  await expect.poll(width).toBeCloseTo(splitWidth, 0);

  const lostWidth = await widthChanges.evaluate(({ observer, records }) => {
    const changes = [...records, ...observer.takeRecords()];
    observer.disconnect();
    return changes.some((record) => !record.oldValue?.includes("--markdown-block-width:"));
  });
  expect(lostWidth).toBe(false);
});

test("Markdown settings can stack the preview and remember each direction's split", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 980, height: 760 });
  await page.evaluate(() =>
    localStorage.setItem("openidea.markdown.split", JSON.stringify({ editor: 65, preview: 35 })),
  );
  const editor = await openFromTree(page, "README.md");
  const preview = page.getByRole("document", { name: "Markdown preview" });
  const divider = page.getByRole("separator", { name: "Resize Markdown preview" });
  await expect(divider).toHaveAttribute("aria-orientation", "vertical");
  await expect.poll(() => ratio(editor, preview, "width")).toBeCloseTo(0.65, 2);

  await choosePreviewLayout(page, "Stacked");
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal");
  const source = (await editor.boundingBox())!;
  const rendered = (await preview.boundingBox())!;
  expect(rendered.y).toBeGreaterThanOrEqual(source.y + source.height);
  expect(rendered.x).toBeCloseTo(source.x, 0);
  expect(rendered.width).toBeCloseTo(source.width, 0);
  await expect.poll(() => ratio(editor, preview, "height")).toBeCloseTo(0.5, 2);

  await divider.press("ArrowUp");
  await expect.poll(() => ratio(editor, preview, "height")).toBeLessThan(0.49);
  const stackedRatio = await ratio(editor, preview, "height");

  await choosePreviewLayout(page, "Side by side");
  await expect(divider).toHaveAttribute("aria-orientation", "vertical");
  await expect.poll(() => ratio(editor, preview, "width")).toBeCloseTo(0.65, 2);
  await choosePreviewLayout(page, "Stacked");
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal");
  await expect.poll(() => ratio(editor, preview, "height")).toBeCloseTo(stackedRatio, 2);

  await page.getByRole("button", { name: "Preview Only" }).click();
  await expect(preview).toBeVisible();
  await expect(divider).toBeHidden();
  await page.getByRole("button", { name: "Editor and Preview" }).click();
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal");
  await expect.poll(() => ratio(editor, preview, "height")).toBeCloseTo(stackedRatio, 2);
});

test("Markdown soft line breaks setting updates open previews and survives tab switches", async ({
  workbench: page,
}) => {
  const path = "/dev/acme-api/soft-breaks.md";
  const source = "First line\nSecond line\nThird line\n\nHard one  \nHard two\n\nSecond paragraph\n";
  await page.evaluate(
    async ({ path, source }) => {
      const backendPath = "/src/editor/core/backend.ts";
      const servicePath = "/src/workbench/contributions.ts";
      const { docBackend } = await import(backendPath);
      const { editorService } = await import(servicePath);
      docBackend().files.set(path, source);
      await editorService().openFile(path);
    },
    { path, source },
  );

  const preview = page.getByRole("document", { name: "Markdown preview" });
  const paragraphs = preview.locator("p");
  await expect(paragraphs).toHaveCount(3);
  await expect(paragraphs.nth(0).locator("br")).toHaveCount(0);
  await expect(paragraphs.nth(1).locator("br")).toHaveCount(1);

  await chooseSoftLineBreaks(page, "Break on single newline");
  await expect(paragraphs).toHaveCount(3);
  await expect(paragraphs.nth(0).locator("br")).toHaveCount(2);
  await expect(paragraphs.nth(1).locator("br")).toHaveCount(1);

  await openFromTree(page, "App.tsx");
  await page.getByRole("tab", { name: /soft-breaks\.md/ }).click();
  await expect(paragraphs.nth(0).locator("br")).toHaveCount(2);

  await chooseSoftLineBreaks(page, "Standard Markdown");
  await expect(paragraphs.nth(0).locator("br")).toHaveCount(0);
  await expect(paragraphs.nth(1).locator("br")).toHaveCount(1);
});

test("wrapped Markdown uses the source pane width beside the preview", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "README.md");
  const content = editor.locator(".cm-content");
  await content.click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText("# Example\n\n" + "x ".repeat(320));
  await expect(content).toHaveClass(/cm-lineWrapping/);
  const paragraph = content.locator(".cm-line").filter({ hasText: "x x x" });
  const corner = editor.getByRole("toolbar", { name: "Inspections" });
  await expect(corner).toBeVisible();

  for (const width of [1100, 1400]) {
    await page.setViewportSize({ width, height: 780 });
    await expect
      .poll(() =>
        paragraph.evaluate((line) => {
          const range = document.createRange();
          range.selectNodeContents(line);
          const right = Math.max(...Array.from(range.getClientRects(), (rect) => rect.right));
          const overview = line.closest(".cm-editor")!.querySelector(".cm-openidea-overview")!;
          const lane = overview.getBoundingClientRect();
          const gap = lane.left - right;
          return {
            padding: parseFloat(getComputedStyle(line).paddingRight) - lane.width,
            textFits: gap >= 0 && gap < 20,
          };
        }),
      )
      .toEqual({ padding: 0, textFits: true });
  }

  await page.getByRole("button", { name: "Editor Only", exact: true }).click();
  await expect
    .poll(() => paragraph.evaluate((line) => parseFloat(getComputedStyle(line).paddingRight)))
    .toBeGreaterThan(40);
});

async function openStickySettings(page: Page) {
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("textbox", { name: "Search settings" }).fill("Sticky Lines");
  await settings.getByRole("treeitem", { name: "Sticky Lines", exact: true }).click();
  return settings;
}

test("applies the Markdown sticky-lines setting to an open editor", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    const path = "/dev/acme-api/headings.md";
    const source = "# Overview\n\n" + "Paragraph text.\n\n".repeat(120);
    docBackend().files.set(path, source);
    await editorService().openFile(path);
  });
  const preview = page.getByRole("document", { name: "Markdown preview" });
  const heading = preview.getByRole("heading", { name: "Overview" });
  await expect(heading).toBeVisible();
  const editor = page.locator(".cm-editor:visible");
  await editor.locator(".cm-content").evaluate(async (el) => {
    const module = "/src/editor/core/cm/folding.ts";
    const { setBackendFolds } = await import(module);
    const view = (el as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
    // Supply the section fold produced by the desktop Markdown parser.
    view.dispatch({
      effects: setBackendFolds.of([{ start_line: 0, end_line: view.state.doc.lines - 1, kind: "region" }]),
    });
    view.focus();
    view.scrollDOM.scrollTop = 600;
  });
  const pinned = editor.locator(".cm-openidea-stickyLine").filter({ hasText: "Overview" });
  await expect(pinned).toBeVisible();
  const checkbox = page.getByRole("checkbox", { name: "Markdown" });
  let settings = await openStickySettings(page);
  await expect(checkbox).toBeChecked();
  await checkbox.uncheck();
  await settings.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(pinned).toBeVisible();
  settings = await openStickySettings(page);
  await checkbox.uncheck();
  await settings.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(editor.locator(".cm-openidea-sticky")).toHaveCount(0);
  await settings.getByRole("button", { name: "OK", exact: true }).click();
  await expect(heading).toBeAttached();
  settings = await openStickySettings(page);
  await expect(checkbox).not.toBeChecked();
  await checkbox.check();
  await settings.getByRole("button", { name: "OK", exact: true }).click();
});

async function openSections(page: Page, mode: "Preview Only" | "Editor Only" | "Editor and Preview") {
  const target = "Section 30";
  await page.setViewportSize({ width: 1100, height: 760 });
  const line = await page.evaluate(async (title) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    const path = "/dev/acme-api/sections.md";
    const paragraph = "Wrapping changes the height of this paragraph when the docked pane closes. ".repeat(11);
    const sections = Array.from({ length: 65 }, (_, i) => `## Section ${i}\n\n${paragraph}\n\n`);
    const source = sections.join("");
    docBackend().files.set(path, source);
    await editorService().openFile(path);
    return source.split("\n").indexOf(`## ${title}`);
  }, target);
  await page.getByRole("button", { name: mode, exact: true }).click();
  await stubDesktop(page);
  await page.evaluate(
    async ({ name, line }) => {
      const pos = { line, col: 3 };
      window.__ipc.handlers.doc_outline = () => [
        {
          name,
          kind: "key",
          range: { start: { line, col: 0 }, end: { line: line + 2, col: 0 } },
          selection_range: { start: pos, end: pos },
          children: [],
        },
      ];
      const path = "/src/workbench/toolwindows/store.ts";
      const { moveToolWindow, setToolWindowSize, showToolWindow } = await import(path);
      moveToolWindow("structure", "right");
      setToolWindowSize("right", 330);
      showToolWindow("structure", true);
    },
    { name: target, line },
  );
  const panel = page.getByRole("region", { name: "Structure", exact: true });
  const stripe = page.locator('[data-stripe-button="structure"]');
  return { target, line, panel, stripe };
}

const position = (heading: Locator) =>
  heading.evaluate((el) => {
    const preview = el.closest('[aria-label="Markdown preview"]')!;
    return { y: el.getBoundingClientRect().top - preview.getBoundingClientRect().top, width: preview.clientWidth };
  });

const settled = (preview: Locator) =>
  preview.evaluate((el) => {
    const style = getComputedStyle(el);
    const width = el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return Math.abs(width - parseFloat(style.getPropertyValue("--markdown-block-width")));
  });

test("scrolls either pane of a Markdown split with the other", async ({ workbench: page }) => {
  await openSections(page, "Editor and Preview");
  const source = page.locator(".cm-content:visible");
  const preview = page.getByRole("document", { name: "Markdown preview" });
  // The section at the top of each pane, with the progress to the next one.
  const sourceSection = () =>
    source.evaluate((el) => {
      const view = (el as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
      const y = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
      const section = Math.floor((view.state.doc.lineAt(view.lineBlockAtHeight(y).from).number - 1) / 4);
      const top = (n: number) =>
        view.lineBlockAt(view.state.doc.line(Math.min(n * 4 + 1, view.state.doc.lines)).from).top;
      return section + (y - top(section)) / (top(section + 1) - top(section));
    });
  const previewSection = () =>
    preview.evaluate((el) => {
      const tops = [...el.querySelectorAll("h2")].map(
        (h) => h.getBoundingClientRect().top - el.getBoundingClientRect().top,
      );
      const section = Math.max(
        0,
        tops.findLastIndex((top) => top <= 1),
      );
      return section - tops[section]! / ((tops[section + 1] ?? el.scrollHeight) - tops[section]!);
    });
  const wheelTo = async (pane: Locator, read: () => Promise<number>, section: number) => {
    const box = (await pane.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, 300);
    const start = await read();
    for (let i = 0; i < 60 && (start < section ? (await read()) < section : (await read()) > section); i++)
      await page.mouse.wheel(0, start < section ? 900 : -900);
  };
  const inStep = () =>
    expect.poll(async () => Math.abs((await sourceSection()) - (await previewSection()))).toBeLessThan(0.1);

  await wheelTo(preview, previewSection, 20);
  await inStep();
  expect(await sourceSection()).toBeGreaterThan(19);
  // The source that followed doesn't push the preview back.
  const offset = await preview.evaluate((el) => el.scrollTop);
  await page.waitForTimeout(300);
  expect(await preview.evaluate((el) => el.scrollTop)).toBe(offset);

  await wheelTo(page.locator(".cm-scroller:visible"), sourceSection, 26);
  await inStep();
  expect(await previewSection()).toBeGreaterThan(25);

  await preview.evaluate((el) => {
    el.addEventListener("scrollend", () => (el.dataset.scrollEnd = String(el.scrollTop)));
    (el as HTMLElement).focus();
  });
  await page.keyboard.press("End");
  await expect
    .poll(() => page.locator(".cm-scroller:visible").evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThanOrEqual(1);
  // Chromium drops a scroll key pressed before the previous key's scroll has ended.
  await expect
    .poll(() => preview.evaluate((el) => Number(el.dataset.scrollEnd) - (el.scrollHeight - el.clientHeight)))
    .toBeGreaterThanOrEqual(-1);
  await page.keyboard.press("Home");
  await expect.poll(() => page.locator(".cm-scroller:visible").evaluate((el) => el.scrollTop)).toBe(0);
});

test("keeps the Markdown reading position when toggling the right Structure stripe", async ({ workbench: page }) => {
  const { target, panel, stripe } = await openSections(page, "Preview Only");
  const preview = page.getByRole("document", { name: "Markdown preview" });
  const heading = preview.getByRole("heading", { name: target, exact: true });
  await expect.poll(() => settled(preview)).toBeLessThanOrEqual(1);
  const starting = await position(heading);
  await panel.getByRole("treeitem", { name: target, exact: true }).click();
  await expect.poll(async () => (await position(heading)).y).toBeGreaterThanOrEqual(-1);
  await expect.poll(async () => (await position(heading)).y).toBeLessThan(45);
  const before = await position(heading);
  expect(starting.y).toBeGreaterThan(before.y + 1000);
  await stripe.click();
  await expect(panel).toBeHidden();
  await expect.poll(async () => (await position(heading)).width).toBeGreaterThan(before.width + 200);
  await expect.poll(() => settled(preview)).toBeLessThanOrEqual(1);
  expect(Math.abs((await position(heading)).y - before.y)).toBeLessThanOrEqual(2);

  const readingHeading = preview.getByRole("heading", { name: "Section 35", exact: true });
  await readingHeading.evaluate((el) => {
    const preview = el.closest('[aria-label="Markdown preview"]')!;
    preview.scrollTop += el.getBoundingClientRect().top - preview.getBoundingClientRect().top + 12;
  });
  await expect.poll(async () => Math.abs((await position(readingHeading)).y + 12)).toBeLessThanOrEqual(1);
  await expect.poll(async () => (await position(heading)).y).toBeLessThan(-500);
  const reading = await position(readingHeading);
  await stripe.click();
  await expect(panel).toBeVisible();
  await expect.poll(async () => (await position(readingHeading)).width).toBeLessThan(reading.width - 200);
  await expect.poll(() => settled(preview)).toBeLessThanOrEqual(1);
  expect(Math.abs((await position(readingHeading)).y - reading.y)).toBeLessThanOrEqual(2);
});

for (const mode of ["Editor Only", "Editor and Preview"] as const) {
  test(`keeps wrapped Markdown in place when toggling Structure in ${mode}`, async ({ workbench: page }) => {
    const { target, line, panel, stripe } = await openSections(page, mode);
    const source = page.locator(".cm-content:visible");
    const preview = page.getByRole("document", { name: "Markdown preview" });
    const previewHeading = preview.getByRole("heading", { name: "Section 49", exact: true });
    const readSource = (pos: number | null = null) =>
      source.evaluate((el, pos) => {
        const view = (el as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
        const viewport = view.scrollDOM.getBoundingClientRect();
        const marker =
          pos ?? view.posAtCoords({ x: view.contentDOM.getBoundingClientRect().left + 1, y: viewport.top + 2 });
        const coords = marker !== null ? view.coordsAtPos(marker) : null;
        const markerLine = marker !== null ? view.state.doc.lineAt(marker) : null;
        const caret = view.state.selection.main.head;
        return {
          marker,
          caret: view.state.doc.lineAt(caret).number,
          markerLine: markerLine?.number,
          markerColumn: markerLine && marker !== null ? marker - markerLine.from : 0,
          y: coords ? coords.top - viewport.top : null,
          width: view.scrollDOM.clientWidth,
        };
      }, pos);
    const browseSource = (section: number, column: number) =>
      source.evaluate(
        (el, { section, column }) => {
          const view = (el as HTMLElement & { cmTile: { view: EditorView } }).cmTile.view;
          const line = view.state.doc.line(section * 4 + (column ? 3 : 1));

          // Release the previous reveal as a user scroll would, then jump to the test position.
          view.scrollDOM.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
          view.dispatch({
            effects: (view.constructor as typeof EditorView).scrollIntoView(line.from + column, {
              y: "start",
              yMargin: 0,
            }),
          });
        },
        { section, column },
      );
    await expect(source).toHaveClass(/cm-lineWrapping/);
    await panel.getByRole("treeitem", { name: target, exact: true }).click();
    await expect.poll(async () => (await readSource()).caret).toBe(line + 1);
    await browseSource(35, 500);
    await expect.poll(async () => (await readSource()).markerLine).toBe(35 * 4 + 3);
    if (mode === "Editor and Preview") {
      await expect.poll(() => settled(preview)).toBeLessThanOrEqual(1);
      await expect.poll(async () => (await position(previewHeading)).y).toBeGreaterThan(800);
      await previewHeading.evaluate((el) => {
        const preview = el.closest('[aria-label="Markdown preview"]')!;
        preview.scrollTop += el.getBoundingClientRect().top - preview.getBoundingClientRect().top + 12;
      });
      await expect.poll(async () => Math.abs((await position(previewHeading)).y + 12)).toBeLessThanOrEqual(1);
    }
    const before = await readSource();
    const reading = mode === "Editor and Preview" ? await position(previewHeading) : null;
    expect(before.markerColumn).toBeGreaterThan(200);
    expect(before.marker).not.toBeNull();
    expect(before.y).not.toBeNull();
    for (const open of [false, true, false, true]) {
      await stripe.click();
      await expect(stripe).toHaveAttribute("aria-pressed", String(open));
      if (!open) await expect.poll(async () => (await readSource()).width).toBeGreaterThan(before.width + 100);
      else await expect.poll(async () => (await readSource()).width).toBe(before.width);
      await expect
        .poll(async () => {
          const after = await readSource(before.marker);
          return after.y === null ? Infinity : Math.abs(after.y - before.y!);
        })
        .toBeLessThanOrEqual(2);
      expect((await readSource()).caret).toBe(line + 1);
      if (reading) {
        await expect.poll(() => settled(preview)).toBeLessThanOrEqual(1);
        expect(Math.abs((await position(previewHeading)).y - reading.y)).toBeLessThanOrEqual(2);
      }
    }
    if (mode === "Editor and Preview") {
      const followerHeading = preview.getByRole("heading", { name: "Section 52", exact: true });
      await browseSource(52, 0);
      await expect.poll(async () => Math.abs((await position(followerHeading)).y)).toBeLessThanOrEqual(45);
    }
  });
}

test("a chord bound to Replace stays out of the Markdown preview", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const keymapPath = "/src/platform/keymap.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(servicePath);
    const { useKeymap } = await import(keymapPath);
    const path = "/dev/acme-api/chord.md";
    docBackend().files.set(path, "# Replace shortcut");
    await editorService().openFile(path);
    useKeymap.setState({ overrides: { "find.replaceInFile": ["Meta+Shift+F9 Meta+Shift+F10"] } });
  });
  await page.getByRole("button", { name: "Editor and Preview", exact: true }).click();
  const playChord = async () => {
    await page.keyboard.press("Meta+Shift+F9");
    await page.keyboard.press("Meta+Shift+F10");
  };
  const replace = page.getByRole("search", { name: "Replace in file" });
  await page.locator(".cm-content").click();
  await playChord();
  await expect(replace).toBeVisible();
  await page.keyboard.press("Escape");
  const preview = page.getByRole("document", { name: "Markdown preview" });
  await preview.getByRole("heading", { name: "Replace shortcut" }).click();
  await playChord();
  await expect(replace).toBeHidden();
  await expect(preview).toBeFocused();

  await page.keyboard.press("Meta+F");
  const previewField = page.getByRole("textbox", { name: "Find in Preview" });
  await expect(previewField).toBeFocused();
  await playChord();
  await expect(replace).toBeHidden();
  await expect(previewField).toBeFocused();

  await page.getByRole("button", { name: "Editor Only", exact: true }).click();
  await page.locator(".cm-content").click();
  await playChord();
  await expect(replace).toBeVisible();
});

test("Select All and Copy follow the focused Markdown preview across tabs", async ({ context, workbench: page }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const preview = page.getByRole("document", { name: "Markdown preview" });
  const assertCopy = async (label: string) => {
    await preview.getByRole("heading", { name: label, exact: true }).click();
    await expect(preview).toBeFocused();
    await page.keyboard.press("Meta+A");
    await expect
      .poll(() => page.evaluate(() => document.getSelection()?.toString().replace(/\s+/g, " ").trim()))
      .toBe(label + " End.");
    // The workbench keymap is faked as macOS, but Copy is a native browser shortcut.
    await page.keyboard.press("ControlOrMeta+C");
    await expect
      .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\s+/g, " ").trim()))
      .toBe(label + " End.");
  };
  for (const [name, label] of [
    ["first.md", "First preview"],
    ["second.md", "Second preview"],
  ] as const) {
    await page.evaluate(
      async ({ name, label }) => {
        const backendPath = "/src/editor/core/backend.ts";
        const servicePath = "/src/workbench/contributions.ts";
        const { docBackend } = await import(backendPath);
        const { editorService } = await import(servicePath);
        const path = `/dev/acme-api/${name}`;
        docBackend().files.set(path, `# ${label}\n\nEnd.`);
        await editorService().openFile(path);
      },
      { name, label },
    );
    await page.getByRole("button", { name: "Preview Only", exact: true }).click();
    await assertCopy(label);
  }
  await page.getByRole("tab", { name: /first\.md/ }).click();
  await assertCopy("First preview");
});

test("restores the reading position when a block above it grows after reopening", async ({ workbench: page }) => {
  const source = [
    "# Reading position",
    "",
    "A paragraph preceding the equations.",
    "",
    "$$",
    "\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}",
    "$$",
    "",
    ...Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}. A few lines of text before the section.\n`),
    "## 2. Target section",
    "",
    "The reader closes and reopens the tab here.",
    "",
    ...Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}. Some text after the section.\n`),
  ].join("\n");
  const path = "/dev/acme-api/reading-position.md";
  await page.evaluate(
    async ({ path, source }) => {
      const backend = "/src/editor/core/backend.ts",
        service = "/src/workbench/contributions.ts";
      const { docBackend } = await import(/* @vite-ignore */ backend);
      const { editorService } = await import(/* @vite-ignore */ service);
      docBackend().files.set(path, source);
      await editorService().openFile(path);
    },
    { path, source },
  );
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  const preview = page.getByRole("document", { name: "Markdown preview" });
  const target = preview.locator("#user-content-2-target-section");
  await expect(target).toHaveCount(1);
  await expect(preview).toHaveAttribute("aria-busy", "false");
  const top = await preview.evaluate((el) => {
    const h = el.querySelector("#user-content-2-target-section")!;
    el.scrollTop += h.getBoundingClientRect().top - el.getBoundingClientRect().top - 80;
    return el.scrollTop;
  });
  await page.evaluate(async (path) => {
    const live = "/src/features/viewers/markdown/live.ts";
    const { useLiveMarkdown } = await import(/* @vite-ignore */ live);
    (window as Window & { savedPreviewPosition?: () => number | undefined }).savedPreviewPosition = () =>
      useLiveMarkdown.getState()[path]?.previewTop;
  }, path);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as Window & { savedPreviewPosition?: () => number | undefined }).savedPreviewPosition?.(),
      ),
    )
    .toBe(top);
  const tab = page.getByRole("tab", { name: "reading-position.md", exact: true });
  await tab.locator("..").getByRole("button", { name: "Close Tab" }).click();
  await expect(tab).toHaveCount(0);
  await page.evaluate(async (path) => {
    const service = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ service);
    await editorService().openFile(path);
  }, path);
  await expect(target).toHaveCount(1);
  await expect(preview).toHaveAttribute("aria-busy", "false");
  const offset = () =>
    preview.evaluate(
      (el) =>
        el.querySelector("#user-content-2-target-section")!.getBoundingClientRect().top -
        el.getBoundingClientRect().top,
    );
  await expect.poll(async () => Math.abs((await offset()) - 80)).toBeLessThan(2);
  await preview.evaluate((el) => {
    const block = el.querySelector<HTMLElement>("[data-preview-blocks] > [data-line]")!;
    block.style.minHeight = `${block.offsetHeight + 300}px`;
  });
  await expect.poll(async () => Math.abs((await offset()) - 80)).toBeLessThan(2);
});

for (const mode of ["Preview Only", "Editor and Preview"] as const) {
  test(`Find in Preview keeps the scrolled position across tab switches (${mode})`, async ({ workbench: page }) => {
    const source = [
      "# Top",
      "First needle appearance here.",
      ...Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1} filler text to make the preview scrollable.`),
      "Second needle appearance in the middle.",
      ...Array.from({ length: 60 }, (_, i) => `Tail paragraph ${i + 1} far away from any search match.`),
    ].join("\n\n");
    const firstPath = "/dev/acme-api/find-scroll.md";
    const otherPath = "/dev/acme-api/other-tab.md";
    await page.evaluate(
      async ({ firstPath, otherPath, source }) => {
        const backend = "/src/editor/core/backend.ts",
          service = "/src/workbench/contributions.ts";
        const { docBackend } = await import(/* @vite-ignore */ backend);
        const { editorService } = await import(/* @vite-ignore */ service);
        docBackend().files.set(firstPath, source);
        docBackend().files.set(otherPath, "# Other tab\n\nNothing to see here.");
        await editorService().openFile(firstPath);
      },
      { firstPath, otherPath, source },
    );

    await page.getByRole("button", { name: mode, exact: true }).click();
    const preview = page.getByRole("document", { name: "Markdown preview" }).first();
    await expect(preview).toBeVisible();
    await preview.getByText("First needle appearance here.", { exact: true }).click();
    await page.keyboard.press("Meta+F");
    const find = page.getByRole("search", { name: "Find in Preview" });
    const field = find.getByRole("textbox", { name: "Find in Preview" });
    const count = find.locator("[aria-live]");
    await field.fill("needle");
    await expect(count).toHaveText("1/2");
    await field.press("Enter");
    await expect(count).toHaveText("2/2");

    const scrolledTop = await preview.evaluate((el) => {
      const target = el.scrollHeight - el.clientHeight - 40;
      el.dispatchEvent(new Event("wheel", { bubbles: true }));
      el.scrollTop = target;
      el.dispatchEvent(new Event("scroll"));
      return el.scrollTop;
    });
    expect(scrolledTop).toBeGreaterThan(1000);

    await page.evaluate(async (path) => {
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile(path);
    }, otherPath);
    await expect(page.getByRole("tab", { name: "other-tab.md", exact: true })).toHaveAttribute("aria-selected", "true");

    await page.getByRole("tab", { name: "find-scroll.md", exact: true }).click();
    await expect(find).toBeVisible();
    await expect(count).toHaveText("2/2");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const textOf = (r: AbstractRange) => {
            if (r instanceof Range) return r.toString();
            const live = document.createRange();
            live.setStart(r.startContainer, r.startOffset);
            live.setEnd(r.endContainer, r.endOffset);
            return live.toString();
          };
          return {
            current: [...(CSS.highlights.get("markdown-preview-find-current") ?? [])].map(textOf),
            other: [...(CSS.highlights.get("markdown-preview-find") ?? [])].map(textOf),
          };
        }),
      )
      .toEqual({ current: ["needle"], other: ["needle"] });
    // Let any post-return animation frames settle before confirming scrollTop stayed put.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const returnedTop = await preview.evaluate((el) => el.scrollTop);
    expect(Math.abs(returnedTop - scrolledTop)).toBeLessThanOrEqual(2);

    // Explicit Next still navigates to the next match (wrapping back to 1/2 at the top).
    await find.getByRole("button", { name: "Next Occurrence" }).click();
    await expect(count).toHaveText("1/2");
    await expect(preview.getByText("First needle appearance here.", { exact: true })).toBeInViewport();
  });
}
