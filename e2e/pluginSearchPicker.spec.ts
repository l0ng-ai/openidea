import type { PickerAction } from "../src/bindings";
import { expect, test } from "./fixtures";

for (const theme of ["light", "dark"] as const) {
  test(`plugin picker keeps local and remote choices in ${theme}`, async ({ workbench: page }, testInfo) => {
    await page.setViewportSize({ width: 640, height: 580 });
    const answer = page.evaluate(async (theme) => {
      const result = Promise.withResolvers<{ id: string; keys: string[] | null }>();
      const themePath = "/src/workbench/theme.ts";
      (await import(/* @vite-ignore */ themePath)).previewTheme(theme);
      const backendPath = "/src/features/plugins/backend.ts";
      const { createMemoryPluginsBackend, setPluginsBackend } = await import(/* @vite-ignore */ backendPath);
      setPluginsBackend({
        ...createMemoryPluginsBackend(),
        pickerAction: async (id: string, action: PickerAction) => {
          if (action.kind === "finish") {
            result.resolve({ id, keys: action.keys });
            return null;
          }
          if (action.kind !== "search") return null;
          return {
            items: [{ key: "b", label: "Bob", description: "Engineering" }],
            next: null,
          };
        },
      });
      const runtimePath = "/src/features/plugins/runtimeUi.tsx";
      const { handleRuntimeEvent } = await import(/* @vite-ignore */ runtimePath);
      handleRuntimeEvent({
        type: "promptRequested",
        pluginId: "test.picker",
        promptId: "7",
        prompt: {
          kind: "searchPick",
          title: "Reviewers",
          multiple: true,
          items: [{ key: "a", label: "Alice", description: "Recent" }],
        },
      });
      return result.promise;
    }, theme);
    const dialog = page.getByRole("dialog", { name: "Reviewers" });
    const field = dialog.getByRole("textbox");
    await expect(field).toBeFocused();
    await field.press("Enter");
    await expect(dialog.getByRole("checkbox", { name: "Alice" })).toBeChecked();
    await dialog.screenshot({ path: testInfo.outputPath("recent.png"), animations: "disabled" });
    await field.fill("Bob");
    await expect(dialog.getByText("Bob")).toBeVisible();
    await field.press("Enter");
    await expect(dialog.getByText("2 selected")).toBeVisible();
    await dialog.screenshot({ path: testInfo.outputPath("search.png"), animations: "disabled" });
    await field.press("Control+Enter");
    await expect(dialog).toHaveCount(0);
    expect(await answer).toEqual({ id: "7", keys: ["a", "b"] });
  });
}
