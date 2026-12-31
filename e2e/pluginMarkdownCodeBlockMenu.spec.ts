import type { Page } from "@playwright/test";
import { expect, ipcCalls, openFromTree, stubDesktop, test } from "./fixtures";

const DOC_PATH = "/dev/acme-api/README.md";
const SAMPLE = [
  "# Service Flow",
  "",
  "```ts",
  "export const version = 1;",
  "```",
  "",
  "```mermaid",
  "flowchart LR",
  "  Client[Client] --> Api[API]",
  "```",
  "",
].join("\n");

async function loadMarkdown(page: Page) {
  await openFromTree(page, "README.md");
  await page.evaluate(
    async ({ path, doc }) => {
      const backendModule = "/src/editor/core/backend.ts";
      const apiModule = "/src/editor/api.ts";
      const { docBackend } = await import(/* @vite-ignore */ backendModule);
      const { editorsFor } = await import(/* @vite-ignore */ apiModule);
      docBackend().files.set(path, doc);
      const ed = editorsFor(path)[0];
      if (ed) {
        ed.view.dispatch({
          changes: { from: 0, to: ed.view.state.doc.length, insert: doc },
          selection: { anchor: 0 },
        });
      }
    },
    { path: DOC_PATH, doc: SAMPLE },
  );
  await stubDesktop(page);
}

async function publishMermaidMenuPlugin(page: Page, primary = false) {
  await page.evaluate(async (isPrimary) => {
    window.__ipc.handlers.plugin_run_command = () => null;
    const backendModule = "/src/features/plugins/backend.ts";
    const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backendModule);
    const storeModule = "/src/features/plugins/store.ts";
    const { usePlugins } = await import(/* @vite-ignore */ storeModule);
    const base = (await createMemoryPluginsBackend().list()).plugins[0]!;
    const info = {
      ...base,
      id: "dengliu.mermaid",
      name: "Mermaid Diagrams",
      enabled: true,
      hasCode: true,
      status: "active",
      activation: [],
      capabilities: [{ id: "editor.read", description: "Read", risk: "low", optional: false, granted: true }],
    };
    const ui = [
      {
        pluginId: info.id,
        point: "commands",
        key: "edit-diagram",
        decl: { id: "edit-diagram", title: "Edit diagram", icon: "edit" },
      },
      {
        pluginId: info.id,
        point: "menus",
        key: "markdown.codeBlock/edit-diagram",
        decl: {
          menu: "markdown.codeBlock",
          command: "edit-diagram",
          ...(isPrimary ? { primary: true } : {}),
          when: "markdownCodeBlockLang == 'mermaid' && !markdownCodeBlockReadOnly",
        },
      },
    ];
    window.__ipc.handlers.plugin_list = () => ({ plugins: [info], ui, activeTheme: null });
    setPluginsBackend(null);
    usePlugins.setState({ plugins: [info], ui });
  }, primary);
}

test("contributes markdown.codeBlock actions in Live Preview and Preview Only and updates code blocks in place", async ({
  workbench: page,
}) => {
  await loadMarkdown(page);

  // Switch to Live Preview first and confirm no plugin buttons exist before any plugin contributes.
  await page.getByRole("button", { name: "Live Preview" }).click();
  await expect(page.locator("[data-markdown-rich-editor]")).toBeVisible();
  await expect(page.locator('[data-md-code-action="plugin.dengliu.mermaid.edit-diagram"]')).toHaveCount(0);

  // Register a plugin contributing `markdown.codeBlock` for Mermaid blocks.
  await publishMermaidMenuPlugin(page);

  const liveBtn = page.locator('[data-md-code-action="plugin.dengliu.mermaid.edit-diagram"]');
  await expect(liveBtn).toHaveCount(1);
  await expect(liveBtn).toContainText("Edit diagram");

  // Click it and verify `plugin_run_command` receives exact 0-based coordinates and `viewMode: "live"`.
  await liveBtn.click();
  await expect.poll(async () => (await ipcCalls(page, "plugin_run_command")).length).toBe(1);

  const [liveCall] = await ipcCalls(page, "plugin_run_command");
  expect(liveCall).toMatchObject({
    pluginId: "dengliu.mermaid",
    commandId: "edit-diagram",
    editor: { path: DOC_PATH },
  });
  const liveArg = JSON.parse(liveCall!.arg as string);
  expect(liveArg).toEqual({
    path: DOC_PATH,
    language: "mermaid",
    info: "mermaid",
    text: "flowchart LR\n  Client[Client] --> Api[API]",
    startLine: 6,
    endLine: 9,
    contentRange: {
      start: { line: 7, character: 0 },
      end: { line: 9, character: 0 },
    },
    linePrefix: "",
    readOnly: false,
    viewMode: "live",
  });

  // Simulate the plugin applying an undoable edit to `contentRange` on the backing editor:
  // verify Live Preview updates the rendered diagram in place without losing the Edit source toggle.
  await page.getByRole("button", { name: "Edit source" }).click();
  await expect(page.getByRole("button", { name: "Hide source" })).toBeVisible();

  await page.evaluate(
    async ({ path, range }) => {
      const apiModule = "/src/editor/api.ts";
      const { editorsFor } = await import(/* @vite-ignore */ apiModule);
      const ed = editorsFor(path)[0]!;
      const doc = ed.view.state.doc;
      const from = doc.line(range.start.line + 1).from + range.start.character;
      const to = doc.line(range.end.line + 1).from + range.end.character;
      ed.view.dispatch({
        changes: { from, to, insert: "flowchart TD\n  Client[Client] --> Cache[Cache]\n" },
      });
    },
    { path: DOC_PATH, range: liveArg.contentRange },
  );

  await expect(page.locator("[data-md-mermaid-preview]")).toContainText("Cache");
  await expect(page.getByRole("button", { name: "Hide source" })).toBeVisible();

  // Switch to Preview Only and verify the plugin action renders on `[data-mermaid]` (not on `ts`).
  await page.getByRole("button", { name: "Preview Only" }).click();
  const previewBtn = page.locator('[data-mermaid] [data-md-code-action="plugin.dengliu.mermaid.edit-diagram"]');
  await expect(previewBtn).toHaveCount(1);
  await expect(page.locator('[data-md-code-action="plugin.dengliu.mermaid.edit-diagram"]')).toHaveCount(1);

  await page.locator("[data-mermaid]").hover();
  await previewBtn.click();
  await expect.poll(async () => (await ipcCalls(page, "plugin_run_command")).length).toBe(2);

  const previewCalls = await ipcCalls(page, "plugin_run_command");
  const previewArg = JSON.parse(previewCalls[1]!.arg as string);
  expect(previewArg).toEqual({
    path: DOC_PATH,
    language: "mermaid",
    info: "mermaid",
    text: "flowchart TD\n  Client[Client] --> Cache[Cache]",
    startLine: 6,
    endLine: 9,
    contentRange: {
      start: { line: 7, character: 0 },
      end: { line: 9, character: 0 },
    },
    linePrefix: "",
    readOnly: false,
    viewMode: "preview",
  });

  // Upgrade the plugin contribution to `primary = true`: Edit source stays in Live Preview,
  // and double-clicking the rendered diagram invokes the plugin in both Live Preview and Preview Only.
  await publishMermaidMenuPlugin(page, true);
  await page.locator("[data-mermaid] .mermaid-output").dblclick();
  await expect.poll(async () => (await ipcCalls(page, "plugin_run_command")).length).toBe(3);

  await page.getByRole("button", { name: "Live Preview" }).click();
  await expect(page.locator('[data-md-code-action="plugin.dengliu.mermaid.edit-diagram"]')).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Edit source" })).toBeVisible();

  await page.locator("[data-md-mermaid-preview]").dblclick();
  await expect.poll(async () => (await ipcCalls(page, "plugin_run_command")).length).toBe(4);
  await expect(page.getByRole("button", { name: "Hide source" })).toHaveCount(0);
});
