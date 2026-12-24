import { expect, openFromTree, stubDesktop, test } from "./fixtures";

type Mark = { context: string; revision: number; language: string } | { key: string; trusted: boolean };
declare global {
  interface Window {
    semanticTypingTrace: Mark[];
  }
}

test("a context change is posted before the first key typed in either direction", async ({ workbench: page }) => {
  const path = "/dev/acme-api/App.tsx";
  await page.evaluate(async (path) => {
    const mod = "/src/editor/core/backend.ts";
    (await import(mod)).docBackend().files.set(path, "let value = 0;\n// long comment\n");
  }, path);
  const editor = await openFromTree(page, "App.tsx");
  await stubDesktop(page);
  await page.evaluate(async (path) => {
    const pluginModule = "/src/features/plugins/backend.ts";
    const runtimeModule = "/src/features/plugins/runtimeUi.tsx";
    const { pluginsBackend, setPluginsBackend, tauriPluginsBackend } = await import(pluginModule);
    const { refreshEventKinds } = await import(runtimeModule);
    const marks: Mark[] = [];
    window.semanticTypingTrace = marks;
    // The real workbench adapter calls the stubbed native command. This is not an OS input-method test.
    window.__ipc.handlers.plugin_post_events = ({ events }) => {
      for (const event of events as {
        kind: string;
        value: { path: string; context: string; documentVersion: number; language: string } | null;
      }[]) {
        if (event.kind === "editorContextChanged" && event.value?.path === path) {
          const { context, documentVersion, language } = event.value;
          marks.push({ context, revision: documentVersion, language });
        }
      }
    };
    setPluginsBackend({
      ...pluginsBackend(),
      eventKinds: async () => ["editor-context-changed"],
      postEvents: tauriPluginsBackend.postEvents,
    });
    refreshEventKinds();
  }, path);

  await editor.locator(".cm-line").first().click();
  await page.keyboard.press("Meta+ArrowLeft");
  for (let i = 0; i < 5; ++i) await page.keyboard.press("ArrowRight");
  await editor.locator(".cm-content").evaluate((el) => {
    const marks = window.semanticTypingTrace;
    marks.length = 0;
    el.addEventListener(
      "keydown",
      (e) => {
        const event = e as KeyboardEvent;
        if (event.key === "x" || event.key === "y") marks.push({ key: event.key, trusted: event.isTrusted });
      },
      { capture: true },
    );
  });

  // No waits or programmatic selection between crossing the boundary and typing the first key.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("x");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("y");
  await expect(editor.locator(".cm-line").nth(1)).toHaveText("// loxng comment");
  await expect(editor.locator(".cm-line").first()).toHaveText("let vaylue = 0;");
  const marks = await page.evaluate(() => window.semanticTypingTrace);
  expect(marks).toEqual([
    { context: "comment", language: expect.any(String), revision: expect.any(Number) },
    { key: "x", trusted: true },
    { context: "code", language: expect.any(String), revision: expect.any(Number) },
    { key: "y", trusted: true },
  ]);
  const changes = marks.filter((mark) => "context" in mark);
  expect(changes[1]!.revision).toBe(changes[0]!.revision + 1);
  expect(changes[1]!.language).toBe(changes[0]!.language);
});
