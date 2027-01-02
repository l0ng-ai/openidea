import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import type { ReviewRequest } from "../src/bindings";
import { expect, test } from "./fixtures";

async function installReview(page: Page, reviewInEditor = false) {
  await page.evaluate(async (reviewInEditor) => {
    if (reviewInEditor) {
      const project = "/src/platform/project.ts";
      const { useProject } = await import(/* @vite-ignore */ project);
      useProject.setState({ settings: { editor: { tabs: { previewTab: false } } } });
    }
    const backend = "/src/features/plugins/backend.ts";
    const store = "/src/features/plugins/store.ts";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backend);
    const { usePlugins } = await import(/* @vite-ignore */ store);
    const base = createMemoryPluginsBackend();
    const pluginId = "test.review";
    const template = (await base.list()).plugins[0];
    let directory = true;
    let expanded = true;
    let stage = 2;
    let mount = 0;
    let session = 0;
    const item = (key: string, label: string) => ({
      key,
      label,
      parent: directory && key !== "src" ? "src" : null,
      expanded: key === "src" && expanded,
      expandable: key === "src",
      detail: directory ? null : "src",
      icon: key === "src" ? "folder" : null,
    });
    setPluginsBackend({
      ...base,
      webPageUrl: async () => "/compare.html",
      review: async (_plugin: string, _view: string, _id: string, request: ReviewRequest) => {
        const comparisonKey = "config:1-" + stage;
        const notes = (request.kind === "activate" || request.kind === "preview") && request.value.rowKey === "notes";
        const diff = {
          left: "timeout = 10\n",
          right: notes ? "notes\n" : `timeout = ${stage}0\n`,
          leftLabel: "Stage 1",
          rightLabel: `Stage ${stage}`,
          title: notes ? "notes.md" : "config.toml",
        };
        switch (request.kind) {
          case "open":
            directory = true;
            expanded = true;
            return { kind: "mounted", value: String(++mount) };
          case "render":
            return {
              kind: "model",
              value: {
                directory,
                status: null,
                toolbar: [
                  { id: "pair", label: stage === 2 ? "Stage 1 → 3" : "Stage 1 → 2", icon: null, enabled: true },
                ],
                rows: [
                  ...(directory ? [{ item: item("src", "src"), file: null }] : []),
                  {
                    item: item("config", "config.toml"),
                    file: { name: "src/config.toml", status: "conflicted", comparisonKey },
                  },
                  {
                    item: item("notes", "notes.md"),
                    file: { name: "src/notes.md", status: "added", comparisonKey: "notes:added" },
                  },
                ],
              },
            };
          case "tree":
            if (request.value.kind === "collapse") expanded = false;
            if (request.value.kind === "expand") expanded = true;
            if (request.value.kind === "button") stage = stage === 2 ? 3 : 2;
            break;
          case "collapseAll":
            expanded = false;
            break;
          case "expandAll":
            expanded = true;
            break;
          case "groupByDirectory":
            directory = request.value;
            break;
          case "locate":
            if (request.value !== comparisonKey && request.value !== "notes:added")
              throw new Error("Comparison unavailable");
            expanded = true;
            break;
          case "preview":
            return { kind: "diff", value: diff };
          case "activate":
            if (notes)
              return {
                kind: "discussion",
                value: {
                  session: String(++session),
                  diff,
                  path: diff.title,
                  review: { canComment: true, threads: [] },
                },
              };
            return { kind: "opened", value: { name: diff.title, diff } };
        }
        return { kind: "done" };
      },
    });
    usePlugins.setState({
      plugins: [{ ...template, id: pluginId, status: "inactive" }],
      ui: [
        {
          pluginId,
          point: "webTabs",
          key: "comparison",
          decl: { id: "comparison", title: "Compare", web: "web/compare.html", review: true },
        },
        {
          pluginId,
          point: "views",
          key: "changes",
          decl: { id: "changes", title: "Changes", location: "left", review: true, reviewInEditor },
        },
      ],
    });
  }, reviewInEditor);
}

async function openReview(page: Page, reviewInEditor = false) {
  await installReview(page, reviewInEditor);
  await page.locator('[data-stripe-button="plugin.test.review.changes"]').click();
}

test("a plugin review browses snapshots in the native tree, preview and read-only editor", async ({
  workbench: page,
}) => {
  await openReview(page);
  const pane = page.locator("[data-readonly-review]");
  const file = pane.getByRole("treeitem", { name: /config.toml/ }).last();
  await file.click();
  const preview = pane.locator(".cm-merge-b .cm-content");
  await expect(preview).toHaveText("timeout = 20");
  await expect(preview).toHaveAttribute("contenteditable", "false");
  const chevron = pane.getByRole("treeitem", { name: "src", exact: true }).locator("[data-tree-toggle]");
  await chevron.click();
  await expect(file).toBeHidden();
  await expect(pane).toHaveAttribute("aria-busy", "false");
  await chevron.click();
  await file.click();
  await expect(preview).toHaveText("timeout = 20");
  await file.press("Enter");
  const editor = page.locator(".cm-merge-b .cm-content:visible").last();
  await expect(page.locator(".cm-merge-b .cm-content")).toHaveCount(2);
  await expect(editor).toHaveAttribute("contenteditable", "false");
  await pane.getByText("Stage 1 → 3").click();
  await expect(preview).toHaveText("timeout = 30");
  await expect(editor).toHaveText("timeout = 20");
  const button = (name: string) => pane.getByRole("button", { name, exact: true });
  await button("Select Opened File").click();
  await expect(pane.getByRole("alert")).toHaveText("Comparison unavailable");
  await file.click();
  await page.keyboard.press("Enter");
  await expect(editor).toHaveText("timeout = 30");
  await button("Collapse All").click();
  await expect(file).toBeHidden();
  await button("Select Opened File").click();
  await expect(file).toHaveAttribute("aria-selected", "true");
  await button("View Options").click();
  await page.getByText("Directory", { exact: true }).last().click();
  await expect(pane.getByRole("treeitem")).toHaveCount(2);
  await button("Preview Diff").click();
  await expect(preview).toHaveCount(0);

  // Find Action takes focus from the tree but must still target this review.
  await file.click();
  await page.keyboard.press("Meta+Shift+A");
  const search = page.getByRole("dialog", { name: "Search Everywhere", exact: true });
  await search.getByRole("combobox").fill("Preview Diff");
  await search.getByRole("option", { name: /Preview Diff/ }).click();
  await page.keyboard.press("Escape");
  await expect(preview).toHaveText("timeout = 30");

  // The manifest is identical after reload. Only the host registration changed.
  await page.evaluate(async () => {
    const store = "/src/features/plugins/store.ts";
    const { usePlugins } = await import(/* @vite-ignore */ store);
    usePlugins.setState({
      ui: usePlugins
        .getState()
        .ui.map((item: { decl: object }) => ({ ...item, decl: { ...item.decl, reviewGeneration: "2" } })),
    });
  });
  await expect(pane.getByRole("treeitem")).toHaveCount(3);
  await button("Collapse All").click();
  await expect(file).toBeHidden();
  await expect(pane.getByRole("alert")).toHaveCount(0);
});

test("an opted-in review reuses a Diff tab until double-click or Enter keeps it", async ({ workbench: page }) => {
  await openReview(page, true);
  const pane = page.locator("[data-readonly-review]");
  const config = pane.getByRole("treeitem", { name: /config.toml/ });
  const notes = pane.getByRole("treeitem", { name: /notes.md/ });
  const tabs = page.getByRole("tablist", { name: "Editor tabs" });
  const configTab = tabs.getByRole("tab", { name: "config.toml" });
  const notesTab = tabs.getByRole("tab", { name: "notes.md" });
  const inline = pane.locator(".cm-merge-b .cm-content");

  await config.click();
  await expect(configTab).toBeVisible();
  await expect(inline).toHaveCount(0);
  await expect(pane.getByRole("tree")).toBeFocused();
  await expect(page.locator(".cm-merge-b .cm-content:visible")).toHaveAttribute("contenteditable", "false");
  await notes.click();
  await expect(notesTab).toBeVisible();
  await expect(configTab).toHaveCount(0);
  await expect(page.locator(".cm-merge-b .cm-content:visible")).toHaveText("notes");
  await notes.dblclick();
  await config.click();
  await expect(configTab).toBeVisible();
  await expect(notesTab).toBeVisible();
  await expect(pane.getByRole("tree")).toBeFocused();
  await page.keyboard.press("Enter");
  await pane.getByRole("button", { name: "Stage 1 → 3" }).click();
  await config.click();
  await expect(tabs.getByRole("tab", { name: "config.toml" })).toHaveCount(2);

  await pane.getByRole("button", { name: "Preview Diff" }).click();
  await notes.click();
  await expect(inline).toHaveText("notes");
  await expect(notesTab).toHaveAttribute("aria-selected", "false");
});

test("a review preview keeps an unsent comment when selecting another file", async ({ workbench: page }) => {
  await openReview(page, true);
  const pane = page.locator("[data-readonly-review]");
  const notes = pane.getByRole("treeitem", { name: /notes.md/ });
  await notes.click();
  const right = page.locator(".cm-editor.cm-merge-b:visible");
  await right.locator(".cm-line").filter({ hasText: "notes" }).hover();
  await right.locator('.cm-reviewControls[data-line="0"] .cm-reviewControl-add').click();
  const draft = right.getByRole("textbox", { name: "Add Review Comment" });
  await draft.pressSequentially("Unsent draft");
  await pane.getByRole("treeitem", { name: /config.toml/ }).click();
  await expect(right.locator(".cm-content")).toHaveText("timeout = 20");
  await notes.click();
  await expect(draft).toHaveText("Unsent draft");
  await expect(page.getByRole("tab", { name: "notes.md" })).toHaveCount(1);
});

async function openComparison(page: Page, key: string) {
  await page.evaluate(async (key) => {
    const path = "/src/features/plugins/runtimeUi.tsx";
    const { handleRuntimeEvent } = await import(/* @vite-ignore */ path);
    handleRuntimeEvent({
      type: "openWebTab",
      pluginId: "test.review",
      tab: { tabId: "comparison", key, title: key, focus: true, placement: "active" },
    });
  }, key);
}

test("a web tab keeps its own native review within the visible slot", async ({ workbench: page }) => {
  const bridge = (await readFile("src/features/plugins/views/frame-bridge.js", "utf8")).trim().replace(/;$/, "");
  const html = await readFile("crates/ide-plugin/tests/fixtures/change-review/web/compare.html", "utf8");
  await page.route("**/compare.html*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: html.replace("</head>", () => `<script>(${bridge})(null);</script></head>`),
    }),
  );
  await installReview(page);
  await openComparison(page, "First");
  const frame = page.locator('iframe[data-plugin-webview="test.review"]:visible').contentFrame();
  const pane = page.locator("[data-readonly-review]:visible");
  const preview = pane.locator(".cm-merge-b .cm-content");
  await expect(preview).toHaveText("timeout = 20");
  await expect(preview).toHaveAttribute("contenteditable", "false");
  await frame.getByRole("button", { name: "notes.md" }).click();
  await expect(preview).toHaveText("notes");
  await pane
    .getByRole("treeitem", { name: /config.toml/ })
    .last()
    .click();
  await expect(preview).toHaveText("timeout = 20");
  const slot = frame.locator("main");
  await slot.evaluate((el) => {
    el.style.flex = "none";
    el.style.height = "100vh";
    window.scrollTo(0, 16);
  });
  await page.setViewportSize({ width: 1100, height: 700 });
  await expect
    .poll(async () => {
      const box = await slot.boundingBox();
      const overlay = await pane.locator("..").boundingBox();
      const iframe = await page.locator('iframe[data-plugin-webview="test.review"]:visible').boundingBox();
      return (
        !!box &&
        !!iframe &&
        !!overlay &&
        Math.abs(overlay.y - box.y) < 1 &&
        Math.abs(overlay.width - box.width) < 1 &&
        Math.abs(overlay.y + overlay.height - iframe.y - iframe.height) < 1
      );
    })
    .toBe(true);
  await expect(preview).toHaveText("timeout = 20");
  await frame.getByRole("button", { name: "notes.md" }).click();
  await expect(preview).toHaveText("notes");
  await openComparison(page, "Second");
  await expect(preview).toHaveText("timeout = 20");
  await openComparison(page, "First");
  await expect(preview).toHaveText("notes");
  await frame.getByRole("button", { name: "Close review" }).click();
  await expect(pane).toHaveCount(0);
  await frame.getByRole("button", { name: "config.toml" }).click();
  await expect(preview).toHaveText("timeout = 20");
});
