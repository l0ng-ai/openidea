import { expect, openFromTree, test } from "./fixtures";

// Headless Chromium hides scrollbars by default; this test drags one.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

test("the scrollbar thumb drags even where overview marks cover it (#752)", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText(Array.from({ length: 400 }, (_, i) => `val mark${i} = ${i}`).join("\n"));
  // A match on every line covers the overview lane, as a new file's change mark does.
  await page.keyboard.press("Meta+f");
  await page.getByRole("textbox", { name: "Find" }).fill("mark");
  await expect(editor.locator(".cm-openidea-overviewMark").first()).toBeVisible();
  const scroller = editor.locator(".cm-scroller");
  await scroller.evaluate((s) => (s.scrollTop = 0));
  const box = (await scroller.boundingBox())!;
  // Over a mark and inside the thumb, which is at the top of the track.
  const x = box.x + box.width - 5;
  const y = box.y + 12;
  await page.mouse.move(x - 40, y);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 150, { steps: 10 });
  await page.mouse.up();
  expect(await scroller.evaluate((s) => s.scrollTop)).toBeGreaterThan(0);
  // Away from the thumb the marks take the pointer again.
  await page.mouse.move(x, box.y + box.height - 20);
  await expect(editor.locator(".cm-openidea-overview")).not.toHaveClass(/cm-openidea-overview-onThumb/);
});

test("the scrollbar thumb shows over a mark the height of the lane (#1014)", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText(Array.from({ length: 400 }, (_, i) => `val mark${i} = ${i}`).join("\n"));
  await page.keyboard.press("Meta+f");
  await page.getByRole("textbox", { name: "Find" }).fill("mark");
  await expect(editor.locator(".cm-openidea-overviewMark").first()).toBeVisible();
  const thumb = editor.locator(".cm-openidea-overviewThumb");
  await expect(thumb).toBeVisible();
  // Drawn last in the lane, so it paints over every mark.
  expect(await thumb.evaluate((t) => t.nextElementSibling)).toBeNull();
  const scroller = editor.locator(".cm-scroller");
  const top = async () => (await thumb.boundingBox())!.y;
  const before = await top();
  await scroller.evaluate((s) => (s.scrollTop = s.scrollHeight));
  await expect.poll(top).toBeGreaterThan(before + 100);
});

test("overview marks and vertical scrollbar thumb stay in separate lanes in narrow split panes (#9729)", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 760, height: 600 });
  const lineCount = 4000;
  const path = "/dev/acme-api/build.gradle.kts";
  await page.evaluate(
    async ({ lineCount, path }) => {
      const backend = "/src/editor/core/backend.ts";
      const { docBackend } = await import(/* @vite-ignore */ backend);
      const text = Array.from({ length: lineCount }, (_, i) => `val longDiagnosticLine${i} = "${"x".repeat(80)}"`).join(
        "\n",
      );
      docBackend().files.set(path, text);
    },
    { lineCount, path },
  );
  const editor = await openFromTree(page, "build.gradle.kts");
  await page.getByRole("button", { name: "Split Right", exact: true }).click();
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Meta+f");
  await page.getByRole("textbox", { name: "Find" }).fill("longDiagnosticLine");

  const mark = editor.locator(".cm-openidea-overviewMark").first();
  const thumb = editor.locator(".cm-openidea-overviewThumb");
  await expect(mark).toBeVisible();
  await expect(thumb).toBeVisible();

  // The marks are redrawn as results arrive, so a measured one may be replaced mid-read.
  await expect(async () => {
    const [markBox, thumbBox] = await Promise.all([mark.boundingBox(), thumb.boundingBox()]);
    expect(markBox!.x + markBox!.width).toBeLessThanOrEqual(thumbBox!.x);
  }).toPass({ timeout: 5000 });

  const scroller = editor.locator(".cm-scroller");
  await expect
    .poll(() => scroller.evaluate((s) => (s as HTMLElement).offsetHeight - s.clientHeight))
    .toBeGreaterThan(0);
  await page.evaluate(
    async ({ line, path }) => {
      const diagnostics = "/src/editor/lsp/diagnostics.ts";
      const { setFileDiagnostics } = await import(/* @vite-ignore */ diagnostics);
      setFileDiagnostics(path, "overview-test", [
        {
          severity: "error",
          message: "Last-line diagnostic",
          range: { start: { line, col: 4 }, end: { line, col: 8 } },
        },
      ]);
    },
    { line: lineCount - 1, path },
  );
  const lastMark = editor.locator('.cm-openidea-overviewMark[title="Last-line diagnostic"]');
  await expect(lastMark).toBeVisible();
  await expect(async () => {
    const { bottom, trackTop, visibleHeight, markCoversScrollbar } = await lastMark.evaluate((el) => {
      const lane = el.parentElement!.getBoundingClientRect();
      const scroller = el.closest(".cm-editor")!.querySelector(".cm-scroller")!;
      const trackTop = scroller.getBoundingClientRect().top + scroller.clientHeight;
      const mark = el.getBoundingClientRect();
      return {
        bottom: lane.bottom,
        trackTop,
        visibleHeight: Math.min(mark.bottom, lane.bottom) - Math.max(mark.top, lane.top),
        markCoversScrollbar: document.elementFromPoint(mark.x + mark.width / 2, trackTop + 1) === el,
      };
    });
    expect(Math.abs(bottom - trackTop)).toBeLessThanOrEqual(1);
    expect(markCoversScrollbar).toBe(false);
    expect(visibleHeight).toBeGreaterThanOrEqual(2.9);
  }).toPass({ timeout: 5000 });

  await scroller.evaluate((s) => (s.scrollTop = 0));
  const thumbBox = await thumb.boundingBox();
  const dragX = thumbBox!.x + thumbBox!.width / 2;
  const dragY = thumbBox!.y + 6;
  await page.mouse.move(dragX, dragY);
  await page.mouse.down();
  await page.mouse.move(dragX, dragY + 120, { steps: 8 });
  await page.mouse.up();
  expect(await scroller.evaluate((s) => s.scrollTop)).toBeGreaterThan(0);
});

test("selecting text marks its off-screen occurrences and a mark jumps there (#11759)", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Meta+a");
  const lines = Array.from({ length: 400 }, (_, i) => (i % 150 === 0 ? "needle" : `val v${i} = ${i}`));
  await page.keyboard.insertText(lines.join("\n"));
  const scroller = editor.locator(".cm-scroller");
  await scroller.evaluate((s) => (s.scrollTop = 0));
  await editor.locator(".cm-line", { hasText: "needle" }).first().dblclick();
  const marks = editor.locator(".cm-openidea-overviewMark");
  await expect(marks).toHaveCount(2);
  await marks.last().click({ position: { x: 1, y: 1 } });
  await expect(editor.locator(".cm-line", { hasText: "needle" })).toBeInViewport();
  expect(await scroller.evaluate((s) => s.scrollTop)).toBeGreaterThan(0);
});
