import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

async function openGoSettings(page: Page) {
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settings).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/features/settings/model/staging.ts";
    (await import(/* @vite-ignore */ path)).selectPage("languages.go");
  });
  return settings;
}

async function openField(page: Page) {
  const source = "/dev/acme-api/user.go";
  await page.evaluate(async (source) => {
    const backendPath = "/src/editor/core/backend.ts";
    const contributionsPath = "/src/workbench/contributions.ts";
    const { docBackend } = await import(backendPath);
    const { editorService } = await import(contributionsPath);
    docBackend().files.set(source, 'package model\n\ntype User struct {\n\tUserID int `json:"user_id,omitempty"`\n}\n');
    await editorService().openFile(source, { selection: { line: 3, col: 1 }, focus: true });
  }, source);
  await stubDesktop(page);
  await page.evaluate((source) => {
    const range = { start: { line: 3, col: 1 }, end: { line: 3, col: 7 } };
    const h = window.__ipc.handlers;
    h.lsp_prepare_rename = () => range;
    h.lsp_document_highlights = () => [];
    h.lsp_gotos = () => [[{ path: source, range }]];
    h.lsp_rename = ({ newName }) => ({
      edit: {
        files: [{ kind: "edit", path: source, edits: [{ range, new_text: newName }] }],
        preconditions: [{ path: source, hash: "initial" }],
      },
      incomplete: null,
    });
    h.apply_workspace_edit = () => null;
  }, source);
  const editor = page.locator(".cm-content").first();
  const start = async () => {
    await expect(editor).toBeFocused();
    await page.keyboard.press("Shift+F6");
    await expect(page.getByText(/Press ⇧F6 to show dialog/)).toBeVisible();
    await page.keyboard.insertText("AccountID");
  };
  return { editor, start, source };
}

test("Go rename preview keeps the source checked even when tags are left alone", async ({ workbench: page }) => {
  const { start } = await openField(page);
  await start();
  await page.keyboard.press("Shift+F6");
  const dialog = page.getByRole("dialog", { name: "Rename 'UserID'", exact: true });
  await dialog.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = page.getByRole("dialog", { name: "Rename 'UserID' to 'AccountID'" });
  await expect(preview).toContainText("1 occurrence in 1 file");
  const include = preview.getByRole("checkbox", { name: "Include user.go" });
  await expect(include).toBeChecked();
  await expect(include).toBeDisabled();
  await preview.getByRole("button", { name: "Do Refactor" }).click();
  await expect.poll(() => ipcCalls(page, "apply_workspace_edit")).toHaveLength(1);
  const [apply] = await ipcCalls(page, "apply_workspace_edit");
  expect(apply?.edit).toMatchObject({ files: [{ edits: [{ new_text: "AccountID" }] }] });
});

test("Go tag rename settings are staged, persisted and picked up by inline Rename", async ({ workbench: page }) => {
  const settings = await openGoSettings(page);
  const mode = settings.getByRole("button", { name: "When tag is renamed" });
  await expect(mode).toHaveText("Do not rename tag");
  await mode.click();
  await page.getByRole("option", { name: "Rename a tag", exact: true }).click();
  await settings.getByRole("button", { name: "Cancel", exact: true }).click();
  await openGoSettings(page);
  await expect(mode).toHaveText("Do not rename tag");
  await mode.click();
  await page.getByRole("option", { name: "Show options", exact: true }).click();
  await settings.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(settings.getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
  await settings.getByRole("button", { name: "OK", exact: true }).click();

  const { editor, start, source } = await openField(page);
  await start();
  await page.keyboard.press("Enter");
  const prompt = page.getByRole("dialog").filter({ hasText: "Rename the tag" });
  await expect(prompt).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(prompt).toBeHidden();
  expect(await ipcCalls(page, "apply_workspace_edit")).toHaveLength(0);
  await expect(editor).toContainText("UserID");
  await start();
  await page.keyboard.press("Shift+F6");
  const dialog = page.getByRole("dialog", { name: "Rename 'UserID'", exact: true });
  await expect(dialog.getByRole("textbox", { name: "New name" })).toHaveValue("AccountID");
  await dialog.getByRole("button", { name: "Preview", exact: true }).click();
  await prompt.getByRole("checkbox", { name: "Do not ask again" }).check();
  await prompt.getByRole("button", { name: "Rename a tag", exact: true }).click();
  const preview = page.getByRole("dialog", { name: "Rename 'UserID' to 'AccountID'" });
  await expect(preview).toContainText('json:"user_id,omitempty" → "account_id,omitempty"');
  await expect(preview).toContainText("2 occurrences in 1 file");
  await expect(preview.getByRole("checkbox", { name: "Include user.go" })).toBeDisabled();
  expect(await ipcCalls(page, "apply_workspace_edit")).toHaveLength(0);
  await preview.getByRole("button", { name: "Do Refactor" }).click();
  await expect.poll(() => ipcCalls(page, "apply_workspace_edit")).toHaveLength(1);
  const [apply] = await ipcCalls(page, "apply_workspace_edit");
  expect(apply?.edit).toMatchObject({
    files: [{ edits: [{ new_text: "AccountID" }, { new_text: "account_id" }] }],
    preconditions: [{ path: source, hash: "initial" }],
  });
  await page.reload();
  await expect(page.getByRole("tree", { name: "Project" })).toBeVisible();
  await openGoSettings(page);
  await expect(mode).toHaveText("Rename a tag");
});
