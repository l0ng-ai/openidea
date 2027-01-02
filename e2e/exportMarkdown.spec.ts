import { expect, stubDesktop, test } from "./fixtures";

const FILE = "/dev/acme-api/docs/orders.md";
const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TEXT = `# Orders

See [totals](#totals) and [the API](../api.md#orders).

![logo](logo.png)

<img src="logo.png" width="4000" height="4000">

> [!WARNING]
> Totals are rounded.

## Totals

\`\`\`ts
export const total = 1;
\`\`\`

The sum is $\\sum_i x_i$.

\`\`\`mermaid
graph TD; Cart-->Order
  click Order "order.md"
\`\`\`
`;

for (const theme of ["light", "dark"] as const)
  test(`Export Markdown File to HTML writes a page that looks like the preview (${theme})`, async ({
    workbench: page,
    context,
  }) => {
    await stubDesktop(page);
    await page.evaluate(
      async ({ file, text, pixel, theme }) => {
        document.documentElement.dataset.theme = theme;
        const h = window.__ipc.handlers;
        h["plugin:dialog|save"] = () => "/dev/acme-api/out/orders.html";
        h.fs_entry_kind = () => {
          throw { kind: "NotFound", message: "no such file" };
        };
        h.fs_read_image = () => pixel;
        h.fs_create_file_bytes = () => null;
        const backendModule = "/src/editor/core/backend.ts";
        const servicesModule = "/src/workbench/contributions.ts";
        const [{ docBackend }, { editorService }] = await Promise.all([
          import(/* @vite-ignore */ backendModule),
          import(/* @vite-ignore */ servicesModule),
        ]);
        docBackend().files.set(file, text);
        await editorService().openFile(file);
      },
      { file: FILE, text: TEXT, pixel: PIXEL, theme },
    );
    const keyword = page.locator("pre .tok-keyword").first();
    await expect(keyword).toBeVisible();
    await page.evaluate(async () => {
      const actionsModule = "/src/platform/actions.ts";
      await (await import(/* @vite-ignore */ actionsModule)).executeAction("markdown.exportHtml");
    });
    const written = await page.evaluate(() => {
      const { args } = window.__ipc.calls.find((c) => c.cmd === "fs_create_file_bytes")!;
      const bytes = Uint8Array.from(atob(args.data as string), (c) => c.charCodeAt(0));
      return { path: args.path, html: new TextDecoder().decode(bytes) };
    });
    expect(written.path).toBe("/dev/acme-api/out/orders.html");

    const exported = await context.newPage();
    const requests: string[] = [];
    exported.on("request", (r) => requests.push(r.url()));
    await exported.setContent(written.html);
    const look = (el: Element) => {
      const { color, fontStyle, fontWeight, borderBottomWidth, borderLeftColor } = getComputedStyle(el);
      return { color, fontStyle, fontWeight, borderBottomWidth, borderLeftColor };
    };
    for (const selector of ["h1", "a[href='#totals']", "aside[data-mdx-callout]", "pre .tok-keyword"]) {
      const preview = await page.locator(`[data-preview-blocks] ${selector}`).first().evaluate(look);
      expect(await exported.locator(selector).first().evaluate(look), selector).toEqual(preview);
    }
    const surface = await page.evaluate(() => {
      const probe = document.body.appendChild(document.createElement("i"));
      probe.style.color = "var(--bg-editor)";
      return getComputedStyle(probe).color;
    });
    await expect(exported.locator("body")).toHaveCSS("background-color", surface);
    await expect(exported.locator("a[href='../api.md#orders']")).toHaveText("the API");
    expect(
      await exported
        .locator("img")
        .first()
        .evaluate((img: HTMLImageElement) => img.naturalWidth),
    ).toBe(1);
    const wide = (await exported.locator("img[width]").boundingBox())!;
    expect(wide.width).toBeLessThan(1000);
    expect(wide.height).toBeCloseTo(wide.width, 0);
    await expect(exported.locator("[data-math-svg] svg")).toBeVisible();
    await expect(exported.locator("[data-mermaid] svg")).toContainText("Cart");
    const orderLink = exported.locator("[data-mermaid] a");
    expect(await orderLink.evaluate((a) => a.getAttribute("href") ?? a.getAttribute("xlink:href"))).toBe(
      "../docs/order.md",
    );
    await expect(exported.locator("[data-mermaid] pre")).toHaveCount(0);
    await exported.locator("a[href='#totals']").click();
    expect(await exported.evaluate(() => document.querySelector(":target")?.textContent)).toBe("Totals");
    expect(requests).toEqual([]);
  });
