import type { EditorView } from "@codemirror/view";
import type { Locator, Page } from "@playwright/test";
import { expect, openFromTree, PROJECT, stubDesktop, test } from "./fixtures";

type CmContent = HTMLElement & { cmTile: { view: EditorView } };

// WebKit serializes a computed `-webkit-filter()` image as `filter()`.
const FILTERED = /(?:-webkit-)?filter\(/;

// The nearest background that draws an image: a gradient alone, such as the editor's
// right margin guide on `.cm-content`, is not the workbench background image.
async function paintedBackground(target: Locator) {
  return target.evaluate((el) => {
    for (let node: Element | null = el; node; node = node.parentElement) {
      const image = getComputedStyle(node).backgroundImage;
      if (image.includes("url(")) return image;
    }
    return "none";
  });
}

async function webkitFallbackCss(page: Page) {
  return page.evaluate(() => {
    for (const sheet of document.styleSheets) {
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of Array.from(rules)) {
        if (!("cssRules" in rule) || !(rule as CSSGroupingRule).cssText.includes("-webkit-filter(")) continue;
        // Under `:root`, so the copy outranks the layered rule wherever the dev server inserts
        // that stylesheet, before or after this one.
        return Array.from((rule as CSSGroupingRule).cssRules)
          .map((inner) => {
            const style = inner as CSSStyleRule;
            const selectors = style.selectorText.split(",").map((selector) => `:root ${selector.trim()}`);
            return `${selectors.join(", ")} { ${style.style.cssText} }`;
          })
          .join("\n");
      }
    }
    return "";
  });
}

async function paintedColors(element: Locator, imageColor: number[]) {
  const screenshot = await element.screenshot({ animations: "disabled", scale: "css" });
  return element.evaluate(
    async (el, { png, imageColor }) => {
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d")!;
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      canvas.width = image.width;
      canvas.height = image.height;
      ctx.drawImage(image, 0, 0);
      const { data } = ctx.getImageData(0, 0, image.width, image.height);
      const glyph = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).firstChild()?.parentElement ?? el;
      const foreground = getComputedStyle(glyph).color.match(/\d+/g)!.slice(0, 3).map(Number);
      // Glyph edges are blended with the background. Require pixels near the ink color
      // while allowing for differences in font rasterization.
      const inkTolerance = Math.max(...foreground.map((channel, index) => Math.abs(channel - imageColor[index]!))) / 8;
      let textPixels = 0;
      let imagePixels = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (foreground.every((channel, index) => Math.abs(data[i + index]! - channel) <= inkTolerance)) textPixels++;
        if (imageColor.every((channel, index) => Math.abs(data[i + index]! - channel) <= 1)) imagePixels++;
      }
      return { textPixels, imagePixels };
    },
    { png: screenshot.toString("base64"), imageColor },
  );
}

test("the background image stays behind editor text and tool window labels", async ({
  workbench: page,
  browserName,
}) => {
  const editor = await openFromTree(page, "build.gradle.kts");
  const content = editor.locator(".cm-content");
  await content.evaluate((el) => {
    const { view } = (el as CmContent).cmTile;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "MMMMMMMMMMMMMMMM" },
      selection: { anchor: 0 },
    });
  });
  const line = editor.locator(".cm-line").first();
  const project = page.getByRole("tree", { name: "Project" }).getByText(PROJECT, { exact: true });
  await content.blur();
  // Keep the larger glyphs when CodeMirror redraws its lines after the image changes.
  await page.addStyleTag({ content: ".cm-content .cm-line { font-size: 24px; font-weight: 900; }" });
  await project.evaluate((el) => {
    el.style.fontSize = "24px";
    el.style.fontWeight = "900";
  });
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
    document.documentElement.style.setProperty("--bg-editor", "white");
    document.documentElement.style.setProperty("--bg-island", "white");
    applyBackgroundImage({ path: "/image.png", opacity: 100, fill: "scale", anchor: "center" });
  });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--background-image")))
    .toContain("blob:");
  const surfaces = [
    ["editor", line],
    ["Project tool window", project],
  ] as const;
  if (browserName === "webkit") {
    const supportsColorMix = await page.evaluate(() => CSS.supports("color", "color-mix(in srgb, red 50%, blue)"));
    for (const [surface, target] of surfaces) {
      const backgroundImage = await paintedBackground(target);
      if (supportsColorMix) {
        expect(backgroundImage, `${surface} uses the layered rule on color-mix WebKit`).toContain("linear-gradient");
        expect(backgroundImage, `${surface} does not use the cached -webkit-filter() background`).not.toMatch(FILTERED);
      } else {
        expect(backgroundImage, `${surface} uses the filter fallback before color-mix()`).toMatch(FILTERED);
      }
    }
  }
  for (const opacity of [100, 30]) {
    await page.evaluate(async (opacity) => {
      const appearance = "/src/features/settings/appearanceRuntime.ts";
      const { applyBackgroundImage } = await import(/* @vite-ignore */ appearance);
      applyBackgroundImage({ path: "/image.png", opacity, fill: "scale", anchor: "center" });
    }, opacity);
    await expect(line).toHaveCSS("font-size", "24px");
    const imageColor = [30, 180, 90].map((channel) => Math.round(255 + ((channel - 255) * opacity) / 100));
    for (const [surface, target] of surfaces) {
      const { textPixels, imagePixels } = await paintedColors(target, imageColor);
      expect(textPixels, `${surface} glyphs retain their theme color at ${opacity}% image opacity`).toBeGreaterThan(0);
      expect(imagePixels, `${surface} image is visible at ${opacity}% opacity behind the glyphs`).toBeGreaterThan(0);
    }
  }
  if (browserName === "webkit") {
    const fallbackCss = await webkitFallbackCss(page);
    expect(fallbackCss).toContain("background-image: -webkit-filter(");
    await page.addStyleTag({ content: fallbackCss });
    const imageColor = [30, 180, 90].map((channel) => Math.round(255 + ((channel - 255) * 30) / 100));
    for (const [surface, target] of surfaces) {
      const backgroundImage = await paintedBackground(target);
      expect(backgroundImage, `${surface} filter fallback is applied`).toMatch(FILTERED);
      const { imagePixels } = await paintedColors(target, imageColor);
      expect(imagePixels, `${surface} filter fallback paints the image before color-mix()`).toBeGreaterThan(0);
    }
  }
});

test("a Markdown tab draws the background image fixed to the window, not once per pane (#10680)", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const appearance = "/src/features/settings/appearanceRuntime.ts";
    const { applyBackgroundImage } = await import(/* @vite-ignore */ appearance);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    canvas.getContext("2d")!.fillRect(0, 0, 2, 2);
    window.__ipc.handlers.fs_read_image = () => canvas.toDataURL();
    applyBackgroundImage({ path: "/image.png", opacity: 50, fill: "scale", anchor: "top" });
  });
  await openFromTree(page, "README.md");
  const scroller = page.locator(".cm-scroller").filter({ visible: true }).first();
  await expect(scroller).toBeVisible();
  // A transformed ancestor ties a fixed background to itself: each pane would draw its own copy.
  const transformed = await scroller.evaluate((el) => {
    const found: string[] = [];
    for (let node = el.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.transform !== "none" || style.willChange.includes("transform")) found.push(node.className);
    }
    return found;
  });
  expect(transformed).toEqual([]);
});

test("the editor gutter paints the background image under its own colour (#10681)", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const appearance = "/src/features/settings/appearanceRuntime.ts";
    const { applyBackgroundImage } = await import(/* @vite-ignore */ appearance);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    canvas.getContext("2d")!.fillRect(0, 0, 2, 2);
    window.__ipc.handlers.fs_read_image = () => canvas.toDataURL();
    applyBackgroundImage({ path: "/image.png", opacity: 50, fill: "scale", anchor: "top" });
  });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--background-image")))
    .toContain("blob:");
  const editor = await openFromTree(page, "build.gradle.kts");
  await expect(editor.locator(".cm-gutters")).toHaveCSS("background-image", /url\(/);
});

test("This project only keeps the image in the project's settings and Apply shows it", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const [project, schema, actions] = [
      "/src/platform/project.ts",
      "/src/features/settings/model/schema.ts",
      "/src/platform/actions.ts",
    ];
    const { useProject } = await import(/* @vite-ignore */ project);
    const { setAt, validateSettings } = await import(/* @vite-ignore */ schema);
    const global = validateSettings(useProject.getState().settings);
    let own = global;
    let inProject = false;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 2;
    canvas.getContext("2d")!.fillRect(0, 0, 2, 2);
    Object.assign(window.__ipc.handlers, {
      fs_read_image: () => canvas.toDataURL(),
      settings_get: () => own,
      settings_get_global: () => global,
      settings_project_has: () => inProject,
      settings_set: ({ scope, key, value }: Record<string, string>) => {
        inProject = scope === "project";
        return (own = setAt(own, key, JSON.parse(value!)));
      },
    });
    const { executeAction } = await import(/* @vite-ignore */ actions);
    await executeAction("file.settings", "appearance");
  });
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("checkbox", { name: "This project only" }).click();
  await dialog.getByRole("textbox", { name: /^Image/ }).fill("/pics/a.png");
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--background-image")))
    .toContain("blob:");
  const writes = await page.evaluate(() =>
    window.__ipc.calls.filter((c) => c.cmd === "settings_set").map((c) => c.args as Record<string, string>),
  );
  expect(writes.map(({ scope, key }) => [scope, key])).toEqual([["project", "appearance.backgroundImage"]]);
  await expect(dialog.getByRole("checkbox", { name: "This project only" })).toBeChecked();
});

test("a local slideshow survives focus changes and advances from Find Action", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const project = "/src/platform/project.ts";
    const actions = "/src/platform/actions.ts";
    const { useProject } = await import(/* @vite-ignore */ project);
    const { executeAction } = await import(/* @vite-ignore */ actions);
    const settings = useProject.getState().settings;
    Object.assign(window.__ipc.handlers, {
      "plugin:dialog|open": () => "/photos",
      fs_read_dir: () => ["one.png", "two.png"].map((name) => ({ name, kind: "file", path: "/photos/" + name })),
      fs_read_image: ({ path }: Record<string, string>) => {
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = path === "/photos/one.png" ? "blue" : "green";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        return canvas.toDataURL();
      },
      settings_get: () => settings,
      settings_get_global: () => settings,
      settings_project_has: () => false,
    });
    await executeAction("file.settings", "appearance");
  });
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Choose Folder…" }).click();
  await expect(dialog.getByRole("textbox", { name: /^Image folder/ })).toHaveValue("/photos");
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  const image = () => page.evaluate(() => document.documentElement.style.getPropertyValue("--background-image"));
  await expect.poll(image).toContain("blob:");
  const first = await image();
  await dialog.getByRole("textbox", { name: "Search settings" }).focus();
  expect(await image()).toBe(first);
  await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    const { executeAction } = await import(/* @vite-ignore */ actions);
    await executeAction("view.nextBackgroundImage");
  });
  await expect.poll(image).not.toBe(first);
  expect(await image()).toContain("blob:");
});
