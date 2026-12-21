import { expect, stubDesktop, test } from "./fixtures";

test("image controls and metadata stay readable in a narrow editor", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1080, height: 700 });
  await stubDesktop(page);
  await page.evaluate(async () => {
    const path = "/dev/acme-api/status.png";
    // A black 128 × 96 PNG.
    const image =
      "iVBORw0KGgoAAAANSUhEUgAAAIAAAABgCAYAAADVenpJAAAAtklEQVR42u3SQREAAAyDMPyb3oQ0jxjgqDqmiWAADIABMAAGwAAYAANgAAyAATAABsAAGAADYAAMgAEwAAbAABgAA2AADIABMAAGwAAYAANgAAyAATAABsAAGAADYAAMgAEwAAbAABgAA2AADIABMAAGwAAYAANgAAyAATAABsAAGAADYAAMgAEwAAbAABgAA2AADIABMAAGwAAYAANgAAyAATAABkAEA2AADIABMAAGwAAYgAUPjHPSwnYk55QAAAAASUVORK5CYII=";
    window.__ipc.handlers.fs_read_image = () => "data:image/png;base64," + image;
    window.__ipc.handlers.fs_probe = () => ({ size: 4096, binary: false, tooLarge: false });
    const contributions = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ contributions);
    await editorService().openFile(path);
  });
  const toolbars = page.getByRole("toolbar", { name: "Image viewer", exact: true });
  const toolbar = toolbars.last();
  const zoomIn = toolbar.getByRole("button", { name: "Zoom In", exact: true });
  const actualSize = toolbar.getByRole("button", { name: "Actual Size", exact: true });
  const chessboard = toolbar.getByRole("button", { name: "Show Chessboard", exact: true });
  const grid = toolbar.getByRole("button", { name: "Show Grid", exact: true });
  const dimensions = toolbar.getByText(/128\s*×\s*96/);
  await expect(page.getByRole("img", { name: "status.png", exact: true })).toBeVisible();
  await expect(dimensions).toBeVisible();
  const wideHeight = (await toolbar.boundingBox())!.height;

  await page.getByRole("button", { name: "Split Right", exact: true }).click();
  await expect(toolbars).toHaveCount(2);
  await page.setViewportSize({ width: 640, height: 570 });
  expect(await dimensions.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  expect((await toolbar.boundingBox())!.height).toBeGreaterThan(wideHeight);
  expect((await dimensions.boundingBox())!.y).toBeGreaterThan((await zoomIn.boundingBox())!.y);
  await expect(dimensions).toHaveCSS("font-size", "13px");
  for (const item of [zoomIn, actualSize, chessboard, grid, dimensions]) {
    await expect(item).toBeInViewport({ ratio: 1 });
  }
  await expect(toolbar.getByText("4.0 KB", { exact: true })).toBeVisible();

  await zoomIn.click();
  await expect(toolbar.getByText("125%", { exact: true })).toBeVisible();
  await actualSize.click();
  await expect(toolbar.getByText("100%", { exact: true })).toBeVisible();
  await chessboard.click();
  await expect(chessboard).toHaveAttribute("aria-pressed", "false");
});

test("the image's context menu copies it and picks the colour under the pointer", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    // A black 128 × 96 PNG.
    const image =
      "iVBORw0KGgoAAAANSUhEUgAAAIAAAABgCAYAAADVenpJAAAAtklEQVR42u3SQREAAAyDMPyb3oQ0jxjgqDqmiWAADIABMAAGwAAYAANgAAyAATAABsAAGAADYAAMgAEwAAbAABgAA2AADIABMAAGwAAYAANgAAyAATAABsAAGAADYAAMgAEwAAbAABgAA2AADIABMAAGwAAYAANgAAyAATAABsAAGAADYAAMgAEwAAbAABgAA2AADIABMAAGwAAYAANgAAyAATAABkAEA2AADIABMAAGwAAYgAUPjHPSwnYk55QAAAAASUVORK5CYII=";
    window.__ipc.handlers.fs_read_image = () => "data:image/png;base64," + image;
    window.__ipc.handlers.fs_probe = () => ({ size: 4096, binary: false, tooLarge: false });
    window.__ipc.handlers.clipboard_write_image = ({ png }) => {
      (window as unknown as { copiedPng?: string }).copiedPng = png as string;
      return null;
    };
    const contributions = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ contributions);
    await editorService().openFile("/dev/acme-api/status.png");
  });
  const img = page.getByRole("img", { name: "status.png", exact: true });
  await expect(img).toBeVisible();
  await img.click({ button: "right" });
  const menu = page.getByRole("menu");
  for (const name of ["Copy Image", "Fit Zoom to Window", "Show Color Picker"]) {
    await expect(menu.getByRole("menuitem", { name, exact: true })).toBeVisible();
  }
  await expect(menu.getByRole("menuitemcheckbox", { name: "Show Chessboard" })).toBeChecked();
  await expect(menu.getByRole("menuitemcheckbox", { name: "Show Grid" })).not.toBeChecked();
  await expect(menu.getByRole("menuitem", { name: /^Zoom In/ })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Show Color Picker", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Color picker", exact: true });
  await expect(picker).toBeVisible();
  await expect(picker.getByRole("textbox", { name: "Hexadecimal", exact: true })).toHaveValue("000000FF");
  await page.keyboard.press("Escape");
  await expect(picker).toBeHidden();

  await img.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy Image", exact: true }).click();
  const copied = () =>
    page.evaluate(async () => {
      const base64 = (window as unknown as { copiedPng?: string }).copiedPng;
      if (!base64) return null;
      const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
      return { width: image.width, height: image.height };
    });
  await expect.poll(copied).toEqual({ width: 128, height: 96 });
});

test("an SVG file opens as its source with the image beside it", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    window.__ipc.handlers.fs_probe = () => ({ size: 96, binary: false, tooLarge: false });
    const contributions = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ contributions);
    await editorService().openFile("/dev/acme-api/status.svg");
  });
  const toolbar = page.getByRole("toolbar", { name: "Image viewer", exact: true });
  // Not an SVG yet: the preview says so, and draws the source once it is typed.
  await expect(page.getByText("The SVG source is not valid.", { exact: true })).toBeVisible();
  await page.locator(".cm-content").click();
  await page.keyboard.press("Meta+A");
  await page.keyboard.insertText(
    '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="96"><rect width="128" height="96"/></svg>',
  );
  await expect(page.getByRole("img", { name: "status.svg", exact: true })).toBeVisible();
  await expect(toolbar.getByText(/128\s*×\s*96/)).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Open as Text", exact: true })).toHaveCount(0);

  const layout = page.getByRole("toolbar", { name: "SVG editor layout", exact: true });
  await layout.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect(page.locator(".cm-content")).toBeHidden();
  await expect(page.getByRole("img", { name: "status.svg", exact: true })).toBeVisible();
  await layout.getByRole("button", { name: "Editor Only", exact: true }).click();
  await expect(toolbar).toHaveCount(0);
  await expect(page.locator(".cm-content")).toBeVisible();
});
