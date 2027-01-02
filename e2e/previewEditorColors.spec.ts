import type { Page } from "@playwright/test";
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

// UI theme, then an editor colour scheme of the other brightness.
const COMBOS = [
  ["light", "dark"],
  ["dark", "light"],
] as const;

async function appearance(page: Page, theme: string, colorScheme: string) {
  await page.evaluate(
    async ({ theme, colorScheme }) => {
      const projectModule = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ projectModule);
      const { settings, project } = useProject.getState();
      const current = settings ?? project?.settings;
      if (!current) throw new Error("Expected project settings");
      useProject.setState({
        settings: {
          ...current,
          appearance: { ...current.appearance, theme },
          editor: { ...current.editor, colorScheme },
        },
      });
    },
    { theme, colorScheme },
  );
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

const colors = (el: Element) => {
  const style = getComputedStyle(el);
  return { bg: style.backgroundColor, fg: style.color };
};

/** Lowest WCAG contrast of the text under `scope`, against the background actually painted behind it. */
const minContrast = (scope: Element) => {
  const parse = (c: string): number[] => {
    const srgb = /color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)(?: \/ ([\d.e-]+))?\)/.exec(c);
    if (srgb) return [+srgb[1]! * 255, +srgb[2]! * 255, +srgb[3]! * 255, srgb[4] === undefined ? 1 : +srgb[4]];
    const rgb = /rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)/.exec(c);
    if (rgb) return [+rgb[1]!, +rgb[2]!, +rgb[3]!, rgb[4] === undefined ? 1 : +rgb[4]];
    throw new Error(`Unexpected colour ${c}`);
  };
  const over = (top: number[], under: number[]) =>
    [0, 1, 2].map((i) => top[i]! * top[3]! + under[i]! * (1 - top[3]!)).concat(1);
  const luminance = (c: number[]) => {
    const f = (x: number) => ((x /= 255) <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
  };
  const ratios: number[] = [];
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    const layers: number[][] = [];
    for (let e: Element | null = node.parentElement; e; e = e.parentElement)
      layers.push(parse(getComputedStyle(e).backgroundColor));
    const bg = layers.reverse().reduce((under, top) => over(top, under), [255, 255, 255, 1]);
    const fg = over(parse(getComputedStyle(node.parentElement!).color), bg);
    const [a, b] = [luminance(fg) + 0.05, luminance(bg) + 0.05];
    ratios.push(Math.max(a, b) / Math.min(a, b));
  }
  return Math.min(...ratios);
};

// Painted as a background image, so read the colour the hit uses rather than its background-color.
const searchResultContrast = (el: Element) => {
  const probe = document.createElement("span");
  probe.style.backgroundColor = getComputedStyle(el).getPropertyValue("--bg-search-result");
  probe.style.color = getComputedStyle(el.querySelector("[class*='tok-']") ?? el).color;
  el.append(probe);
  const rgb = (c: string) => (/(\d+), (\d+), (\d+)/.exec(c) ?? []).slice(1).map(Number);
  const lum = (c: number[]) =>
    [0.2126, 0.7152, 0.0722].reduce((sum, w, i) => {
      const x = c[i]! / 255;
      return sum + w * (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
    }, 0);
  const style = getComputedStyle(probe);
  const [a, b] = [lum(rgb(style.backgroundColor)) + 0.05, lum(rgb(style.color)) + 0.05];
  probe.remove();
  return Math.max(a, b) / Math.min(a, b);
};

for (const [theme, scheme] of COMBOS) {
  test(`${theme} theme, ${scheme} scheme: the Problems preview paints with the editor's colours`, async ({
    workbench: page,
  }, info) => {
    await page.setViewportSize({ width: 1000, height: 760 });
    await openFromTree(page, "build.gradle.kts");
    await appearance(page, theme, scheme);
    await page.evaluate(async () => {
      const projectModule = "/src/platform/project.ts";
      const problemsModule = "/src/features/code-insight/problemsStore.ts";
      const { useProject } = await import(/* @vite-ignore */ projectModule);
      const { applyDiagnosticsEvent } = await import(/* @vite-ignore */ problemsModule);
      const path = `${useProject.getState().project.root}/build.gradle.kts`;
      applyDiagnosticsEvent(path, "kotlin", [
        {
          range: { start: { line: 2, col: 0 }, end: { line: 2, col: 6 } },
          severity: "error",
          source: "kotlin",
          message: "Invalid plugin configuration",
        },
      ]);
    });

    await page.getByRole("button", { name: "Problems", exact: true }).click();
    const pane = page.locator('[data-toolwindow="problems"]');
    await pane.getByRole("button", { name: "Options", exact: true }).click();
    const showPreview = page.getByRole("menuitemcheckbox", { name: "Show Preview", exact: true });
    if ((await showPreview.getAttribute("aria-checked")) !== "true") await showPreview.click();
    else await page.keyboard.press("Escape");
    await pane
      .getByRole("tree", { name: "Problems" })
      .getByRole("treeitem", { name: /Invalid plugin configuration/ })
      .click();
    const preview = pane.getByRole("region", { name: "Preview", exact: true });
    await expect(preview).toContainText("class OrderController");
    await pane.screenshot({ path: info.outputPath("problems-preview.png"), animations: "disabled" });

    const editor = await page.locator(".cm-editor").first().evaluate(colors);
    expect(await preview.evaluate(colors)).toEqual(editor);
    const gutter = await preview.locator('[data-line="0"] > span').first().evaluate(colors);
    const editorGutter = await page.locator(".cm-editor .cm-gutters").first().evaluate(colors);
    const lineNumber = await page
      .locator(".cm-editor .cm-lineNumbers .cm-gutterElement:not(.cm-activeLineGutter)")
      .filter({ hasText: /^\d+$/ })
      .first()
      .evaluate(colors);
    expect(gutter).toEqual({ bg: editorGutter.bg, fg: lineNumber.fg });
  });

  test(`${theme} theme, ${scheme} scheme: Find Usages hits stay readable`, async ({ workbench: page }) => {
    await page.setViewportSize({ width: 1120, height: 720 });
    await stubDesktop(page);
    await appearance(page, theme, scheme);
    await page.evaluate(async () => {
      const lines = Array.from({ length: 12 }, () => "");
      lines[3] = "  record(orderTotal);";
      lines[7] = "  return orderTotal;";
      const backend = "/src/editor/core/backend.ts";
      const { docBackend } = await import(/* @vite-ignore */ backend);
      docBackend().files.set("/dev/acme-api/src/orderTotals.ts", lines.join("\n"));
      window.__ipc.handlers.fs_read_text = () => lines.join("\n");
      const actionsModule = "/src/platform/actions.ts";
      const { executeAction } = await import(/* @vite-ignore */ actionsModule);
      await executeAction("find.showUsageResults", {
        symbol: "orderTotal",
        locations: [3, 7].map((line) => ({
          path: "/dev/acme-api/src/orderTotals.ts",
          range: { start: { line, col: 9 }, end: { line, col: 19 } },
        })),
      });
    });
    const view = page.getByRole("region", { name: "Find Usages", exact: true });
    await view.getByRole("treeitem").filter({ hasText: "record(orderTotal)" }).click();
    const marks = view.getByRole("region", { name: "Preview", exact: true }).locator(".cm-openidea-searchResult");
    await expect(marks).toHaveCount(2);
    // The selected row's hit and the other one.
    for (const mark of await marks.all()) expect(await mark.evaluate(searchResultContrast)).toBeGreaterThan(4.5);
  });

  test(`${theme} theme, ${scheme} scheme: the Replace in Files preview paints with the editor's colours`, async ({
    workbench: page,
  }, info) => {
    await page.setViewportSize({ width: 1200, height: 760 });
    await stubDesktop(page);
    await openFromTree(page, "build.gradle.kts");
    await appearance(page, theme, scheme);
    await page.evaluate(async () => {
      const before = "package acme\nval service = OrderService()\nval count = 2\n";
      const backendModule = "/src/editor/core/backend.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendModule);
      docBackend().files.set("/dev/acme-api/Orders.kt", before);
      window.__ipc.handlers.search_validate = () => null;
      window.__ipc.handlers.replace_preview = () => ({
        before,
        after: before.replace("OrderService", "OrdersApi"),
        edits: [{ range: { start: { line: 1, col: 14 }, end: { line: 1, col: 26 } }, new_text: "OrdersApi" }],
      });
      window.__ipc.handlers.search_start = ({ onEvent }) => {
        setTimeout(() => {
          window.__ipc.send(onEvent, {
            type: "file",
            file: {
              path: "/dev/acme-api/Orders.kt",
              relPath: "Orders.kt",
              matches: [{ line: 1, text: "val service = OrderService()", ranges: [[14, 26]], textOffset: 0 }],
            },
          });
          window.__ipc.send(onEvent, {
            type: "done",
            summary: { files: 1, matches: 1, limitHit: false, cancelled: false, elapsedMs: 1 },
          });
        }, 20);
        return null;
      };
    });
    await page.keyboard.press("Meta+Shift+r");
    const popup = page.getByRole("dialog", { name: "Replace in Files", exact: true });
    await popup.getByRole("textbox", { name: "Text to find", exact: true }).fill("OrderService");
    await popup.getByRole("textbox", { name: "Replace with", exact: true }).fill("OrdersApi");
    await popup.getByRole("listbox", { name: "Matches" }).getByRole("option").first().click();
    // The file's preview: the hit takes the scheme's search result colour under the scheme's text.
    const hit = popup.locator(".cm-openidea-searchResult").first();
    await expect(hit).toHaveText("OrderService");
    expect(await hit.evaluate(searchResultContrast)).toBeGreaterThan(4.5);
    await popup.getByRole("checkbox", { name: "Preview", exact: true }).check();
    const preview = popup.getByRole("region", { name: "Replace preview", exact: true });
    await expect(preview.locator('[data-kind="add"]')).toHaveCount(1);
    await popup.screenshot({ path: info.outputPath("replace-preview.png"), animations: "disabled" });

    const editor = await page.locator(".cm-editor").first().evaluate(colors);
    expect(await preview.evaluate(colors)).toEqual(editor);
    // The changed lines' +/- signs and text.
    for (const kind of ["del", "add"]) {
      const row = preview.locator(`[data-kind="${kind}"]`);
      expect(await row.locator("> span").nth(1).evaluate(minContrast)).toBeGreaterThan(4.5);
      expect(await row.locator("> span").nth(2).evaluate(minContrast)).toBeGreaterThan(4.5);
    }
  });
}
