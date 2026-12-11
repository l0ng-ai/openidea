import type { Locator } from "@playwright/test";
import { expect, openFromTree, PROJECT, stubDesktop, test } from "./fixtures";

async function paintedColors(element: Locator) {
  const screenshot = await element.screenshot({ animations: "disabled", scale: "css" });
  return element.evaluate(async (el, png) => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    canvas.width = image.width;
    canvas.height = image.height;
    ctx.drawImage(image, 0, 0);
    const { data } = ctx.getImageData(0, 0, image.width, image.height);
    const foreground = getComputedStyle(el).color.match(/\d+/g)!.slice(0, 3).map(Number);
    let textPixels = 0;
    let imagePixels = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (foreground.every((channel, index) => data[i + index] === channel)) textPixels++;
      if (data[i] === 30 && data[i + 1] === 180 && data[i + 2] === 90) imagePixels++;
    }
    return { textPixels, imagePixels };
  }, screenshot.toString("base64"));
}

test("the background image stays behind editor text and tool window labels", async ({ workbench: page }) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  await editor.locator(".cm-content").click();
  await page.keyboard.press("Meta+A");
  await page.keyboard.insertText("MMMMMMMMMMMMMMMM");
  const line = editor.locator(".cm-line").first();
  const project = page.getByRole("tree", { name: "Project" }).getByText(PROJECT, { exact: true });
  await page.mouse.move(0, 0);
  await stubDesktop(page);

  await page.evaluate(async () => {
    const appearance = "/src/features/settings/appearanceRuntime.ts";
    const { applyBackgroundImage } = await import(/* @vite-ignore */ appearance);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "rgb(30, 180, 90)";
    ctx.fillRect(0, 0, 2, 2);
    window.__ipc.handlers.fs_read_image = () => canvas.toDataURL();
    document.documentElement.style.setProperty("--bg-current-line", "transparent");
    applyBackgroundImage({ path: "/image.png", opacity: 100, fill: "scale", anchor: "center" });
  });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--background-image")))
    .toContain("blob:");
  for (const target of [line, project]) {
    const { textPixels, imagePixels } = await paintedColors(target);
    expect(textPixels, "foreground glyphs painted in their theme color").toBeGreaterThan(0);
    expect(imagePixels, "the image is visible behind the glyphs").toBeGreaterThan(0);
  }
});
