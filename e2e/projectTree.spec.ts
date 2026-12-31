import type { Page } from "@playwright/test";
import { expect, ipcCalls, stubDesktop, stubSettingsWrites, test, testWindows } from "./fixtures";

test.describe("compacted folders", () => {
  test.beforeEach(async ({ workbench: page }) => {
    await page.evaluate(async () => {
      const fsModule = "/src/features/project-tree/fs.ts";
      const storeModule = "/src/features/project-tree/store.ts";
      const { projectFs } = await import(/* @vite-ignore */ fsModule);
      const { useProjectTree, loadDir } = await import(/* @vite-ignore */ storeModule);
      const root = useProjectTree.getState().root;
      const fs = projectFs(root);
      await fs.createFile(root + "/TEST/123/456/file.txt");
      await fs.createFile(root + "/OTHER/child/file.txt");
      for (const path of ["", "/TEST", "/TEST/123", "/TEST/123/456", "/OTHER", "/OTHER/child"])
        await loadDir(root + path, true);
    });
  });

  async function folderMenu(page: Page, name: string) {
    const row = page.getByRole("treeitem", { name, exact: true });
    await expect(row).toBeVisible();
    const bounds = (await row.boundingBox())!;
    // Hit the row beyond its label so no compacted segment is selected.
    await row.click({ button: "right", position: { x: bounds.width - 12, y: bounds.height / 2 } });
  }

  async function revealFolders(page: Page) {
    await folderMenu(page, "TEST/123/456");
    await page.getByRole("menuitem", { name: "Show Individual Folders", exact: true }).click();
  }

  async function createItem(page: Page, folder: string, kind: "Directory" | "File", name: string) {
    await folderMenu(page, folder);
    await page.getByRole("menuitem", { name: "New", exact: true }).hover();
    await page.getByRole("menuitem", { name: kind, exact: true }).click();
    const input = page.getByRole("textbox", { name: kind === "Directory" ? "New folder name" : "New file name" });
    await input.fill(name);
    await input.press("Enter");
  }

  async function pasteItem(page: Page, folder: string) {
    await folderMenu(page, "README.md");
    await page.getByRole("menuitem", { name: /^Copy(?: ⌘C)?$/ }).click();
    await folderMenu(page, folder);
    await page.getByRole("menuitem", { name: /^Paste\b/ }).click();
    await page
      .getByRole("dialog", { name: "Copy", exact: true })
      .getByRole("button", { name: "OK", exact: true })
      .click();
  }

  async function namesIn(page: Page, directory: string): Promise<string[]> {
    return page.evaluate(async (directory) => {
      const fsModule = "/src/features/project-tree/fs.ts";
      const storeModule = "/src/features/project-tree/store.ts";
      const { projectFs } = await import(/* @vite-ignore */ fsModule);
      const { useProjectTree } = await import(/* @vite-ignore */ storeModule);
      const root = useProjectTree.getState().root;
      return (await projectFs(root).readDir(root + directory)).map((entry: { name: string }) => entry.name);
    }, directory);
  }

  test("reveals the individual folders of just the selected chain", async ({ workbench: page }) => {
    await revealFolders(page);
    for (const name of ["TEST", "123", "456"]) {
      const row = page.getByRole("treeitem", { name, exact: true });
      await row.click();
      await expect(row).toHaveAttribute("aria-selected", "true");
    }
    await expect(page.getByRole("treeitem", { name: "OTHER/child", exact: true })).toBeVisible();
  });

  for (const [kind, name] of [
    ["Directory", "new-dir"],
    ["File", "new.txt"],
  ] as const) {
    test(`creates a ${kind.toLowerCase()} in the revealed parent folder`, async ({ workbench: page }) => {
      await revealFolders(page);
      await createItem(page, "TEST", kind, name);
      await expect.poll(() => namesIn(page, "/TEST")).toContain(name);
    });
  }

  test("pastes a file into the revealed parent folder", async ({ workbench: page }) => {
    await revealFolders(page);
    await pasteItem(page, "TEST");
    await expect.poll(() => namesIn(page, "/TEST")).toContain("README.md");
  });

  test("pasting an OS file into its own folder lets the user name the copy", async ({ workbench: page }) => {
    await page.evaluate(async () => {
      const clipboard = "/src/features/project-tree/clipboard.ts";
      const operations = "/src/features/project-tree/operations.ts";
      const store = "/src/features/project-tree/store.ts";
      const { setOsClipboardForTests } = await import(/* @vite-ignore */ clipboard);
      const { refreshOsClipboard } = await import(/* @vite-ignore */ operations);
      const { useProjectTree } = await import(/* @vite-ignore */ store);
      const file = useProjectTree.getState().root + "/TEST/123/456/file.txt";
      setOsClipboardForTests({ files: async () => [file], hasFiles: async () => true });
      await refreshOsClipboard();
    });
    await folderMenu(page, "TEST/123/456");
    await page.getByRole("menuitem", { name: /^Paste\b/ }).click();
    const name = page.getByRole("textbox", { name: "New name", exact: true });
    await expect(name).toBeFocused();
    await expect(name).toHaveValue("file copy.txt");
    expect(await namesIn(page, "/TEST/123/456")).toEqual(["file.txt"]);
    await name.fill("second.txt");
    await name.press("Enter");
    await expect.poll(() => namesIn(page, "/TEST/123/456")).toContain("second.txt");
  });

  test("creates a folder in the deepest folder of a compacted row", async ({ workbench: page }) => {
    await createItem(page, "TEST/123/456", "Directory", "new-dir");
    await expect.poll(() => namesIn(page, "/TEST/123/456")).toContain("new-dir");
  });

  test("creates a folder under the clicked segment of a compacted row", async ({ workbench: page }) => {
    const label = page.getByText("TEST/123/456", { exact: true });
    await label.click({ button: "right", position: { x: 8, y: 7 } });
    await page.getByRole("menuitem", { name: "New", exact: true }).hover();
    await page.getByRole("menuitem", { name: "Directory", exact: true }).click();
    const input = page.getByRole("textbox", { name: "New folder name" });
    await input.fill("new-dir");
    await input.press("Enter");
    await expect.poll(() => namesIn(page, "/TEST")).toContain("new-dir");
  });

  test("keyboard New uses the directory selected within a compacted row", async ({ workbench: page }) => {
    await page.getByText("TEST/123/456", { exact: true }).click({ position: { x: 8, y: 7 } });
    await page.keyboard.press("Meta+n");
    const popup = page.getByRole("dialog", { name: "New", exact: true });
    await popup.getByText("Directory", { exact: true }).click();
    const input = page.getByRole("textbox", { name: "New folder name" });
    await input.fill("keyboard-dir");
    await input.press("Enter");
    await expect.poll(() => namesIn(page, "/TEST")).toContain("keyboard-dir");
  });

  test("pastes a file into the deepest folder of a compacted row", async ({ workbench: page }) => {
    await pasteItem(page, "TEST/123/456");
    await expect.poll(() => namesIn(page, "/TEST/123/456")).toContain("README.md");
  });
});

test("keyboard navigation: arrows move, Right/Left expand and collapse, Enter opens", async ({ workbench: page }) => {
  const tree = page.getByRole("tree", { name: "Project" });
  await page.getByRole("treeitem", { name: /acme-api/ }).click();
  const selected = tree.locator('[role="treeitem"][aria-selected="true"]');
  await expect(selected).toContainText("acme-api");

  await page.keyboard.press("ArrowDown");
  await expect(selected).toHaveText("build");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(selected).toHaveText("src");

  const src = tree.getByRole("treeitem", { name: "src", exact: true });
  await expect(src).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("ArrowRight");
  await expect(src).toHaveAttribute("aria-expanded", "true");
  await expect(tree.getByRole("treeitem", { name: "main", exact: true })).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(src).toHaveAttribute("aria-expanded", "false");
  await expect(tree.getByRole("treeitem", { name: "main", exact: true })).toBeHidden();

  await page.keyboard.press("End");
  await expect(selected).toHaveText("settings.gradle.kts");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab", { name: "settings.gradle.kts" }),
  ).toBeVisible();
});

test("type-ahead jumps to a matching node", async ({ workbench: page }) => {
  const tree = page.getByRole("tree", { name: "Project" });
  await page.getByRole("treeitem", { name: /acme-api/ }).click();
  await page.keyboard.type("READ");
  await expect(tree.locator('[role="treeitem"][aria-selected="true"]')).toHaveText("README.md");
});

test("a single click stays selected by default, and reuses the preview tab when enabled", async ({
  workbench: page,
}) => {
  const tabs = page.getByRole("tablist", { name: "Editor tabs" });
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click();
  await expect(tabs.getByRole("tab", { name: "README.md" })).toHaveCount(0);
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    const settings = useProject.getState().settings;
    useProject.setState({
      settings: { ...settings, editor: { ...settings?.editor, tabs: { ...settings?.editor?.tabs, previewTab: true } } },
    });
  });
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click();
  await expect(tabs.getByRole("tab", { name: "README.md" })).toBeVisible();
  await page.getByRole("treeitem", { name: "settings.gradle.kts", exact: true }).click();
  await expect(tabs.getByRole("tab", { name: "settings.gradle.kts" })).toBeVisible();
  await expect(tabs.getByRole("tab", { name: "README.md" })).toHaveCount(0);
});

test("⌘1 reveals the unchanged editor file when reopening Project with Always Select Opened File", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1000, height: 440 });
  const tree = page.getByRole("tree", { name: "Project" });
  const file = tree.getByRole("treeitem", { name: "settings.gradle.kts", exact: true });
  await file.dblclick();
  await expect(page.getByRole("tab", { name: "settings.gradle.kts" })).toHaveAttribute("aria-selected", "true");
  await page.evaluate(async () => {
    const store = "/src/features/project-tree/store.ts";
    const { expandAll, setViewOption } = await import(/* @vite-ignore */ store);
    setViewOption("autoscrollFromSource", true);
    await expandAll();
  });
  await tree.evaluate((el) => (el.scrollTop = 0));
  await tree.getByRole("treeitem", { name: /acme-api/ }).click();
  await expect(file).not.toBeInViewport();
  await page.keyboard.press("Meta+1");
  await expect(tree).toBeHidden();
  await page.keyboard.press("Meta+1");
  await expect(tree).toBeFocused();
  await expect(file).toBeInViewport({ ratio: 1 });
  await expect(file).toHaveAttribute("aria-selected", "true");
});

test("Always Select Opened File keeps the clicked row in place for the second click", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1200, height: 440 });
  const tree = page.getByRole("tree", { name: "Project" });
  const tabs = page.getByRole("tablist", { name: "Editor tabs" });
  await page.evaluate(async () => {
    const storeModule = "/src/features/project-tree/store.ts";
    const projectModule = "/src/platform/project.ts";
    const [{ expandAll, setViewOption }, { useProject }] = await Promise.all([
      import(/* @vite-ignore */ storeModule),
      import(/* @vite-ignore */ projectModule),
    ]);
    const settings = useProject.getState().settings;
    useProject.setState({
      settings: { ...settings, editor: { ...settings?.editor, tabs: { ...settings?.editor?.tabs, previewTab: true } } },
    });
    setViewOption("autoscrollFromSource", true);
    await expandAll();
  });
  const file = tree.getByRole("treeitem", { name: "OrderDto.kt", exact: true });
  await expect(file).toBeVisible();
  await tree.evaluate((el) => (el.scrollTop = 60));
  await settle(page);
  const open = tree.locator('[aria-expanded="true"]');
  const folders = await open.count();

  const label = (await file.getByText("OrderDto.kt").boundingBox())!;
  const at = [label.x + label.width / 2, label.y + label.height / 2] as const;
  await page.mouse.click(...at);
  await expect(tabs.getByRole("tab", { name: "OrderDto.kt" })).toHaveAttribute("aria-selected", "true");
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await expect(file).toHaveAttribute("aria-selected", "true");
  await expect(open).toHaveCount(folders);
  expect(await tree.evaluate((el) => el.scrollTop)).toBe(60);
});

test("Rename targets a file or folder directly from its context menu", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  const menu = page.getByRole("menu", { name: "Context menu" });
  const dialog = page.getByRole("dialog", { name: "Rename", exact: true });
  for (const name of ["README.md", "src"]) {
    const row = page.getByRole("treeitem", { name, exact: true });
    await row.click({ button: "right" });
    await menu.getByRole("menuitem", { name: /^Rename…/ }).click();
    await expect(dialog.getByRole("textbox", { name: "New name" })).toHaveValue(name);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row).toBeVisible();
  }
});

test("the file deletion form keeps its option and buttons visible in a narrow window", async ({ workbench: page }) => {
  const file = page.getByRole("treeitem", { name: "README.md", exact: true });
  await file.click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Delete…/ }).click();
  const dialog = page.getByRole("dialog", { name: "Delete", exact: true });
  await expect(dialog).toBeVisible();
  await page.setViewportSize({ width: 430, height: 530 });
  await expect(dialog.locator("[data-dialog-titlebar]")).toContainText("Delete");
  await expect(dialog).toContainText("Delete 'README.md'?");
  await expect(dialog).toContainText("Items are moved to the Trash.");
  const search = dialog.getByRole("checkbox", { name: "Safe delete (with usage search)", exact: true });
  await expect(search).toBeChecked();
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  const remove = dialog.getByRole("button", { name: "Delete", exact: true });
  // Cancel has the focus on macOS, Delete elsewhere; the arrow keys move between them.
  const mac = await page.evaluate(() => /Mac|darwin/i.test(navigator.userAgent));
  const [first, second] = mac ? [cancel, remove] : [remove, cancel];
  await expect(first).toBeFocused();
  await expect(cancel).toBeInViewport();
  await page.keyboard.press("ArrowRight");
  await expect(second).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(first).toBeFocused();
  const option = await search.boundingBox();
  const footer = await dialog.locator("[data-dialog-footer]").boundingBox();
  expect(option!.y + option!.height).toBeLessThan(footer!.y);
  await search.uncheck();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.setViewportSize({ width: 1100, height: 730 });
  await expect(file).toBeVisible();
});

testWindows("Ctrl+D in the Project menu compares the two selected files", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const root = "/dev/acme-api";
    const h = window.__ipc.handlers;
    h.fs_entry_kind = () => "file";
    h.vcs_compare_scope = () => ({ repositories: [root], skippedPaths: [], singleFile: false });
    const storePath = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ storePath);
    useVcs.setState({ available: true, root, repo: root, roots: [root] });
    const contextPath = "/src/platform/context.ts";
    const { setContext } = await import(/* @vite-ignore */ contextPath);
    setContext("vcsAvailable", true);
  });
  const tree = page.getByRole("tree", { name: "Project", exact: true });
  const first = tree.getByRole("treeitem", { name: "build.gradle.kts", exact: true });
  const second = tree.getByRole("treeitem", { name: "settings.gradle.kts", exact: true });
  await first.click();
  await second.click({ modifiers: ["Control"] });
  // On macOS the browser itself opens the context menu for Ctrl+click, over the row.
  if (process.platform === "darwin") await page.keyboard.press("Escape");
  await second.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(menu.getByRole("menuitem", { name: /^Compare Files Ctrl\+D$/ })).toBeVisible();

  await page.keyboard.press("Control+d");

  await expect(menu).toBeHidden();
  await expect(page.getByRole("tab", { name: "build.gradle.kts ↔ settings.gradle.kts", selected: true })).toBeVisible();
  expect(await ipcCalls(page, "vcs_compare_scope")).toEqual([]);
});

test("marks both selected directories from the Project tree", async ({ workbench: page }) => {
  const tree = page.getByRole("tree", { name: "Project" });
  const build = tree.getByRole("treeitem", { name: "build", exact: true });
  const src = tree.getByRole("treeitem", { name: "src", exact: true });
  await build.click();
  await src.click({ modifiers: ["Meta"] });
  await src.click({ button: "right" });
  await expect(build).toHaveAttribute("aria-selected", "true");
  await expect(src).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("menuitem", { name: /^Compare Directories/ })).toBeVisible();
  await page.getByRole("menuitem", { name: "Mark Directory as", exact: true }).hover();
  await stubDesktop(page);
  await stubSettingsWrites(page);
  await page.evaluate(async () => {
    const projectModule = "/src/platform/project.ts";
    const { useProject } = await import(/* @vite-ignore */ projectModule);
    window.__ipc.handlers.settings_get = () => useProject.getState().settings;
  });
  await page.getByRole("menuitem", { name: "Test Resources Root", exact: true }).click();
  await expect
    .poll(() => ipcCalls(page, "settings_set"))
    .toContainEqual({
      scope: "project",
      key: "projectStructure.testResourceRoots",
      value: '["build","src"]',
    });
});

test("Git ignore submenu offers shared and local destinations for files and folders", async ({ workbench: page }) => {
  for (const name of ["README.md", "src"]) {
    await page.getByRole("treeitem", { name, exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Git", exact: true }).hover();
    await page.getByRole("menuitem", { name: "Add to .gitignore", exact: true }).hover();
    await expect(page.getByRole("menuitem", { name: ".gitignore", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: ".git/info/exclude", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  }
});

test("keeps New open on a slow diagonal path across sibling items", async ({ workbench: page }) => {
  await page.clock.install();
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click({ button: "right" });
  const parent = page.getByRole("menuitem", { name: "New", exact: true });
  const box = (await parent.boundingBox())!;
  const start = { x: box.x + 20, y: box.y + box.height / 2 };
  await page.mouse.move(start.x, start.y);
  await expect(parent).toHaveAttribute("aria-expanded", "true");
  const submenu = page
    .getByRole("menu")
    .filter({ has: page.getByRole("menuitem", { name: "Directory", exact: true }) });
  // The submenu can be taller than the window: aim at the lowest part of it on screen.
  const target = (await submenu.getByRole("menuitem").last().boundingBox())!;
  const end = {
    x: target.x + 20,
    y: Math.min(target.y + target.height / 2, page.viewportSize()!.height - target.height),
  };
  // Keep the gesture cadence independent of the runner's input and assertion round trips.
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  for (let step = 1; step <= 10; step++) {
    await page.mouse.move(start.x + ((end.x - start.x) * step) / 10, start.y + ((end.y - start.y) * step) / 10);
    await page.clock.runFor(75);
    await expect(parent).toHaveAttribute("aria-expanded", "true");
  }
  await page.clock.runFor(350);
  await expect(parent).toHaveAttribute("aria-expanded", "true");
  await page.clock.resume();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
});

// macOS WebKit can deliver a tap's pointerup before its pointerdown, leaving a press with no button held (#760).
const settle = (page: Page) =>
  page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

async function fileRow(page: Page) {
  const file = page.getByRole("tree", { name: "Project" }).getByRole("treeitem", { name: "settings.gradle.kts" });
  await file.scrollIntoViewIfNeeded();
  const content = file.locator("[data-project-path]");
  const box = (await content.boundingBox())!;
  return {
    content,
    x: box.x + 10,
    y: box.y + box.height / 2,
    dragLabel: page.locator('body > div[aria-hidden="true"]', { hasText: "settings.gradle.kts" }),
  };
}

test("a press without a held button never starts a file drag", async ({ workbench: page }) => {
  const { content, x, y, dragLabel } = await fileRow(page);
  await content.evaluate((el) =>
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 0, pointerType: "mouse" })),
  );
  await page.mouse.move(x, y);
  await page.mouse.move(x + 60, y + 30, { steps: 5 });
  await settle(page);
  await expect(dragLabel).toHaveCount(0);
});

test("a real mouse drag still shows the drag label until release", async ({ workbench: page }) => {
  const { x, y, dragLabel } = await fileRow(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 60, y + 30, { steps: 5 });
  await expect(dragLabel).toHaveCount(1);
  await page.mouse.up();
  await expect(dragLabel).toHaveCount(0);
});

test("a file drag highlights the hovered row and keeps the arrow cursor", async ({ workbench: page }) => {
  const rows = page.getByRole("tree", { name: "Project" });
  for (const name of ["src", "main", "resources"]) {
    await rows.getByRole("treeitem", { name, exact: true }).click();
    await page.keyboard.press("ArrowRight");
  }
  const folder = rows.getByRole("treeitem", { name: "resources", exact: true });
  const target = rows.getByRole("treeitem", { name: "application.yml", exact: true }).locator("[data-project-path]");
  const folderContent = folder.locator("[data-project-path]");
  const destination = (await folderContent.getAttribute("data-project-path"))!;
  const source = rows.getByRole("treeitem", { name: "README.md", exact: true }).locator("[data-project-path]");
  const point = async (item: typeof target) => {
    const box = (await item.boundingBox())!;
    return { x: box.x + 18, y: box.y + box.height / 2 };
  };
  await expect(target).toBeVisible();
  await source.scrollIntoViewIfNeeded();
  const from = await point(source);
  const to = await point(target);
  const directory = await point(folderContent);

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 8, from.y);
  await expect(source).toHaveCSS("box-shadow", "none");
  await page.mouse.move(directory.x, directory.y, { steps: 4 });
  await expect(folderContent).toHaveCSS("box-shadow", /inset/);
  await page.mouse.move(to.x, to.y);
  await expect(target).toHaveCSS("cursor", "default");
  await expect(target).toHaveCSS("box-shadow", /inset/);
  await expect(folderContent).toHaveCSS("box-shadow", "none");
  await page.mouse.up();

  const move = page.getByRole("dialog", { name: "Move", exact: true });
  await expect(move.getByRole("textbox", { name: "Target directory" })).toHaveValue(destination);
  await expect(target).toHaveCSS("box-shadow", "none");
  await move.getByRole("button", { name: "Refactor" }).click();
  await expect(folder).toHaveAttribute("aria-expanded", "true");
  await expect(source).toHaveAttribute("data-project-path", destination + "/README.md");
});

test("Copy aligns the file fields and keeps the open-in-editor option in the footer", async ({ workbench: page }) => {
  await page.getByRole("treeitem", { name: "README.md", exact: true }).click();
  await page.keyboard.press("F5");
  const dialog = page.getByRole("dialog", { name: "Copy", exact: true });
  const name = dialog.getByRole("textbox", { name: "New name" });
  const target = dialog.getByRole("textbox", { name: "Target directory" });
  const openCopy = dialog.getByRole("checkbox", { name: "Open copy in editor" });
  await expect(name).toBeFocused();
  expect(await name.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart!, el.selectionEnd!))).toBe(
    (await name.inputValue()).replace(/\.md$/, ""),
  );
  for (const width of [1100, 430]) {
    await page.setViewportSize({ width, height: 560 });
    const [nameBox, targetBox] = await Promise.all([name.boundingBox(), target.boundingBox()]);
    expect(nameBox!.x).toBeCloseTo(targetBox!.x, 0);
    expect(targetBox!.x).toBeGreaterThan((await dialog.getByText("To directory:", { exact: true }).boundingBox())!.x);
    await expect(dialog.locator("[data-dialog-footer]").getByRole("checkbox")).toBeInViewport();
  }
  await name.fill("release-notes.md");
  await target.fill("src");
  await openCopy.check();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("tab", { name: "release-notes.md" })).toBeVisible();
});

test("tinted rows don't widen the tree past its vertical scrollbar", async ({ workbench: page }) => {
  await page.setViewportSize({ width: 1100, height: 360 });
  await page.evaluate(async () => {
    const fsModule = "/src/features/project-tree/fs.ts";
    const storeModule = "/src/features/project-tree/store.ts";
    const { projectFs } = await import(/* @vite-ignore */ fsModule);
    const { useProjectTree, loadDir } = await import(/* @vite-ignore */ storeModule);
    const root = useProjectTree.getState().root;
    for (let i = 0; i < 30; i++) await projectFs(root).createFile(`${root}/many/f${i}.txt`);
    await loadDir(root, true);
    await loadDir(root + "/many", true);
  });
  const tree = page.getByRole("tree", { name: "Project" });
  await expect(tree).toHaveAttribute("data-scrollbar-shown", "");
  const overflow = await tree.evaluate((el) => {
    const tinted = [...el.querySelectorAll("[data-row]")].filter(
      (row) => getComputedStyle(row, "::before").content !== "none",
    );
    return { tinted: tinted.length, overflow: el.scrollWidth - el.clientWidth };
  });
  expect(overflow.tinted).toBeGreaterThan(0);
  expect(overflow.overflow).toBeLessThanOrEqual(0);
});

test("Flatten Packages lists each package by its qualified name", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const fsModule = "/src/features/project-tree/fs.ts";
    const storeModule = "/src/features/project-tree/store.ts";
    const rootsModule = "/src/platform/projectRoots.ts";
    const { projectFs } = await import(/* @vite-ignore */ fsModule);
    const { useProjectTree, loadDir, setExpanded } = await import(/* @vite-ignore */ storeModule);
    const { useProjectRoots } = await import(/* @vite-ignore */ rootsModule);
    const root = useProjectTree.getState().root;
    const java = root + "/shop/src/main/java";
    for (const file of ["App", "orders/Order", "orders/api/OrderApi", "internal/db/Store"])
      await projectFs(root).createFile(`${java}/com/example/${file}.java`);
    await loadDir(root, true);
    useProjectRoots.setState({
      root,
      detected: [{ path: "shop/src/main/java", kind: "source", detectedFrom: "shop/pom.xml" }],
    });
    setExpanded(new Set([root, root + "/shop", root + "/shop/src", root + "/shop/src/main", java]));
  });
  const tree = page.getByRole("tree", { name: "Project" });
  const row = (name: string) => tree.getByRole("treeitem", { name, exact: true });
  await expect(row("com.example")).toBeVisible();
  await expect(row("com.example.orders")).toHaveCount(0);

  const toggle = async (name: string) => {
    const header = page.locator('[data-toolwindow="project"] header');
    await header.getByRole("button", { name: "Options", exact: true }).click();
    await page.getByRole("menuitem", { name: "Appearance", exact: true }).hover();
    await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
  };
  await toggle("Flatten Packages");
  for (const name of ["com.example", "com.example.internal.db", "com.example.orders", "com.example.orders.api"])
    await expect(row(name)).toBeVisible();
  await expect(row("com.example.internal")).toHaveCount(0);

  await page.evaluate(async () => {
    const storeModule = "/src/features/project-tree/store.ts";
    const { revealPath, useProjectTree } = await import(/* @vite-ignore */ storeModule);
    revealPath(useProjectTree.getState().root + "/shop/src/main/java/com/example/orders/api/OrderApi.java");
  });
  await expect(row("OrderApi")).toHaveAttribute("aria-selected", "true");
  await expect(row("com.example.orders")).toHaveAttribute("aria-expanded", "false");

  await row("com.example.orders").click();
  await page.keyboard.press("ArrowRight");
  await expect(row("Order")).toBeVisible();
  await expect(row("com.example.orders.api")).toHaveCount(1);

  await toggle("Hide Empty Middle Packages");
  await expect(row("com")).toBeVisible();
  await expect(row("com.example.internal")).toBeVisible();
});
