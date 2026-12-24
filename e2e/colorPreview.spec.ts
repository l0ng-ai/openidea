import { expect, stubDesktop, test } from "./fixtures";

for (const theme of ["light", "dark"]) {
  test(`literal colors share a column that keeps its width; class colors sit before the class (${theme})`, async ({
    workbench: page,
  }) => {
    await stubDesktop(page);
    await page.evaluate(async (theme) => {
      const backendPath = "/src/editor/core/backend.ts";
      const contributionsPath = "/src/workbench/contributions.ts";
      const themePath = "/src/workbench/theme.ts";
      const { docBackend } = await import(backendPath);
      const { editorService } = await import(contributionsPath);
      const { useThemeOverride } = await import(themePath);
      useThemeOverride.setState({ theme });
      const source = "/dev/acme-api/colors.html";
      const classes = '<div class="bg-one bg-two bg-three bg-four">Colors</div>';
      docBackend().files.set(
        source,
        [
          '<div style="background: linear-gradient(#112233, #445566, #778899, #aabbcc, #ddeeff)">Colors</div>',
          classes,
          ...Array.from({ length: 200 }, (_, i) => `<p>Line ${i}</p>`),
        ].join("\n"),
      );
      window.__ipc.handlers.window_is_fullscreen = () => false;
      window.__ipc.handlers.lsp_document_colors = () =>
        ["bg-one", "bg-two", "bg-three", "bg-four"].map((name) => ({
          server: 7,
          range: {
            start: { line: 1, col: classes.indexOf(name) },
            end: { line: 1, col: classes.indexOf(name) + name.length },
          },
          red: 0.5,
          green: 0.25,
          blue: 1,
          alpha: 1,
        }));
      await editorService().openFile(source);
    }, theme);
    const column = page.locator(".cm-gutter.cm-openidea-gutter-colors");
    await expect(column).toHaveCount(1);
    const literals = column.locator("span[title]");
    // Class colors (Tailwind) are swatches in the text before each class, as in WebStorm.
    const serverColors = page.locator('.cm-content button[data-color-source^="lsp:"]');
    await expect(literals).toHaveCount(4);
    await expect(serverColors).toHaveCount(4);
    await expect(column.locator('button[data-color-source^="lsp:"]')).toHaveCount(0);
    const line = (await page.locator(".cm-line").nth(1).boundingBox())!;
    const boxes = await Promise.all((await serverColors.all()).map(async (b) => (await b.boundingBox())!));
    for (const [i, box] of boxes.entries()) {
      expect(box.height).toBeLessThanOrEqual(line.height);
      expect(box.y).toBeGreaterThanOrEqual(line.y);
      if (i) expect(box.x).toBeGreaterThan(boxes[i - 1]!.x + box.width);
    }
    const width = (await column.boundingBox())!.width;
    expect(width).toBeGreaterThan(0);
    const scroller = page.locator(".cm-scroller");
    for (const size of [
      { width: 1400, height: 900 },
      { width: 800, height: 600 },
    ]) {
      await page.setViewportSize(size);
      await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
      await expect(literals).toHaveCount(0);
      await expect(serverColors).toHaveCount(0);
      await expect.poll(async () => (await column.boundingBox())!.width).toBe(width);
      await scroller.evaluate((el) => (el.scrollTop = 0));
      await expect(literals).toHaveCount(4);
      await expect(serverColors).toHaveCount(4);
      expect((await column.boundingBox())!.width).toBe(width);
    }
  });
}

test("a Vue style block below a long template doesn't shift the code, idle or scrolled into view (#10012)", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  // Stop the clock the parse budget reads until the editor shows: a slow runner can't run out of it.
  // Not page.clock, which would also replace the idle callbacks the background parse below runs in.
  const realNow = await page.evaluateHandle(() => Date.now);
  await page.evaluate(() => {
    const opened = Date.now();
    Date.now = () => opened;
  });
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/Demo.vue";
    docBackend().files.set(
      source,
      [
        "<template>",
        '  <div class="demo-container">',
        ...Array.from({ length: 1500 }, (_, i) => `    <p>Line ${i}</p>`),
        "  </div>",
        "</template>",
        "",
        '<script setup lang="ts">',
        "const msg = 'hello'",
        "</script>",
        "",
        "<style scoped>",
        ".demo-container {",
        "  color: #409eff;",
        "  background-color: #ffffff;",
        "}",
        "</style>",
      ].join("\n"),
    );
    window.__ipc.handlers.window_is_fullscreen = () => false;
    await editorService().openFile(source);
  });
  const swatches = page.locator(".cm-gutter.cm-openidea-gutter-colors span[title]");
  const content = page.locator(".cm-content");
  await expect(content).toContainText("Line 0");
  await page.evaluate((now) => {
    Date.now = now;
  }, realNow);
  await expect(swatches).toHaveCount(0);
  const left = (await content.boundingBox())!.x;
  // The background parse reaching the style block doesn't widen the gutter either (#9019).
  await page.waitForTimeout(1500);
  expect((await content.boundingBox())!.x).toBe(left);
  await page.locator(".cm-scroller").evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(swatches).toHaveCount(2);
  expect((await content.boundingBox())!.x).toBe(left);
});

test("Alt+Enter converts a CSS color between hex, rgb() and hsl()", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    const source = "/dev/acme-api/colors.css";
    docBackend().files.set(source, "a { color: #66339980; }\n");
    await editorService().openFile(source, { selection: { line: 0, col: 13 }, focus: true });
  });
  await stubDesktop(page);
  await page.evaluate(() => {
    window.__ipc.handlers.lsp_code_actions = () => [];
  });
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();
  for (const [name, text] of [
    ["Convert color to hsl()", "a { color: hsla(270, 50%, 40%, 0.5); }"],
    ["Convert color to rgb()", "a { color: rgba(102, 51, 153, 0.5); }"],
    ["Convert color to hex", "a { color: #66339980; }"],
  ] as const) {
    await page.keyboard.press("Alt+Enter");
    await page.getByRole("option", { name }).click();
    await expect(editor).toContainText(text);
    await expect(editor).toBeFocused();
  }
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).toContainText("a { color: rgba(102, 51, 153, 0.5); }");
});
