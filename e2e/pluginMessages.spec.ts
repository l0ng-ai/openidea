import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface MessageState {
  messageAnswers: unknown[][];
}

async function prepareMessages(page: Page, os: "windows" | "linux" | "macos" = "windows") {
  await page.evaluate(async (os) => {
    const platformPath = "/src/platform/platformInfo.ts";
    (await import(/* @vite-ignore */ platformPath)).usePlatform.setState({ os });
    const backendPath = "/src/features/plugins/backend.ts";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backendPath);
    const state = window as unknown as MessageState;
    state.messageAnswers = [];
    setPluginsBackend({
      ...createMemoryPluginsBackend(),
      answerPrompt: async (...args: unknown[]) => {
        state.messageAnswers.push(args);
      },
    });
  }, os);
}

async function showMessage(
  page: Page,
  level: "info" | "warning" | "error" = "error",
  content = { title: "Run result", message: "The plugin finished checking this run." },
) {
  await page.evaluate(
    async ({ level, content }) => {
      const runtimePath = "/src/features/plugins/runtimeUi.tsx";
      const { handleRuntimeEvent } = await import(/* @vite-ignore */ runtimePath);
      handleRuntimeEvent({
        type: "promptRequested",
        pluginId: "test.message",
        promptId: "message",
        prompt: { kind: "message", level, ...content },
      });
    },
    { level, content },
  );
}

async function answers(page: Page) {
  return page.evaluate(() => (window as unknown as MessageState).messageAnswers);
}

async function settleMessage(dialog: Locator) {
  await expect(dialog).toBeVisible();
  await dialog.evaluate(async (element) => {
    await document.fonts.ready;
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
  });
}

function withinPixel(actual: number, expected: number, description: string) {
  expect(Math.abs(actual - expected), `${description}: expected ${expected}, received ${actual}`).toBeLessThanOrEqual(
    1,
  );
}

for (const theme of ["light", "dark"] as const) {
  test(`matches native Windows message metrics in ${theme}`, async ({ workbench: page }, testInfo) => {
    await prepareMessages(page);
    await page.evaluate(async (theme) => {
      const themePath = "/src/workbench/theme.ts";
      (await import(/* @vite-ignore */ themePath)).previewTheme(theme);
    }, theme);
    await showMessage(page, "error", { title: "Run failed", message: "Compilation failed." });
    const dialog = page.getByRole("dialog", { name: "Run failed" });
    await settleMessage(dialog);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    const measured = await dialog.evaluate(async (element) => {
      const stylesPath = "/src/ui/Dialog.module.css";
      const styles = (await import(/* @vite-ignore */ stylesPath)).default;
      const bounds = element.getBoundingClientRect();
      const icon = element.querySelector("[data-dialog-body] > svg")!;
      const title = element.querySelector<HTMLElement>(`.${styles.messageTitle}`)!;
      const body = element.querySelector<HTMLElement>(`.${styles.messageBody}`)!;
      const ok = element.querySelector<HTMLElement>("[data-dialog-footer] [data-dialog-default]")!;
      const close = element.querySelector<HTMLElement>(`.${styles.messageClose}`)!;
      const relative = (child: Element) => {
        const rect = child.getBoundingClientRect();
        return { x: rect.x - bounds.x, y: rect.y - bounds.y, width: rect.width, height: rect.height };
      };
      const titleStyle = getComputedStyle(title);
      const bodyStyle = getComputedStyle(body);
      const okStyle = getComputedStyle(ok);
      return {
        dialog: { width: bounds.width, height: bounds.height },
        icon: relative(icon),
        title: relative(title),
        body: relative(body),
        ok: relative(ok),
        close: relative(close),
        typography: {
          titleSize: parseFloat(titleStyle.fontSize),
          titleWeight: titleStyle.fontWeight,
          bodySize: parseFloat(bodyStyle.fontSize),
          buttonSize: parseFloat(okStyle.fontSize),
        },
        colors: {
          background: getComputedStyle(element).backgroundColor,
          title: titleStyle.color,
          body: bodyStyle.color,
          buttonBackground: okStyle.backgroundColor,
          buttonForeground: okStyle.color,
          focus: okStyle.outlineColor,
        },
        focus: {
          active: document.activeElement === ok,
          style: okStyle.outlineStyle,
          width: parseFloat(okStyle.outlineWidth),
        },
      };
    });
    testInfo.annotations.push({ type: "alert-metrics", description: JSON.stringify(measured) });
    // Logical bounds measured from IntelliJ IDEA 2026.3.1's AlertDialog.
    const expected = {
      dialog: { width: 370, height: 129 },
      icon: { x: 20, y: 20, width: 28, height: 28 },
      title: { x: 60, y: 20, height: 18 },
      body: { x: 60, y: 46, height: 17 },
      ok: { x: 278, y: 85, width: 72, height: 24 },
      close: { x: 346, y: 2, width: 22, height: 22 },
    };
    for (const [part, dimensions] of Object.entries(expected)) {
      for (const [dimension, value] of Object.entries(dimensions)) {
        const actual = measured[part as keyof typeof expected] as Record<string, number>;
        withinPixel(actual[dimension]!, value, `${part}.${dimension}`);
      }
    }
    expect(measured.typography).toEqual({ titleSize: 13, titleWeight: "700", bodySize: 12, buttonSize: 12 });
    expect(measured.colors.background).toBe(theme === "dark" ? "rgb(38, 40, 44)" : "rgb(247, 248, 249)");
    expect(measured.focus.active).toBe(true);
    expect(measured.focus.style).toBe("solid");
    expect(measured.focus.width).toBeGreaterThanOrEqual(1);
    await dialog.getByRole("button", { name: "OK", exact: true }).click();
    await expect.poll(() => answers(page)).toEqual([["message", []]]);
  });
}

test("uses the wider message size for long content and fits a narrow window", async ({ workbench: page }) => {
  await prepareMessages(page);
  const message =
    "Compilation failed because the project SDK is missing. Select an installed SDK in Project Structure, reload the project, and run the compilation again.";
  expect(message.length).toBeGreaterThan(130);
  await showMessage(page, "error", { title: "Run failed", message });
  const dialog = page.getByRole("dialog", { name: "Run failed" });
  await settleMessage(dialog);
  const bounds = await dialog.boundingBox();
  expect(bounds).not.toBeNull();
  withinPixel(bounds!.width, 440, "long message width");
  await page.setViewportSize({ width: 400, height: 600 });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole("button", { name: "OK", exact: true })).toBeInViewport({ ratio: 1 });
  const textFits = await dialog.getByText(message, { exact: true }).evaluate((element) => {
    return element.scrollWidth <= element.clientWidth + 1;
  });
  expect(textFits).toBe(true);
  await page.keyboard.press("Escape");
  await expect.poll(() => answers(page)).toEqual([["message", null]]);
});

test("preserves an explicit message width", async ({ workbench: page }) => {
  await prepareMessages(page);
  await page.evaluate(async () => {
    const messagesPath = "/src/workbench/messages.tsx";
    const { ask } = await import(/* @vite-ignore */ messagesPath);
    void ask({
      title: "Explicit width",
      body: "Compilation failed.",
      icon: "error",
      presentation: "message",
      width: 520,
      cancel: false,
      buttons: [{ id: "ok", label: "OK", primary: true }],
    });
  });
  const dialog = page.getByRole("dialog", { name: "Explicit width" });
  await settleMessage(dialog);
  const bounds = await dialog.boundingBox();
  expect(bounds).not.toBeNull();
  withinPixel(bounds!.width, 520, "explicit message width");
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();
});

for (const theme of ["light", "dark"] as const) {
  for (const level of ["info", "warning", "error"] as const) {
    test(`plugin message shows the ${level} icon and only OK on Windows in ${theme}`, async ({ workbench: page }) => {
      await prepareMessages(page);
      const iconClass = await page.evaluate(
        async ({ theme, level }) => {
          const themePath = "/src/workbench/theme.ts";
          (await import(/* @vite-ignore */ themePath)).previewTheme(theme);
          const stylesPath = "/src/ui/Dialog.module.css";
          return (await import(/* @vite-ignore */ stylesPath)).default[level] as string;
        },
        { theme, level },
      );
      await showMessage(page, level);
      const dialog = page.getByRole("dialog", { name: "Run result" });
      await expect(dialog).toBeVisible();
      await expect(dialog.locator("[data-dialog-body] > svg")).toContainClass(iconClass);
      await expect(dialog.getByText("The plugin finished checking this run.")).toBeVisible();
      await expect(dialog.locator("[data-dialog-footer]").getByRole("button")).toHaveCount(1);
      await expect(dialog.locator("[data-dialog-titlebar]")).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeVisible();
      const ok = dialog.getByRole("button", { name: "OK", exact: true });
      await expect(ok).toBeFocused();
      await ok.click();
      await expect(dialog).toBeHidden();
      await expect.poll(() => answers(page)).toEqual([["message", []]]);
    });
  }
}

for (const os of ["windows", "linux", "macos"] as const) {
  test(`plugin message uses platform-specific close controls on ${os}`, async ({ workbench: page }) => {
    await prepareMessages(page, os);
    const opener = page.getByRole("tree", { name: "Project", exact: true });
    await opener.focus();
    await showMessage(page);
    const dialog = page.getByRole("dialog", { name: "Run result" });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("[data-dialog-titlebar]")).toHaveCount(0);
    await expect(dialog.locator("[data-dialog-footer]").getByRole("button")).toHaveCount(1);
    await expect(dialog.getByRole("button", { name: "OK", exact: true })).toBeFocused();
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    if (os === "macos") {
      await expect(close).toHaveCount(0);
      await page.keyboard.press("Escape");
    } else {
      await expect(close).toBeVisible();
      await close.click();
    }
    await expect(dialog).toBeHidden();
    await expect.poll(() => answers(page)).toEqual([["message", null]]);
    await expect(opener).toBeFocused();

    if (os !== "macos") {
      await showMessage(page);
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect
        .poll(() => answers(page))
        .toEqual([
          ["message", null],
          ["message", null],
        ]);
      await expect(opener).toBeFocused();
    }
  });
}

test("plugin messages close with Enter and Escape", async ({ workbench: page }) => {
  await prepareMessages(page);
  await showMessage(page);
  const dialog = page.getByRole("dialog", { name: "Run result" });
  await expect(dialog.getByRole("button", { name: "OK", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect.poll(() => answers(page)).toEqual([["message", []]]);

  await showMessage(page);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect
    .poll(() => answers(page))
    .toEqual([
      ["message", []],
      ["message", null],
    ]);
});

test("a host-cancelled plugin message closes without answering", async ({ workbench: page }) => {
  await prepareMessages(page);
  await showMessage(page);
  const dialog = page.getByRole("dialog", { name: "Run result" });
  await expect(dialog).toBeVisible();
  await page.evaluate(async () => {
    const runtimePath = "/src/features/plugins/runtimeUi.tsx";
    const { handleRuntimeEvent } = await import(/* @vite-ignore */ runtimePath);
    handleRuntimeEvent({ type: "promptClosed", promptId: "message" });
  });
  await expect(dialog).toBeHidden();
  expect(await answers(page)).toEqual([]);
});
