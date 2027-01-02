import { expect, stubDesktop, test } from "./fixtures";

const PATH = "/dev/acme-api/pages/index.xml";
const PAGE = `<view class="header">
  <text>Acme orders</text>
  <image src="assets/logo.png" mode="aspectFit" />
  <button bindtap="openOrders">Orders</button>
</view>
`;
/** A logo on a transparent ground: 640 × 360, twice the size it is shown at. */
const LOGO = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
    <circle cx="200" cy="180" r="110" fill="#3574f0"/><circle cx="320" cy="180" r="110" fill="#f0a732" fill-opacity=".85"/>
    <circle cx="440" cy="180" r="110" fill="#55a76a" fill-opacity=".85"/></svg>`,
)}`;

for (const theme of ["light", "dark"] as const) {
  test(`a plugin's picture shows below the hover text without moving the popup (${theme})`, async ({
    workbench: page,
  }, info) => {
    await page.evaluate(
      async ({ path, text, mode }) => {
        document.documentElement.dataset.theme = mode;
        const backend = "/src/editor/core/backend.ts";
        (await import(/* @vite-ignore */ backend)).docBackend().files.set(path, text);
        const service = "/src/workbench/contributions.ts";
        await (await import(/* @vite-ignore */ service)).editorService().openFile(path);
      },
      { path: PATH, text: PAGE, mode: theme },
    );
    const source = page.locator(".cm-content span", { hasText: "assets/logo.png" }).last();
    await expect(source).toBeVisible();
    await stubDesktop(page);
    await page.evaluate((logo) => {
      window.__ipc.handlers.lsp_hover = () => ({
        contents: { kind: "markdown", value: "**logo.png** · `assets/logo.png`" },
        range: null,
        image: { path: "/dev/acme-api/assets/logo.png", width: 640, height: 360 },
      });
      window.__ipc.handlers.fs_read_image = () =>
        new Promise((resolve) => window.addEventListener("show-picture", () => resolve(logo), { once: true }));
    }, LOGO);

    await source.hover();
    const hover = page.locator(".cm-lsp-hover-doc");
    await expect(hover).toContainText("assets/logo.png");
    const before = (await hover.boundingBox())!;
    await page.evaluate(() => window.dispatchEvent(new Event("show-picture")));
    const picture = hover.getByRole("img", { name: "logo.png" });
    await expect(picture).toBeVisible();
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(640);
    expect(await hover.boundingBox()).toEqual(before);

    const shown = (await picture.boundingBox())!;
    expect([shown.width, shown.height]).toEqual([320, 180]);
    const text = (await hover.locator(".cm-lsp-markdown").boundingBox())!;
    expect(shown.y).toBeGreaterThanOrEqual(text.y + text.height);
    await expect(hover.getByRole("button", { name: "Edit Source" })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("hover-image.png"), animations: "disabled" });
  });
}
