import { expect, stubDesktop, test } from "./fixtures";

test("Vim Ctrl+O returns from the IDE's Go to Declaration", async ({ page }) => {
  const usage = "/dev/acme-api/usage.ts";
  const declaration = "/dev/acme-api/declaration.ts";
  await page.addInitScript(() =>
    localStorage.setItem("openidea.vim.v1", JSON.stringify({ enabled: true, handlers: {} })),
  );
  await page.goto("/");
  await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
  await stubDesktop(page);
  await page.evaluate(
    async ({ usage, declaration }) => {
      const backendPath = "/src/editor/core/backend.ts";
      const contributionsPath = "/src/workbench/contributions.ts";
      const editorApiPath = "/src/editor/api.ts";
      const { docBackend } = await import(backendPath);
      const { editorService } = await import(contributionsPath);
      const { registerNavigationProvider } = await import(editorApiPath);
      docBackend().files.set(usage, "\ninvoke();\n");
      docBackend().files.set(declaration, "export function invoke() {}\n");
      registerNavigationProvider(async () => ({
        from: 1,
        to: 7,
        targets: [{ path: declaration, range: { start: { line: 0, col: 16 }, end: { line: 0, col: 22 } } }],
      }));
      await editorService().openFile(usage, { selection: { line: 1, col: 1 } });
    },
    { usage, declaration },
  );

  const cursor = () =>
    page.evaluate(async () => {
      const contributionsPath = "/src/workbench/contributions.ts";
      const { editorService } = await import(contributionsPath);
      return editorService().activeCursor();
    });
  await expect.poll(cursor).toMatchObject({ path: usage, line: 1, col: 1 });
  await page.evaluate(async () => {
    const actionsPath = "/src/platform/actions.ts";
    const { executeAction } = await import(actionsPath);
    await executeAction("navigate.declaration");
  });
  await expect.poll(cursor).toMatchObject({ path: declaration, line: 0, col: 16 });
  await expect(page.locator(".cm-content:focus")).toBeVisible();
  await page.keyboard.press("Control+o");
  await expect.poll(cursor).toMatchObject({ path: usage, line: 1, col: 1 });
  await expect(page.locator(".cm-content:focus")).toBeVisible();
  await page.keyboard.press("Control+i");
  await expect.poll(cursor).toMatchObject({ path: declaration, line: 0, col: 16 });
});
