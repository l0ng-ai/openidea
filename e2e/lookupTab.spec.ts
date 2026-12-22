/** The keys that insert the selected item of a completion lookup follow the keymap. */
import { expect, openFromTree, stubDesktop, test } from "./fixtures";

const ACTION = "editor.chooseLookupItemReplace";

for (const { name, shortcuts, key, inserts } of [
  { name: "Tab inserts by default", shortcuts: null, key: "Tab", inserts: true },
  { name: "Tab does not insert once it is removed", shortcuts: [], key: "Tab", inserts: false },
  { name: "the shortcut chosen instead inserts", shortcuts: ["Ctrl+Alt+Y"], key: "Control+Alt+y", inserts: true },
]) {
  test(`completion lookup: ${name}`, async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
    const editor = await openFromTree(page, "build.gradle.kts");
    await stubDesktop(page);
    await page.evaluate(
      async ({ action, shortcuts }) => {
        const keymapModule = "/src/platform/keymap.ts";
        const { applyKeymapSettings } = await import(keymapModule);
        applyKeymapSettings("intellij-macos", shortcuts ? { [action]: shortcuts } : {});
        const item = (label: string) => ({
          label,
          kind: "property",
          detail: null,
          labelDetail: null,
          labelDescription: null,
          documentation: null,
          sortText: null,
          filterText: null,
          preselect: false,
          deprecated: false,
          insertText: label,
          isSnippet: false,
          replaceRange: null,
          replaceRangeTab: null,
          additionalEdits: [],
          commitCharacters: [],
          command: null,
          data: null,
          server: "kotlin",
        });
        window.__ipc.handlers.lsp_completion = () => ({
          isIncomplete: false,
          items: [item("alphaOne"), item("alphaTwo")],
        });
      },
      { action: ACTION, shortcuts },
    );
    await editor.locator(".cm-content").click();
    await page.keyboard.press("Meta+ArrowDown");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Control+Space");
    await expect(page.locator(".cm-tooltip-autocomplete li[aria-selected=true]")).toContainText("alphaOne");
    // CodeMirror ignores the lookup's keys in the first moments after it opens (interactionDelay).
    await page.waitForTimeout(200);
    await page.keyboard.press(key);
    await expect(editor.locator(".cm-line", { hasText: "alphaOne" })).toHaveCount(inserts ? 1 : 0);
    await expect(editor.locator(".cm-content")).toBeFocused();
  });
}
