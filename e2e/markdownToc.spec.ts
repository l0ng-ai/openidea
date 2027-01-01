import type { Page } from "@playwright/test";
import { expect, openFromTree, test } from "./fixtures";

const LONG_DOC = [
  "# Acme Platform Guide",
  "",
  "This guide walks through setup, authentication, service endpoints, and operational limits.",
  "",
  ...Array.from(
    { length: 12 },
    (_, i) => `Overview paragraph ${i + 1} with enough vertical content to scroll cleanly across sections.`,
  ),
  "",
  "## Getting Started",
  "",
  ...Array.from(
    { length: 10 },
    (_, i) => `Getting started step ${i + 1} describing workspace setup and initial verification.`,
  ),
  "",
  "### Local Development",
  "",
  ...Array.from({ length: 8 }, (_, i) => `Local development detail ${i + 1} covering mock fixtures and hot reload.`),
  "",
  "## Service Endpoints",
  "",
  "| Endpoint | Method | Description |",
  "| :--- | :--- | :--- |",
  "| `/v1/projects` | GET | List configured projects |",
  "| `/v1/builds` | POST | Trigger a verification build |",
  "| `/v1/status` | GET | Inspect cluster health |",
  "",
  ...Array.from(
    { length: 10 },
    (_, i) => `Endpoint documentation line ${i + 1} explaining pagination and error envelopes.`,
  ),
  "",
  "### Rate Limits",
  "",
  ...Array.from({ length: 8 }, (_, i) => `Rate limit policy note ${i + 1} covering burst quotas and backoff headers.`),
  "",
  "## Troubleshooting",
  "",
  ...Array.from(
    { length: 12 },
    (_, i) => `Troubleshooting checklist item ${i + 1} for diagnosing common configuration errors.`,
  ),
  "",
].join("\n");

const EVIDENCE = process.env.EVIDENCE;

async function loadReadme(page: Page, content: string) {
  await openFromTree(page, "README.md");
  await page.evaluate(async (doc) => {
    const backendModule = "/src/editor/core/backend.ts";
    const apiModule = "/src/editor/api.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendModule);
    const { editorsFor } = await import(/* @vite-ignore */ apiModule);
    const path = "/dev/acme-api/README.md";
    docBackend().files.set(path, doc);
    const ed = editorsFor(path)[0];
    if (ed) {
      ed.view.dispatch({
        changes: { from: 0, to: ed.view.state.doc.length, insert: doc },
        selection: { anchor: 0 },
      });
    }
  }, content);
}

test("provides floating and pinnable TOC sidebar in Preview Only and Live Preview", async ({ workbench: page }) => {
  await loadReadme(page, LONG_DOC);

  // Split and Editor Only modes do not render the TOC sidebar.
  await page.getByRole("button", { name: "Editor Only", exact: true }).click();
  await expect(page.locator("[data-markdown-toc]")).toHaveCount(0);

  await page.getByRole("button", { name: "Editor and Preview", exact: true }).click();
  await expect(page.locator("[data-markdown-toc]")).toHaveCount(0);

  // Preview Only: collapsed tick rail sits vertically centered along the right edge, clear of the scrollbar.
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  const preview = page.getByRole("document", { name: "Markdown preview" });
  await expect(preview).toBeVisible();

  const rail = page.locator('[data-markdown-toc="rail"]');
  const railTrigger = rail.getByRole("button", { name: "Table of Contents", exact: true });
  await expect(railTrigger).toBeVisible();
  await expect(rail.locator("[data-toc-tick]")).toHaveCount(6);
  await expect(rail.locator('[data-toc-tick][data-state="active"]')).toHaveCount(1);

  const [previewBox, triggerBox, h1Box] = await Promise.all([
    preview.boundingBox(),
    railTrigger.boundingBox(),
    preview.getByRole("heading", { name: "Acme Platform Guide" }).boundingBox(),
  ]);
  expect(previewBox).not.toBeNull();
  expect(triggerBox).not.toBeNull();
  expect(h1Box).not.toBeNull();
  // Positioned near the right edge, inset past the 10px overlay scrollbar, and vertically centered.
  expect(triggerBox!.x).toBeGreaterThan(previewBox!.x + previewBox!.width * 0.85);
  expect(triggerBox!.x + triggerBox!.width).toBeLessThanOrEqual(previewBox!.x + previewBox!.width - 10);
  const previewMidY = previewBox!.y + previewBox!.height / 2;
  const triggerMidY = triggerBox!.y + triggerBox!.height / 2;
  expect(Math.abs(triggerMidY - previewMidY)).toBeLessThan(20);

  // Hovering the centered tick rail opens the inward floating TOC popover without shifting content.
  await railTrigger.hover();
  const popover = page.locator("[data-markdown-toc-popover]");
  await expect(popover).toBeVisible();
  await expect(popover.getByRole("button", { name: "Service Endpoints", exact: true })).toBeVisible();

  const [h1BoxWithPopover, popoverBox] = await Promise.all([
    preview.getByRole("heading", { name: "Acme Platform Guide" }).boundingBox(),
    popover.boundingBox(),
  ]);
  expect(h1BoxWithPopover!.x).toBeCloseTo(h1Box!.x, 0);
  expect(popoverBox!.x + popoverBox!.width).toBeLessThanOrEqual(previewBox!.x + previewBox!.width - 10);
  expect(Math.abs(popoverBox!.y + popoverBox!.height / 2 - previewMidY)).toBeLessThan(20);

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/01-preview-popover-light.png`, animations: "disabled" });
  }

  // Clicking a heading jumps to that section, closes the unpinned popover, and updates the active tick.
  await popover.getByRole("button", { name: "Service Endpoints", exact: true }).click();
  await expect(popover).toBeHidden();
  await expect(preview.getByRole("heading", { name: "Service Endpoints" })).toBeInViewport();
  await expect(rail.locator("[data-toc-tick]").nth(3)).toHaveAttribute("data-state", "active");
  await expect(rail.locator("[data-toc-tick]").nth(0)).toHaveAttribute("data-state", "passed");

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/02-preview-rail-light.png`, animations: "disabled" });
  }

  // Pinning docks the TOC sidebar to the right without overlapping preview content or its scrollbar.
  await railTrigger.click();
  await expect(popover).toBeVisible();
  await popover.getByRole("button", { name: "Pin Table of Contents", exact: true }).click();

  const pinned = page.locator('[data-markdown-toc="pinned"]');
  await expect(pinned).toBeVisible();
  await expect(rail).toHaveCount(0);

  const [pinnedBox, dockedPreviewBox] = await Promise.all([pinned.boundingBox(), preview.boundingBox()]);
  expect(pinnedBox!.x).toBeGreaterThanOrEqual(dockedPreviewBox!.x + dockedPreviewBox!.width - 1);

  // Clicking a heading while pinned scrolls while keeping the docked sidebar open.
  await pinned.getByRole("button", { name: "Troubleshooting", exact: true }).click();
  await expect(pinned).toBeVisible();
  await expect(preview.getByRole("heading", { name: "Troubleshooting" })).toBeInViewport();
  await expect(pinned.getByRole("button", { name: "Troubleshooting", exact: true })).toHaveAttribute(
    "data-active",
    "true",
  );

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/03-preview-pinned-light.png`, animations: "disabled" });
  }

  // Unpinning returns to the compact tick rail.
  await pinned.getByRole("button", { name: "Unpin Table of Contents", exact: true }).click();
  await expect(railTrigger).toBeVisible();

  // Keyboard navigation opens, moves focus, and Escape returns focus to the trigger.
  await railTrigger.focus();
  await page.keyboard.press("ArrowDown");
  await expect(popover).toBeVisible();
  await page.keyboard.press("Home");
  await expect(popover.getByRole("button", { name: "Acme Platform Guide", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await expect(railTrigger).toBeFocused();

  // Live Preview: TOC appears on the right edge, tracks active heading, jumps cleanly, and updates live as headings are edited.
  await page.getByRole("button", { name: "Live Preview", exact: true }).click();
  const rich = page.locator("[data-markdown-rich-editor]");
  await expect(rich).toBeVisible();

  const liveRail = rich.locator('[data-markdown-toc="rail"]');
  const liveRailTrigger = liveRail.getByRole("button", { name: "Table of Contents", exact: true });
  await expect(liveRailTrigger).toBeVisible();
  await expect(liveRail.locator("[data-toc-tick]")).toHaveCount(6);

  await liveRailTrigger.click();
  const livePopover = rich.locator("[data-markdown-toc-popover]");
  await expect(livePopover).toBeVisible();
  await livePopover.getByRole("button", { name: "Getting Started", exact: true }).click();
  await expect(livePopover).toBeHidden();
  await expect(rich.getByRole("heading", { name: "Getting Started" })).toBeInViewport();

  // Edit a heading directly in Live Preview and verify the TOC updates live.
  const gettingStartedHeading = rich.getByRole("heading", { name: "Getting Started" });
  await gettingStartedHeading.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
  await page.keyboard.type(" Now");
  await expect(gettingStartedHeading).toHaveText("Getting Started Now");

  await liveRailTrigger.hover();
  await expect(livePopover).toBeVisible();
  await expect(livePopover.getByRole("button", { name: "Getting Started Now", exact: true })).toBeVisible();

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/04-live-popover-light.png`, animations: "disabled" });

    // Capture Dark theme evidence in both Live Preview (popover) and Preview Only (rail + pinned).
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(livePopover).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/05-live-popover-dark.png`, animations: "disabled" });

    await page.getByRole("button", { name: "Preview Only", exact: true }).click();
    await expect(rail).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/06-preview-rail-dark.png`, animations: "disabled" });

    await rail.getByRole("button", { name: "Table of Contents", exact: true }).click();
    await expect(popover).toBeVisible();
    await popover.getByRole("button", { name: "Pin Table of Contents", exact: true }).click();
    await expect(pinned).toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/07-preview-pinned-dark.png`, animations: "disabled" });

    // Restore light theme and unpin before continuing assertions.
    await pinned.getByRole("button", { name: "Unpin Table of Contents", exact: true }).click();
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // Toggle visibility off and back on via the registered Markdown action.
  const toggledOff = await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    return (await import(/* @vite-ignore */ actions)).executeAction("markdown.toggleTableOfContents");
  });
  expect(toggledOff).toBe(true);
  await expect(page.locator("[data-markdown-toc]")).toHaveCount(0);

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/00-before-preview-light.png`, animations: "disabled" });
  }

  const toggledOn = await page.evaluate(async () => {
    const actions = "/src/platform/actions.ts";
    return (await import(/* @vite-ignore */ actions)).executeAction("markdown.toggleTableOfContents");
  });
  expect(toggledOn).toBe(true);
  await expect(page.locator('[data-markdown-toc="rail"]')).toBeVisible();

  // Narrow viewport (< 480px preview pane) hides the TOC automatically.
  await page.setViewportSize({ width: 520, height: 720 });
  await expect(page.locator("[data-markdown-toc]")).toHaveCount(0);

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/08-narrow-hidden-light.png`, animations: "disabled" });
  }
});

test("pins TOC individually per tab and persists each Markdown file's pin state across reopen", async ({
  workbench: page,
}) => {
  await loadReadme(page, LONG_DOC);
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();

  // Open a second Markdown file in another tab.
  await page.evaluate(async (doc) => {
    const backendPath = "/src/editor/core/backend.ts";
    const servicePath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ servicePath);
    const notesPath = "/dev/acme-api/NOTES.md";
    docBackend().files.set(notesPath, doc);
    await editorService().openFile(notesPath);
  }, LONG_DOC);

  // Ensure NOTES.md is in Preview Only and starts unpinned (rail).
  await page.getByRole("button", { name: "Preview Only", exact: true }).click();
  await expect(page.locator('[data-markdown-toc="rail"]:visible')).toHaveCount(1);

  // Switch back to README.md and pin its TOC.
  await page.getByRole("tab", { name: /README\.md/ }).click();
  await page.locator('[data-markdown-toc="rail"]:visible button[aria-label="Table of Contents"]').click();
  await page.locator('[data-markdown-toc-popover]:visible button[aria-label="Pin Table of Contents"]').click();
  await expect(page.locator('[data-markdown-toc="pinned"]:visible')).toHaveCount(1);

  // Switching to NOTES.md confirms its TOC stayed unpinned (per-tab isolation).
  await page.getByRole("tab", { name: /NOTES\.md/ }).click();
  await expect(page.locator('[data-markdown-toc="rail"]:visible')).toHaveCount(1);
  await expect(page.locator('[data-markdown-toc="pinned"]:visible')).toHaveCount(0);

  // Close README.md tab and reopen it — README.md remembers its pinned TOC!
  await page.getByRole("tab", { name: /README\.md/ }).click();
  await page.keyboard.press("Meta+W");
  await expect(page.getByRole("tab", { name: /README\.md/ })).toHaveCount(0);

  await page.evaluate(async () => {
    const servicePath = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ servicePath);
    await editorService().openFile("/dev/acme-api/README.md");
  });
  await expect(page.locator('[data-markdown-toc="pinned"]:visible')).toHaveCount(1);

  // Unpin README.md, close and reopen it — README.md remembers it was unpinned!
  await page.locator('[data-markdown-toc="pinned"]:visible button[aria-label="Unpin Table of Contents"]').click();
  await expect(page.locator('[data-markdown-toc="rail"]:visible')).toHaveCount(1);
  await page.keyboard.press("Meta+W");
  await expect(page.getByRole("tab", { name: /README\.md/ })).toHaveCount(0);

  await page.evaluate(async () => {
    const servicePath = "/src/workbench/contributions.ts";
    const { editorService } = await import(/* @vite-ignore */ servicePath);
    await editorService().openFile("/dev/acme-api/README.md");
  });
  await expect(page.locator('[data-markdown-toc="rail"]:visible')).toHaveCount(1);
  await expect(page.locator('[data-markdown-toc="pinned"]:visible')).toHaveCount(0);
});
