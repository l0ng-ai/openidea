/**
 * Right-margin guides. WebKit painted the whole commit message field, or the whole editor content,
 * in the guide's colour while the guide sat past its right edge (the Commit tool window at its
 * default width, an editor narrower than the hard-wrap column).
 */
import type { Locator } from "@playwright/test";
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";

/** The painted colours of the field's middle row, one per CSS px from its left edge. */
async function paintedRow(field: Locator) {
  const png = await field.screenshot({ animations: "disabled", scale: "css" });
  return field.evaluate(async (_, png) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    const { data } = ctx.getImageData(0, Math.floor(image.height / 2), image.width, 1);
    return Array.from({ length: image.width }, (_, x) => Array.from(data.slice(x * 4, x * 4 + 3)));
  }, png.toString("base64"));
}

function rgb(color: string) {
  return color.match(/\d+/g)!.slice(0, 3).map(Number);
}

test("the commit message field keeps its background when the margin guide is past its edge", async ({
  workbench: page,
}) => {
  await openFromTree(page, "build.gradle.kts");
  await stubDesktop(page);
  await page.evaluate(async (root) => {
    const h = window.__ipc.handlers;
    h.vcs_roots = () => [{ root, operation: null, head: "main", headCommit: "1111111" }];
    h.vcs_branch_info = () => ({
      head: "main",
      headCommit: "1111111",
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: null,
    });
    h.vcs_status = () => [
      {
        path: `${root}/build.gradle.kts`,
        relPath: "build.gradle.kts",
        staged: null,
        unstaged: "modified",
        renamedFrom: null,
      },
    ];
    h.vcs_config_get = () => "configured";
    h.vcs_commit_selection_changes = () => [];
    const vcsModule = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow } = await import(/* @vite-ignore */ vcsModule);
    useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
    await refreshNow();
  }, ROOT);
  await page.keyboard.press("Meta+k");
  const message = page.getByRole("textbox", { name: "Commit message" });
  await expect(message).toBeFocused();
  const field = message.locator("xpath=ancestor::*[contains(@style, '--guide')][1]");
  const { width, background, border } = await field.evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--border)";
    el.append(probe);
    const border = getComputedStyle(probe).color;
    probe.remove();
    return { width: el.getBoundingClientRect().width, background: getComputedStyle(el).backgroundColor, border };
  });
  // 72ch of the editor font is wider than the default tool window.
  const guide = await field.evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;width:72ch";
    el.append(probe);
    const px = probe.getBoundingClientRect().width;
    probe.remove();
    return px;
  });
  expect(guide).toBeGreaterThan(width);
  const row = await paintedRow(field);
  for (const x of [Math.round(width * 0.5), Math.round(width) - 4]) expect(row[x]).toEqual(rgb(background));

  // The guide still draws where it fits.
  // Whole pixels, so the 1px line covers one pixel column whatever font the runner has.
  await field.evaluate((el) => (el as HTMLElement).style.setProperty("--guide", "80px"));
  const x = await field.evaluate((el) => 80 + parseFloat(getComputedStyle(el).getPropertyValue("--pad")));
  const guided = await paintedRow(field);
  expect(guided[x]).toEqual(rgb(border));
  expect(guided[x + 4]).toEqual(rgb(background));
});

test("the editor keeps its background when it is narrower than the right margin", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1000, height: 600 });
  await openFromTree(page, "build.gradle.kts");
  const content = page.locator(".cm-content").first();
  await expect(content).toBeVisible();
  const { box, contentWidth, guide, background, guideColor } = await content.evaluate((el) => {
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;width:120ch";
    el.append(probe);
    const guide = probe.getBoundingClientRect().width;
    probe.remove();
    const color = document.createElement("span");
    color.style.color = "var(--border-right-margin)";
    el.append(color);
    const guideColor = getComputedStyle(color).color;
    color.remove();
    const c = el.getBoundingClientRect();
    const s = el.closest(".cm-scroller")!.getBoundingClientRect();
    return {
      box: {
        x: c.left,
        y: c.top,
        width: Math.min(c.right, s.right) - c.left,
        height: Math.min(c.bottom, s.bottom) - c.top,
      },
      contentWidth: c.width,
      guide,
      background: getComputedStyle(el.closest(".cm-editor")!).backgroundColor,
      guideColor,
    };
  });
  expect(guide).toBeGreaterThan(contentWidth);
  const png = await page.screenshot({ clip: box, animations: "disabled", scale: "css" });
  // Below the file's last line, near the visible right edge.
  const { painted, edge } = await content.evaluate(async (_, png) => {
    const image = new Image();
    image.src = `data:image/png;base64,${png}`;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    const row = ctx.getImageData(0, image.height - 8, image.width, 1).data;
    return {
      painted: Array.from(row.slice((image.width - 8) * 4, (image.width - 8) * 4 + 3)),
      // The right-margin guide that lies past the content is clamped to the last visible pixel.
      edge: Array.from({ length: 4 }, (_, i) =>
        Array.from(row.slice((image.width - 4 + i) * 4, (image.width - 4 + i) * 4 + 3)),
      ),
    };
  }, png.toString("base64"));
  expect(painted).toEqual(rgb(background));
  const guideRgb = rgb(guideColor);
  const backgroundRgb = rgb(background);
  const nearGuide = edge.some((pixel) => {
    let toGuide = 0;
    let toBackground = 0;
    for (const [i, value] of pixel.entries()) {
      toGuide += Math.abs(value - guideRgb[i]!);
      toBackground += Math.abs(value - backgroundRgb[i]!);
    }
    return toGuide < toBackground;
  });
  expect(nearGuide).toBe(true);
});
