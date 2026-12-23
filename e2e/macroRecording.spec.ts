import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/** Opens a new text file and puts the caret in it. */
async function openFile(page: Page, path: string) {
  await page.evaluate(async (file) => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(/* @vite-ignore */ backendPath);
    const { editorService } = await import(/* @vite-ignore */ contributionsPath);
    docBackend().files.set(file, "");
    await editorService().openFile(file);
  }, path);
  const content = page.locator(".cm-content:visible").first();
  await expect(content).toHaveAttribute("aria-label", new RegExp(path.split("/").pop()!));
  await content.click();
  await expect(content).toBeFocused();
}

const run = (page: Page, action: string) =>
  page.evaluate(async (id) => {
    const actions = "/src/platform/actions.ts";
    if (!(await (await import(/* @vite-ignore */ actions)).executeAction(id))) throw Error(id);
  }, action);

const documentText = (page: Page) =>
  page.evaluate(async () => {
    const api = "/src/editor/api.ts";
    return (await import(/* @vite-ignore */ api)).activeEditor()!.view.state.doc.toString();
  });

/** Stops recording, keeping the steps as the last macro only: the name is left empty. */
async function stopRecording(page: Page) {
  const stopped = run(page, "macro.stopRecording");
  const dialog = page.getByRole("dialog", { name: "Enter Macro Name", exact: true });
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await stopped;
}

test("a macro replays paired brackets and the editing keys pressed while recording", async ({ workbench: page }) => {
  await openFile(page, "/dev/acme-api/macro-one.txt");
  await run(page, "macro.startRecording");
  await page.keyboard.type("ab(c");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("[]xy");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("-");
  const recorded = "ab(c)\n[]-x";
  await expect.poll(() => documentText(page)).toBe(recorded);
  await stopRecording(page);

  await openFile(page, "/dev/acme-api/macro-two.txt");
  await run(page, "macro.playBack");
  await expect.poll(() => documentText(page)).toBe(recorded);
});

test("a macro replays the text an input method committed, not its preedit", async ({ workbench: page }) => {
  await openFile(page, "/dev/acme-api/macro-ime.txt");
  await run(page, "macro.startRecording");
  const input = await page.context().newCDPSession(page);
  const compose = async (preedits: string[], text: string) => {
    for (const part of preedits) {
      await input.send("Input.imeSetComposition", {
        text: part,
        selectionStart: part.length,
        selectionEnd: part.length,
      });
    }
    await input.send("Input.insertText", { text });
  };
  await page.keyboard.type("a(");
  await compose(["n", "ni", "ni h"], "你好");
  await compose(["s", "sh"], "世");
  await page.keyboard.press("End");
  await page.keyboard.type("b");
  const recorded = "a(你好世)b";
  await expect.poll(() => documentText(page)).toBe(recorded);
  await stopRecording(page);

  await openFile(page, "/dev/acme-api/macro-ime-replay.txt");
  await run(page, "macro.playBack");
  await expect.poll(() => documentText(page)).toBe(recorded);
});
