import type { ReviewRequest } from "../src/bindings";
import { expect, test } from "./fixtures";

test("a plugin review browses snapshots in the native tree, preview and read-only editor", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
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
      review: async (_plugin: string, _view: string, _id: string, request: ReviewRequest) => {
        const comparisonKey = "config:1-" + stage;
        const diff = {
          left: "timeout = 10\n",
          right: `timeout = ${stage}0\n`,
          leftLabel: "Stage 1",
          rightLabel: `Stage ${stage}`,
          title: "config.toml",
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
            if (request.value !== comparisonKey) throw new Error("Comparison unavailable");
            expanded = true;
            break;
          case "preview":
            return { kind: "diff", value: diff };
          case "activate":
            return { kind: "opened", value: { name: "config.toml", diff } };
        }
        return { kind: "done" };
      },
    });
    usePlugins.setState({
      plugins: [{ ...template, id: pluginId, status: "inactive" }],
      ui: [
        {
          pluginId,
          point: "views",
          key: "changes",
          decl: { id: "changes", title: "Changes", location: "left", review: true },
        },
      ],
    });
  });
  await page.locator('[data-stripe-button="plugin.test.review.changes"]').click();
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
    const [item] = usePlugins.getState().ui;
    usePlugins.setState({ ui: [{ ...item, decl: { ...item.decl, reviewGeneration: "2" } }] });
  });
  await expect(pane.getByRole("treeitem")).toHaveCount(3);
  await button("Collapse All").click();
  await expect(file).toBeHidden();
  await expect(pane.getByRole("alert")).toHaveCount(0);
});
