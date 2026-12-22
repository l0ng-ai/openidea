import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const DIR = "/dev/acme-api";
const IMAGES = 60;

/** Opens `source` as a Markdown document whose images are all 640×400 PNGs. */
async function openDocument(page: Page, source: string, mode: "Preview Only" | "Editor and Preview") {
  await stubDesktop(page);
  await page.evaluate(
    async ({ path, source }) => {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 400;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "teal";
      context.fillRect(0, 0, 640, 400);
      const png = canvas.toDataURL();
      window.__ipc.handlers.fs_read_image = () => png;
      window.__ipc.handlers.fs_image_size = () => [640, 400];
      const backendPath = "/src/editor/core/backend.ts";
      const servicePath = "/src/workbench/contributions.ts";
      const { docBackend } = await import(backendPath);
      const { editorService } = await import(servicePath);
      docBackend().files.set(path, source);
      docBackend().files.set(path.replace(/[^/]+$/, "other.txt"), "other");
      await editorService().openFile(path);
    },
    { path: `${DIR}/images.md`, source },
  );
  await page.getByRole("button", { name: mode, exact: true }).click();
  const preview = page.getByRole("document", { name: "Markdown preview" });
  await expect(preview).toHaveAttribute("aria-busy", "false");
  // Blocks take the width of a new mode a moment after the switch.
  let height = 0;
  await expect
    .poll(
      async () => {
        const before = height;
        height = await preview.evaluate((root) => root.scrollHeight);
        return height === before;
      },
      { intervals: [300] },
    )
    .toBe(true);
  return preview;
}

const openTab = (page: Page, name: string) =>
  page.evaluate(async (path) => {
    const servicePath = "/src/workbench/contributions.ts";
    const { editorService } = await import(servicePath);
    await editorService().openFile(path);
  }, `${DIR}/${name}`);

/** Top and height of every image's box inside the document, and whether it holds image data. */
const layout = (page: Page) =>
  page.evaluate(() => {
    const root = document.querySelector<HTMLElement>('[aria-label="Markdown preview"]')!;
    return [...root.querySelectorAll<HTMLImageElement>("img[data-src]")].map((img) => {
      const rect = img.getBoundingClientRect();
      return {
        top: Math.round(rect.top - root.getBoundingClientRect().top + root.scrollTop),
        height: Math.round(rect.height),
        loaded: !!img.src && !img.src.startsWith("data:image/svg"),
      };
    });
  });

const DOCUMENT = Array.from({ length: IMAGES }, (_, n) => `Paragraph ${n}\n\n![shot ${n}](img/${n}.png)`).join("\n\n");

for (const mode of ["Preview Only", "Editor and Preview"] as const) {
  test(`reads images near the viewport and keeps the reading position (${mode})`, async ({ workbench: page }) => {
    const preview = await openDocument(page, DOCUMENT, mode);
    await expect(preview.locator("img[data-src]").first()).toHaveAttribute("src", /^data:image\/png/);
    const opened = await layout(page);
    const read = (await ipcCalls(page, "fs_read_image")).length;
    expect(read).toBeGreaterThan(1);
    expect(read).toBeLessThan(10);
    expect(opened.every((img) => img.height > 100)).toBe(true);

    await preview.hover();
    await preview.evaluate((root) => (root.scrollTop = root.scrollHeight / 2));
    await expect.poll(async () => (await layout(page)).filter((img) => img.loaded).length).toBeGreaterThan(read);
    const top = await preview.evaluate((root) => root.scrollTop);
    const settled = await layout(page);
    expect(settled.map(({ top, height }) => ({ top, height }))).toEqual(
      opened.map(({ top, height }) => ({ top, height })),
    );

    await openTab(page, "other.txt");
    await expect.poll(async () => (await layout(page)).filter((img) => img.loaded).length).toBe(0);
    await openTab(page, "images.md");
    await expect.poll(async () => (await layout(page)).filter((img) => img.loaded).length).toBeGreaterThan(1);
    expect(Math.abs((await preview.evaluate((root) => root.scrollTop)) - top)).toBeLessThanOrEqual(1);
  });
}

test("does not wait for images in a collapsed <details> or with loading=lazy", async ({ workbench: page }) => {
  const hidden = Array.from({ length: 6 }, (_, n) => `<img src="img/hidden${n}.png" alt="h">`).join("\n");
  const preview = await openDocument(
    page,
    `<details><summary>More</summary>\n${hidden}\n</details>\n\n` +
      `<img src="img/lazy.png" alt="lazy" loading="lazy">\n\n![last](img/last.png)`,
    "Preview Only",
  );
  await expect(preview.getByAltText("last")).toHaveAttribute("src", /^data:image\/png/);
  await expect(preview.getByAltText("lazy")).toHaveAttribute("src", /^data:image\/png/);
  expect(await ipcCalls(page, "fs_read_image")).toHaveLength(2);
  await preview.getByText("More").click();
  await expect.poll(async () => (await ipcCalls(page, "fs_read_image")).length).toBeGreaterThan(3);
});
