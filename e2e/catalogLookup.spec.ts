import { expect, stubDesktop, test } from "./fixtures";

const ROOT = "/dev/acme-api";
const PATH = `${ROOT}/build-logic/src/main/kotlin/Conventions.kt`;
const CATALOG = `${ROOT}/gradle/libs.versions.toml`;
const FILES: Record<string, string> = {
  [`${ROOT}/settings.gradle.kts`]: 'includeBuild("build-logic")\n',
  [`${ROOT}/build-logic/settings.gradle.kts`]: "",
  [CATALOG]: '[versions]\njvm = "21"\n\n[libraries]\nspring-core = "org.example:core:1.0"\n',
};
const TEXT = 'import org.gradle.api.Project\n\nfun Project.core() = libs.findLibrary("")\n';

test("a convention plugin completes and follows a catalog alias", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ path, text, files }) => {
      window.__ipc.handlers.lsp_code_actions = () => [];
      window.__ipc.handlers.lsp_completion = () => ({ isIncomplete: false, items: [] });
      window.__ipc.handlers.fs_read_text = (args) => {
        const content = files[(args as { path: string }).path];
        if (content === undefined) throw { kind: "notFound", message: "missing" };
        return content;
      };
      const module = "/src/editor/core/backend.ts";
      const backend = (await import(/* @vite-ignore */ module)).docBackend();
      const open = backend.open.bind(backend);
      backend.open = async (file: string) => ({
        ...(await open(file)),
        language: file.endsWith(".kt") ? "kotlin" : "toml",
      });
      for (const [file, content] of Object.entries(files)) backend.files.set(file, content);
      backend.files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      const col = text.split("\n")[2]!.indexOf('""') + 1;
      await editorService().openFile(path, { selection: { line: 2, col }, focus: true });
    },
    { path: PATH, text: TEXT, files: FILES },
  );
  const editor = page.locator(".cm-content");
  await expect(editor).toBeFocused();

  await page.keyboard.type("sp");
  await page.getByRole("option", { name: "spring-core" }).click();
  await expect(editor.locator(".cm-line").nth(2)).toHaveText('fun Project.core() = libs.findLibrary("spring-core")');

  await page.keyboard.press("Meta+b");
  await expect(editor.locator(".cm-activeLine")).toHaveText('spring-core = "org.example:core:1.0"');
});

test("a catalog marks a version reference without an entry until it is declared", async ({ workbench: page }) => {
  await stubDesktop(page);
  const text = '[versions]\njvm = "21"\n\n[plugins]\napp = { id = "org.example.app", version.ref = "app" }\n';
  await page.evaluate(
    async ({ path, text }) => {
      window.__ipc.handlers.lsp_code_actions = () => [];
      window.__ipc.handlers.fs_read_text = () => {
        throw { kind: "notFound", message: "missing" };
      };
      const module = "/src/editor/core/backend.ts";
      const backend = (await import(/* @vite-ignore */ module)).docBackend();
      const open = backend.open.bind(backend);
      backend.open = async (file: string) => ({ ...(await open(file)), language: "toml" });
      backend.files.set(path, text);
      const service = "/src/workbench/contributions.ts";
      const { editorService } = await import(/* @vite-ignore */ service);
      await editorService().openFile(path, { selection: { line: 1, col: 10 }, focus: true });
    },
    { path: CATALOG, text },
  );
  const warning = page.locator(".cm-content .cm-lintRange-warning");
  await expect(warning).toHaveText('"app"');

  await expect(page.locator(".cm-content")).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type('app = "1.0');
  await expect(warning).toHaveCount(0);
});
