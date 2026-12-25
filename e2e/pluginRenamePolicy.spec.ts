import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";
const CATALOG = `${ROOT}/gradle/libs.versions.toml`;
const MODULE = `${ROOT}/module.yaml`;
const CATALOG_TEXT = '[libraries]\ndependency = "org.example:core:1.0"\n';
const MODULE_TEXT = "dependencies:\n  - libs.dependency\n";
const range = (line: number, col: number, length: number) => ({
  start: { line, col },
  end: { line, col: col + length },
});

for (const theme of ["light", "dark"] as const) {
  test(`${theme}: a rename policy blocks a symbol or an invalid alias without changing files`, async ({
    workbench: page,
  }, info) => {
    await stubDesktop(page);
    await page.evaluate(
      async ({ catalog, config, catalogText, moduleText, theme, target, declaration }) => {
        const backendPath = "/src/editor/core/backend.ts";
        const backend = (await import(backendPath)).docBackend();
        backend.files.set(catalog, catalogText);
        backend.files.set(config, moduleText);
        const open = backend.open.bind(backend);
        backend.open = async (path: string) => ({
          ...(await open(path)),
          language: path.endsWith(".toml") ? "toml" : "yaml",
        });
        const themePath = "/src/workbench/theme.ts";
        await (await import(themePath)).setTheme(theme);
        const servicePath = "/src/workbench/contributions.ts";
        const { editorService } = await import(servicePath);
        await editorService().openFile(config, { selection: target.start, focus: true });
        const h = window.__ipc.handlers;
        h.lsp_prepare_rename = () => target;
        h.lsp_document_highlights = () => [];
        h.lsp_rename_policy = ({ newName }) => {
          if (newName === null) return { applies: true, reason: "Generated alias cannot be renamed" };
          return { applies: true, reason: null };
        };
        h.lsp_rename = ({ newName }) => ({
          preview: true,
          incomplete: null,
          edit: {
            files: [
              { kind: "edit", path: catalog, edits: [{ range: declaration, new_text: newName }] },
              { kind: "edit", path: config, edits: [{ range: target, new_text: newName }] },
            ],
          },
        });
        h.apply_workspace_edit = () => null;
        h.fs_read_text = ({ path }) => (path === catalog ? catalogText : moduleText);
      },
      {
        catalog: CATALOG,
        config: MODULE,
        catalogText: CATALOG_TEXT,
        moduleText: MODULE_TEXT,
        theme,
        target: range(1, MODULE_TEXT.split("\n")[1]!.indexOf("dependency"), "dependency".length),
        declaration: range(1, 0, "dependency".length),
      },
    );

    const editor = page.locator(".cm-content").filter({ visible: true });
    await expect(editor).toBeFocused();
    await page.keyboard.press("Shift+F6");

    if (process.env.OPENIDEA_CAPTURE_BEFORE === "1") {
      await expect(page.getByText(/Press ⇧F6 to show dialog/)).toBeVisible();
      await page.screenshot({ path: info.outputPath("before.png"), animations: "disabled" });
      return;
    }

    await expect(page.getByText("Generated alias cannot be renamed")).toBeVisible();
    await expect(page.getByRole("dialog", { name: "Rename 'dependency'" })).toHaveCount(0);
    expect(await ipcCalls(page, "lsp_rename")).toHaveLength(0);
    await page.screenshot({ path: info.outputPath("veto.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(page.getByText("Generated alias cannot be renamed")).toHaveCount(0);
    await page.evaluate(() => {
      window.__ipc.handlers.lsp_rename_policy = ({ newName }) => {
        if (newName === "versions-dependency") {
          return new Promise((resolve) => {
            window.__releaseActions = () => resolve({ applies: true, reason: "Reserved prefix versions" });
          });
        }
        return { applies: true, reason: newName === "bad alias" ? "Aliases cannot contain spaces" : null };
      };
    });
    await editor.focus();
    await page.keyboard.press("Shift+F6");
    const dialog = page.getByRole("dialog", { name: "Rename 'dependency'" });
    const input = dialog.getByRole("textbox", { name: "New name" });
    const rename = dialog.getByRole("button", { name: "Rename", exact: true });
    await expect(dialog).toBeVisible();
    await expect(rename).toBeEnabled();
    await input.fill("bad alias");
    await expect(dialog.getByText("Aliases cannot contain spaces")).toBeVisible();
    await expect(rename).toBeDisabled();
    await input.press("Enter");
    expect(await ipcCalls(page, "lsp_rename")).toHaveLength(0);
    await page.screenshot({ path: info.outputPath("invalid.png"), animations: "disabled" });
    await input.fill("versions-dependency");
    await expect.poll(() => page.evaluate(() => !!window.__releaseActions)).toBe(true);
    await input.fill("dependency-versions");
    await expect(rename).toBeEnabled();
    await page.evaluate(() => window.__releaseActions?.());
    await expect(dialog.getByText("Reserved prefix versions")).toHaveCount(0);
    await expect(rename).toBeEnabled();
    await page.screenshot({ path: info.outputPath("valid.png"), animations: "disabled" });
    await rename.click();
    const preview = page.getByRole("dialog", { name: "Rename 'dependency' to 'dependency-versions'" });
    await expect(preview).toBeVisible();
    expect(await ipcCalls(page, "lsp_rename")).toHaveLength(1);
    expect(await ipcCalls(page, "apply_workspace_edit")).toHaveLength(0);
    await page.screenshot({ path: info.outputPath("preview.png"), animations: "disabled" });
    await preview.getByRole("button", { name: "Do Refactor" }).click();
    await expect.poll(() => ipcCalls(page, "apply_workspace_edit")).toHaveLength(1);
  });
}
