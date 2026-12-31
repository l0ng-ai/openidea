import { expect, ipcCalls, stubDesktop, test, visibleToolWindows } from "./fixtures";

test("default terminal tab names are localized with their duplicate counter", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const module = "/src/platform/i18n.ts";
    await (await import(/* @vite-ignore */ module)).setLocale("zh");
  });
  await page.keyboard.press("Alt+F12");
  const strips = page.getByRole("tablist", { name: "终端会话" });
  await expect(strips.getByRole("tab", { name: "本地" })).toBeVisible();
  await page.keyboard.press("Meta+t");
  await expect(strips.getByRole("tab")).toHaveText(["本地", "本地 (2)"]);
});

test("an explicitly renamed terminal tab keeps a default-looking name across locales", async ({ workbench: page }) => {
  await stubDesktop(page);
  await page.evaluate(() => {
    let id = 0;
    window.__ipc.handlers.term_default_shell = () => "/bin/zsh";
    window.__ipc.handlers.term_spawn = () => ({ id: ++id, title: "zsh", pid: id });
    window.__ipc.handlers.term_resize = () => null;
    window.__ipc.handlers.term_kill = () => null;
  });
  const strips = page.getByRole("tablist", { name: "Terminal sessions" });
  await page.keyboard.press("Alt+F12");
  await expect(strips.getByRole("tab", { name: "Local", exact: true })).toBeVisible();
  await page.keyboard.press("Meta+t");
  await strips.getByRole("tab", { name: "Local (2)", exact: true }).dblclick();
  const name = page.getByRole("textbox", { name: "Tab name" });
  await name.fill("Local (2)");
  await name.press("Enter");
  await expect(name).toBeHidden();

  await page.evaluate(async () => {
    const module = "/src/platform/i18n.ts";
    await (await import(/* @vite-ignore */ module)).setLocale("zh");
  });
  await expect(page.getByRole("tablist", { name: "终端会话" }).getByRole("tab")).toHaveText(["本地", "Local (2)"]);
});

for (const anchor of ["left", "right", "bottom"] as const) {
  test(`maximized ${anchor} Terminal fills the workbench and restores the layout`, async ({ workbench: page }) => {
    await page.getByRole("treeitem", { name: "README.md", exact: true }).dblclick();
    await expect(page.locator("[data-editor-area] .cm-content")).toBeFocused();
    await page.evaluate(async (anchor) => {
      const path = "/src/workbench/toolwindows/store.ts";
      const layout = await import(path);
      layout.moveToolWindow("terminal", anchor);
      layout.setToolWindowSize(anchor, 650);
      layout.showToolWindow("terminal", true);
    }, anchor);
    const terminal = page.getByRole("region", { name: "Terminal", exact: true });
    const editor = page.locator("[data-editor-area]");
    const input = terminal.getByRole("textbox", { name: "Terminal input" });
    await expect(input).toBeFocused();
    const before = (await terminal.boundingBox())!;
    const editorBefore = (await editor.boundingBox())!;
    await page.keyboard.press("Meta+Shift+'");
    await expect(editor).toBeHidden();
    await expect(input).toBeFocused();
    const fillsGrid = async () =>
      terminal.evaluate((el) => {
        const panel = el.getBoundingClientRect();
        const grid = el.closest("[data-maximized]")!.getBoundingClientRect();
        return Math.abs(panel.width - grid.width) + Math.abs(panel.height - grid.height);
      });
    await expect.poll(fillsGrid).toBeLessThan(2);
    await page.setViewportSize({ width: 1100, height: 750 });
    await expect.poll(fillsGrid).toBeLessThan(2);
    await page.setViewportSize({ width: 1400, height: 900 });
    await terminal.getByRole("button", { name: "Options", exact: true }).click();
    await page.getByRole("menuitem", { name: "Restore Size", exact: true }).click();
    await expect(editor).toBeVisible();
    await expect.poll(async () => Math.abs((await terminal.boundingBox())!.width - before.width)).toBeLessThan(2);
    await expect.poll(async () => Math.abs((await terminal.boundingBox())!.height - before.height)).toBeLessThan(2);
    await expect.poll(async () => Math.abs((await editor.boundingBox())!.width - editorBefore.width)).toBeLessThan(2);
    await terminal.getByRole("button", { name: "Options", exact: true }).click();
    await page.getByRole("menuitem", { name: "Maximize", exact: true }).click();
    await expect(editor).toBeHidden();
    const title = terminal.locator("header").first().getByText("Terminal", { exact: true });
    await title.dblclick();
    await expect(editor).toBeVisible();
    await title.dblclick();
    await expect(editor).toBeHidden();
    await page.evaluate(async () => {
      const path = "/src/workbench/contributions.ts";
      await (await import(path)).editorService().openFile("/dev/acme-api/README.md");
    });
    await expect(editor).toBeVisible();
    await expect(editor.locator(".cm-content")).toBeFocused();
    await input.focus();
    await page.keyboard.press("Meta+Shift+'");
    await expect(editor).toBeHidden();
    await terminal.getByRole("button", { name: "Hide", exact: true }).click();
    await expect(editor).toBeVisible();
    await expect(editor.locator(".cm-content")).toBeFocused();
  });
}

test("⌘1 focuses, hides and re-shows the Project tool window", async ({ workbench: page }) => {
  const project = page.getByRole("region", { name: "Project" });
  await page.keyboard.press("Meta+1");
  await expect(page.getByRole("tree", { name: "Project" })).toBeFocused();
  await page.keyboard.press("Meta+1");
  await expect(project).toBeHidden();
  await page.keyboard.press("Meta+1");
  await expect(project).toBeVisible();
});

test("⌘4 toggles Run; Shift+Escape hides the active tool window", async ({ workbench: page }) => {
  const run = page.getByRole("region", { name: "Run" });
  // The shortcut hides the window only once it is active: activation focuses it a frame after it shows.
  const focusedInRun = () =>
    expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[data-toolwindow="run"]'))).toBe(true);
  await page.keyboard.press("Meta+4");
  await expect(run).toBeVisible();
  await focusedInRun();
  await page.keyboard.press("Meta+4");
  await expect(run).toBeHidden();
  await page.keyboard.press("Meta+4");
  await expect(run).toBeVisible();
  await focusedInRun();
  await page.keyboard.press("Shift+Escape");
  await expect(run).toBeHidden();
});

test("⌥F12 opens the Terminal tool window and toggles it closed", async ({ workbench: page }) => {
  const terminal = page.getByRole("region", { name: "Terminal" });
  await page.keyboard.press("Alt+F12");
  await expect(terminal).toBeVisible();
  expect(await visibleToolWindows(page)).toContain("Terminal");
  await page.keyboard.press("Alt+F12");
  await expect(terminal).toBeHidden();
});

test("the first ⌥F12 focuses the terminal input once the lazily loaded view mounts", async ({ workbench: page }) => {
  await page.keyboard.press("Alt+F12");
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  // Reopened with the view already mounted, it focuses the input as well.
  await page.keyboard.press("Alt+F12");
  await expect(terminal).toBeHidden();
  await page.keyboard.press("Alt+F12");
  await expect(terminal.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
});

test("a terminal view that loads late doesn't take focus moved elsewhere meanwhile", async ({ workbench: page }) => {
  let release!: () => void;
  const loaded = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/src\/features\/terminal\/runtime\.ts/, async (route) => {
    await loaded;
    await route.continue();
  });
  await page.keyboard.press("Alt+F12");
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal).toBeVisible();
  const tree = page.getByRole("tree", { name: "Project" });
  await tree.getByRole("treeitem", { name: "README.md" }).click();
  release();
  await expect(terminal.getByRole("textbox", { name: "Terminal input" })).toBeAttached();
  await expect(tree).toBeFocused();
});

test("Split Right gives the Terminal a tab group with its own header; Unsplit merges it back", async ({
  workbench: page,
}) => {
  const terminal = page.getByRole("region", { name: "Terminal" });
  const strips = terminal.getByRole("tablist", { name: "Terminal sessions" });
  await page.keyboard.press("Alt+F12");
  await expect(strips.getByRole("tab", { name: "Local" })).toBeVisible();

  await strips.getByRole("tab", { name: "Local" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Split Right/ }).click();
  await expect(strips).toHaveCount(2);
  await expect(strips.nth(1).getByRole("tab", { name: "Local (2)" })).toHaveAttribute("aria-selected", "true");
  // One header per group: the title in the first, the window's buttons in the last.
  await expect(terminal.locator("header")).toHaveCount(2);
  await expect(terminal.locator("header").nth(0)).toContainText("Terminal");
  await expect(terminal.locator("header").nth(1).getByRole("button", { name: "Options", exact: true })).toHaveCount(1);
  await expect(terminal.locator("header").nth(0).getByRole("button", { name: "Options", exact: true })).toHaveCount(0);
  if (process.env.OPENIDEA_E2E_SHOTS) await terminal.screenshot({ path: process.env.OPENIDEA_E2E_SHOTS });

  await strips.nth(1).getByRole("tab", { name: "Local (2)" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Unsplit" }).click();
  await expect(strips).toHaveCount(1);
  await expect(strips.getByRole("tab")).toHaveText(["Local", "Local (2)"]);
  await expect(terminal.locator("header")).toHaveCount(1);
});

test("closing the last tab of a terminal group focuses its neighbour", async ({ workbench: page }) => {
  const terminal = page.getByRole("region", { name: "Terminal" });
  const strips = terminal.getByRole("tablist", { name: "Terminal sessions" });
  await page.keyboard.press("Alt+F12");
  await strips.getByRole("tab", { name: "Local" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Split Right/ }).click();
  await expect(strips).toHaveCount(2);
  await strips.nth(1).getByRole("button", { name: "Close Tab", exact: true }).click();
  await expect(strips).toHaveCount(1);
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.press("Meta+t");
  await expect(strips.getByRole("tab")).toHaveCount(2);
});

test("⌘⇧F12 hides all tool windows and restores them", async ({ workbench: page }) => {
  await page.keyboard.press("Meta+6");
  await expect(page.getByRole("region", { name: "Problems" })).toBeVisible();
  await page.keyboard.press("Meta+Shift+F12");
  expect(await visibleToolWindows(page)).toEqual([]);
  await page.keyboard.press("Meta+Shift+F12");
  await expect(page.getByRole("region", { name: "Project" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Problems" })).toBeVisible();
});

for (const side of ["left", "right"] as const) {
  test(`dragging the ${side} gap intersection resizes both tool windows`, async ({ workbench: page }) => {
    if (side === "right") {
      await page.evaluate(async () => {
        const project = "/src/platform/project.ts";
        const store = "/src/workbench/toolwindows/store.ts";
        const { useProject } = await import(project);
        const { settings } = useProject.getState();
        useProject.setState({
          settings: { ...settings, appearance: { ...settings?.appearance, widescreenToolWindows: true } },
        });
        (await import(store)).moveToolWindow("project", "right");
      });
    }
    await page.keyboard.press("Meta+8");
    const project = page.locator('[data-toolwindow="project"]');
    const services = page.locator('[data-toolwindow="services"]');
    await expect(services).toBeVisible();
    const vertical = (await page.locator(`[data-gap="${side}"]`).boundingBox())!;
    const horizontal = (await page.locator('[data-gap="bottom"]').boundingBox())!;
    const x = vertical.x + vertical.width / 2;
    const y = horizontal.y + horizontal.height / 2;
    const sizes = async () => [(await project.boundingBox())!.width, (await services.boundingBox())!.height] as const;
    const [width, height] = await sizes();
    const dx = side === "left" ? 60 : -60;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y - 40, { steps: 4 });
    expect(await sizes()).toEqual([width + 60, height + 40]);
    await page.mouse.move(x - dx, y + 30, { steps: 4 });
    await page.mouse.up();
    expect(await sizes()).toEqual([width - 60, height - 30]);
    await expect(page.locator("[data-drag-cursor-surface]")).toHaveCount(0);
  });
}

test("a tool window resize keeps its cursor over other controls until release", async ({ workbench: page }) => {
  const gap = page.locator('[data-gap="left"]');
  const box = (await gap.boundingBox())!;
  const hide = page.getByRole("region", { name: "Project" }).getByRole("button", { name: "Hide", exact: true });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  const x = box.x + 80;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y, { steps: 4 });
  const hitCursor = () =>
    page.evaluate(({ x, y }) => getComputedStyle(document.elementFromPoint(x, y)!).cursor, { x, y });
  await expect.poll(hitCursor).toBe("col-resize");
  await expect(page.locator("[data-drag-cursor-surface]")).toHaveCount(1);
  await page.mouse.up();
  await expect(page.locator("[data-drag-cursor-surface]")).toHaveCount(0);
  await expect(hide).toHaveCSS("cursor", "default");
});

test("the Terminal sends typed commands to the shell and shows its output", async ({ workbench: page }) => {
  // The shell is stubbed at the IPC layer: it echoes input and answers `echo`.
  await stubDesktop(page);
  await page.evaluate(() => {
    let output: unknown = null;
    let line = "";
    const out = (text: string) => window.__ipc.send(output, text);
    const h = window.__ipc.handlers;
    h.term_default_shell = () => "/bin/zsh";
    h.term_available_shells = () => ["/bin/zsh"];
    h.term_spawn = (args) => {
      output = args.onOutput;
      setTimeout(() => out("acme-api % "), 20);
      return { id: 5, title: "zsh", pid: 99 };
    };
    h.term_resize = () => null;
    h.term_is_busy = () => false;
    h.term_write = (args) => {
      for (const ch of String(args.data)) {
        if (ch === "\r") {
          const said = /^echo (.*)$/.exec(line);
          out(`\r\n${said ? `${said[1]}\r\n` : ""}acme-api % `);
          line = "";
        } else {
          line += ch;
          out(ch);
        }
      }
      return null;
    };
  });
  await page.keyboard.press("Alt+F12");
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  const rows = terminal.locator(".xterm-rows");
  await expect(rows).toContainText("acme-api %");
  await terminal.locator(".xterm-screen").click();
  await expect(terminal.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  await page.keyboard.type("echo hello from e2e");
  await page.keyboard.press("Enter");
  await expect(rows.locator("div", { hasText: /^hello from e2e\s*$/ })).toHaveCount(1);
  const written = (await ipcCalls(page, "term_write")).map((a) => a.data).join("");
  expect(written).toBe("echo hello from e2e\r");
});

test("Hide open tool windows on shortcut closes unfocused panels in one stroke", async ({ workbench: page }) => {
  await page.keyboard.press("Meta+,");
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(dialog).toBeVisible();
  await dialog
    .locator('[role="treeitem"][aria-level="2"]')
    .filter({ hasText: /^Appearance$/ })
    .click();
  const toggle = dialog.getByRole("checkbox", { name: "Hide open tool windows on shortcut", exact: true });
  await toggle.scrollIntoViewIfNeeded();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(dialog).toBeHidden();

  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  const project = page.getByRole("region", { name: "Project", exact: true });
  const projectTree = page.getByRole("tree", { name: "Project" });

  // Open Terminal, then move focus to Project (Project is already visible, so wait — with toggle on,
  // clicking inside Project focuses it while keeping both open).
  await page.keyboard.press("Alt+F12");
  await expect(terminal).toBeVisible();
  await expect(terminal.getByRole("textbox", { name: "Terminal input" })).toBeFocused();

  await projectTree.getByRole("treeitem", { name: "README.md", exact: true }).click();
  await expect(projectTree).toBeFocused();
  await expect(terminal).toBeVisible();
  await expect(project).toBeVisible();

  // Single Alt+F12 closes unfocused Terminal immediately while keeping focus in Project.
  await page.keyboard.press("Alt+F12");
  await expect(terminal).toBeHidden();
  await expect(projectTree).toBeFocused();

  // Single Meta+4 opens Run, clicking Project moves focus away, and a single Meta+4 closes Run.
  const run = page.getByRole("region", { name: "Run", exact: true });
  await page.keyboard.press("Meta+4");
  await expect(run).toBeVisible();
  await projectTree.getByRole("treeitem", { name: "README.md", exact: true }).click();
  await expect(projectTree).toBeFocused();
  await page.keyboard.press("Meta+4");
  await expect(run).toBeHidden();
  await expect(projectTree).toBeFocused();
});

test("Maximize Active View toggles both split editors and tool windows from one shortcut", async ({
  workbench: page,
}) => {
  // Open two files and split the editor so we have both visible tool windows and split panes.
  await page.getByRole("tree", { name: "Project" }).getByRole("treeitem", { name: "App.tsx", exact: true }).dblclick();
  await page
    .getByRole("tree", { name: "Project" })
    .getByRole("treeitem", { name: "build.gradle.kts", exact: true })
    .dblclick();
  await page.keyboard.press("Meta+\\");
  const panes = page.locator("[data-pane-id]");
  await expect(panes).toHaveCount(2);

  // Bind ⌘D to Maximize Active View through Settings › Keymap.
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await expect(settings).toBeVisible();
  await settings.getByRole("treeitem", { name: "Keymap", exact: true }).click();
  await settings.getByRole("textbox", { name: "Search actions", exact: true }).fill("Maximize Active View");
  const row = settings
    .getByRole("tree", { name: "Actions" })
    .getByRole("treeitem", { name: /Maximize Active View/ })
    .first();
  await expect(row).toBeVisible();
  await row.click();
  await settings.getByRole("button", { name: "Add Keyboard Shortcut", exact: true }).click();
  const recorder = page.getByRole("dialog", { name: "Keyboard Shortcut: Maximize Active View", exact: true });
  await expect(recorder).toBeVisible();
  await recorder.getByRole("textbox", { name: "First stroke" }).click();
  await page.keyboard.press("Meta+d");
  await recorder.getByRole("button", { name: "OK", exact: true }).click();
  // Resolve conflicts dialog (Meta+D is Duplicate Line by default).
  const remove = page.getByRole("button", { name: "Remove", exact: true });
  await expect(remove).toBeVisible();
  await remove.click();
  await settings.getByRole("button", { name: "OK", exact: true }).click();
  await expect(settings).toBeHidden();

  // Activate Project first so restoring the layout could replay its earlier focus request.
  await page.keyboard.press("Meta+1");
  await expect(page.getByRole("tree", { name: "Project" })).toBeFocused();
  const editor = panes.nth(0).locator(".cm-content");
  await editor.click();
  const initialFirstWidth = (await panes.nth(0).boundingBox())!.width;
  const initialSecondWidth = (await panes.nth(1).boundingBox())!.width;

  // A third ⌘D must maximize the same pane without another click.
  for (let cycle = 0; cycle < 2; cycle++) {
    await page.keyboard.press("Meta+d");
    await expect(page.getByRole("region", { name: "Project" })).toBeHidden();
    await expect.poll(async () => Math.round((await panes.nth(1).boundingBox())!.width)).toBeLessThanOrEqual(125);
    expect((await panes.nth(0).boundingBox())!.width).toBeGreaterThan(initialFirstWidth + 200);

    await page.keyboard.press("Meta+d");
    await expect(page.getByRole("region", { name: "Project" })).toBeVisible();
    await expect
      .poll(async () => Math.abs((await panes.nth(1).boundingBox())!.width - initialSecondWidth))
      .toBeLessThan(20);
    // Tool windows take focus a frame after they appear.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(editor).toBeFocused();
  }

  // In a tool window, ⌘D maximizes and restores that tool window.
  await page.getByRole("tree", { name: "Project" }).click();
  await page.keyboard.press("Meta+d");
  await expect(page.locator("[data-editor-area]")).toBeHidden();
  await page.keyboard.press("Meta+d");
  await expect(page.locator("[data-editor-area]")).toBeVisible();
});
