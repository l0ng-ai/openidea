import { expect, ipcCalls, openFromTree, stubDesktop, test } from "./fixtures";

const parent = "/dev/imports/From-vendor/QuarterlySettlementReconciliationAndReportingProjects";
const project = `${parent}/settlement-api`;

test("the trust prompt keeps the folder scope and restricted preview visible in a narrow window", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 420, height: 455 });
  await stubDesktop(page);
  await page.evaluate(() => {
    const h = window.__ipc.handlers;
    h.project_trust_set = () => null;
    h.open_project = ({ path }) => ({ root: path, name: "settlement-api", trusted: false, isGit: false, settings: {} });
    h.fs_read_dir = () => [];
  });
  const open = () =>
    page.evaluate(async (path) => {
      const projectModule = "/src/platform/project.ts";
      const { openProject } = await import(/* @vite-ignore */ projectModule);
      void openProject(path).catch(() => undefined);
    }, project);
  await open();

  const dialog = page.getByRole("dialog", { name: "Trust and Open Project?" });
  const restricted = dialog.getByRole("button", { name: "Preview in Restricted Mode" });
  const folder = dialog.getByRole("checkbox", { name: /Trust projects in/ });
  const projectAction = dialog.getByRole("button", { name: "Trust Project", exact: true });
  const folderAction = dialog.getByRole("button", { name: "Trust Folder", exact: true });
  await expect(restricted).toBeFocused();
  await expect(projectAction).toBeVisible();
  await expect(folder).not.toBeChecked();
  await expect(dialog.getByTitle(project, { exact: true })).toBeVisible();
  await expect(dialog.getByTitle(parent, { exact: true })).toBeVisible();
  await folder.check();
  await expect(folderAction).toHaveCount(1);
  await expect(projectAction).toHaveCount(0);
  for (const selector of ["[data-dialog-body]", "[data-dialog-footer]"]) {
    expect(await dialog.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await expect(restricted).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(await ipcCalls(page, "project_trust_set")).toEqual([]);
  expect(await ipcCalls(page, "open_project")).toEqual([]);

  await open();
  await expect(projectAction).toBeVisible();
  await expect(folder).not.toBeChecked();
  await folder.check();
  await restricted.click();
  await expect(dialog).toBeHidden();
  expect(await ipcCalls(page, "project_trust_set")).toEqual([{ path: project, trusted: false, folder: false }]);
  await expect.poll(() => ipcCalls(page, "open_project")).toEqual([{ path: project }]);
});

test("a file opened on its own asks from its banner, by keyboard and in a narrow window", async ({
  workbench: page,
}) => {
  await openFromTree(page, "build.gradle.kts");
  await page.setViewportSize({ width: 420, height: 455 });
  await stubDesktop(page);
  const file = await page.evaluate(async () => {
    const h = window.__ipc.handlers;
    let trusted = false;
    h.light_edit_open = () => ({ settings: {} });
    h.file_trust_status = () => trusted;
    h.file_trust_set = (args) => {
      trusted = args.trusted as boolean;
      window.__ipc.emit({ type: "fileTrustChanged" });
      return null;
    };
    const projectModule = "/src/platform/project.ts";
    const editorModule = "/src/editor/core/controller.ts";
    const { openLightEdit } = await import(/* @vite-ignore */ projectModule);
    const { editorController } = await import(/* @vite-ignore */ editorModule);
    const path = editorController().activePath()!;
    await openLightEdit(path);
    await editorController().openFile(path);
    return path;
  });
  const banner = page.getByRole("status").filter({ hasText: "Restricted Mode" });
  await expect(banner).toBeVisible();
  expect(await banner.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await expect(banner.getByRole("button", { name: "Open as Project" })).toBeInViewport({ ratio: 1 });

  const dialog = page.getByRole("dialog", { name: "Trust File?" });
  await banner.getByRole("button", { name: "Trust File…" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: "Stay in Restricted Mode" })).toBeFocused();
  await expect(dialog.getByTitle(file, { exact: true })).toBeVisible();
  for (const selector of ["[data-dialog-body]", "[data-dialog-footer]"]) {
    expect(await dialog.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  expect(await ipcCalls(page, "file_trust_set")).toEqual([]);
  await expect(banner.getByRole("button", { name: "Trust File…" })).toBeFocused();

  await page.keyboard.press("Enter");
  await dialog.getByRole("checkbox", { name: /Trust all files and projects in/ }).check();
  await dialog.getByRole("button", { name: "Trust Folder", exact: true }).click();
  await expect(banner).toBeHidden();
  expect(await ipcCalls(page, "file_trust_set")).toEqual([{ path: file, trusted: true, folder: true }]);
  // The banner is gone: typing continues in the editor.
  await expect(page.locator("[data-light-edit] .cm-content")).toBeFocused();
});
