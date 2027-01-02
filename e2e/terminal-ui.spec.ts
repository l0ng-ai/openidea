import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("terminal output menu groups session, clipboard and split actions and opens Find", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    const layout = await import(path);
    layout.moveToolWindow("terminal", "right");
    layout.showToolWindow("terminal", true);
    layout.setToolWindowSize("right", 220);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  const output = terminal.getByRole("tabpanel").locator(".xterm");
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await output.click({ button: "right", position: { x: 25, y: 50 } });
  const menu = page.getByRole("menu", { name: "Context menu" });
  const find = menu.getByRole("menuitem", { name: /^Find in Terminal/ });
  await expect(find).toBeEnabled();
  const rows = menu.locator(':scope > [role="separator"], :scope > [role="menuitem"]');
  await expect(rows).toHaveText([
    /^Find in Terminal/,
    /^New Terminal Tab/,
    "Restart Session",
    "Close Session",
    "",
    /^Copy/,
    "Copy Working Directory",
    /^Paste/,
    /^Paste from History/,
    "Select All",
    "",
    /^Clear Buffer/,
    "",
    "Split Right",
    "Split Down",
  ]);
  await expect(menu.getByRole("menuitem", { name: /^Copy(?! Working Directory)/ })).toBeDisabled();
  await find.press("Enter");
  const field = terminal.getByRole("textbox", { name: "Find in terminal" });
  await expect(menu).toBeHidden();
  await expect(field).toBeFocused();
  await field.press("Escape");
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
});

test("a dialog or menu opened from the terminal gives it the focus back", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    (await import(/* @vite-ignore */ path)).showToolWindow("terminal", true);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  const input = terminal.locator(".xterm-helper-textarea");
  await expect(input).toBeFocused();

  await page.keyboard.press("Shift");
  await page.keyboard.press("Shift");
  const search = page.getByRole("dialog", { name: "Search Everywhere" });
  await expect(search.getByRole("textbox").or(search.getByRole("combobox")).first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await expect(input).toBeFocused();

  await terminal.locator(".xterm").click({ button: "right", position: { x: 25, y: 50 } });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(input).toBeFocused();
});

test("the terminal output menu's ⌘T opens a terminal tab", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const layoutPath = "/src/workbench/toolwindows/store.ts";
    const { showToolWindow } = await import(/* @vite-ignore */ layoutPath);
    showToolWindow("terminal", true);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  const tabs = terminal.getByRole("tablist", { name: "Terminal sessions" }).getByRole("tab");
  await expect(tabs).toHaveCount(1);
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await stubDesktop(page);
  await page.evaluate(async () => {
    const root = "/dev/acme-api";
    const branch = { head: "main", upstream: "origin/main", behind: 1, ahead: 0, operation: null, headCommit: "c1" };
    const h = window.__ipc.handlers;
    h.vcs_roots = () => [{ root, ...branch }];
    h.vcs_branch_info = () => branch;
    h.vcs_project_update_plan = () => [{ root, parent: null, detachedSubmodule: false }];
    const storePath = "/src/features/vcs/store.ts";
    const { useVcs } = await import(/* @vite-ignore */ storePath);
    useVcs.setState({ available: true, root, repo: root, roots: [root], branch });
    const contextPath = "/src/platform/context.ts";
    const { setContext } = await import(/* @vite-ignore */ contextPath);
    setContext("vcsAvailable", true);
  });
  await terminal
    .getByRole("tabpanel")
    .locator(".xterm")
    .click({ button: "right", position: { x: 25, y: 50 } });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await expect(menu.getByRole("menuitem", { name: /^New Terminal Tab.*⌘T$/ })).toBeVisible();

  await page.keyboard.press("Meta+t");

  await expect(menu).toBeHidden();
  await expect(tabs).toHaveCount(2);
  await expect(page.getByRole("dialog", { name: "Update Project", exact: true })).toHaveCount(0);
  expect(await ipcCalls(page, "vcs_project_update_plan")).toEqual([]);
  expect(await ipcCalls(page, "vcs_remote")).toEqual([]);
});

for (const { width, split } of [{ width: 220 }, { width: 280 }, { width: 520 }, { width: 520, split: true }]) {
  test(`terminal search fits a ${width}px ${split ? "split" : "panel"} and its buttons work from the keyboard`, async ({
    workbench: page,
  }) => {
    await page.evaluate(async (width) => {
      const path = "/src/workbench/toolwindows/store.ts";
      const layout = await import(path);
      layout.moveToolWindow("terminal", "right");
      layout.setToolWindowSize("right", width);
      layout.showToolWindow("terminal", true);
    }, width);
    const terminal = page.getByRole("region", { name: "Terminal", exact: true });
    await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
    if (split) {
      await page.evaluate(async () => {
        const path = "/src/platform/actions.ts";
        const { executeAction } = await import(path);
        await executeAction("terminal.splitRight");
      });
      await expect(terminal.getByRole("tablist", { name: "Terminal sessions" })).toHaveCount(2);
      await expect(terminal.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
    }
    await page.evaluate(async () => {
      const path = "/src/features/terminal/runtime.ts";
      const { activeSession } = await import(path);
      await new Promise<void>((resolve) => activeSession().term.write("\r\nalpha ALPHA alpha\r\n", resolve));
    });
    await page.keyboard.press("Meta+f");
    const search = terminal.getByRole("search", { name: "Find in terminal" });
    const input = search.getByRole("textbox", { name: "Find in terminal" });
    await input.fill("alpha");
    const count = search.locator("[aria-live=polite]");
    await expect(count).toHaveText(/\d+\/3/);
    await expect(count).toHaveCSS("font-size", "13px");
    const match = await count.textContent();
    // The incremental search can report after the first Enter; retry until Enter moves on.
    await expect(async () => {
      await input.press("Enter");
      await expect(count).not.toHaveText(match!, { timeout: 1000 });
    }).toPass();
    if (process.env.OPENIDEA_TERMINAL_SHOTS)
      await terminal.screenshot({
        path: `${process.env.OPENIDEA_TERMINAL_SHOTS}/terminal-${width}${split ? "-split" : ""}.png`,
      });

    const bounds = (await search.boundingBox())!;
    for (const control of await search.locator("input, button, [aria-live]").all()) {
      const rect = (await control.boundingBox())!;
      expect(rect.x).toBeGreaterThanOrEqual(bounds.x);
      expect(rect.x + rect.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
    }
    const matchCase = search.getByRole("button", { name: "Match Case", exact: true });
    const inputBox = (await input.boundingBox())!;
    if (width <= 280 || split) {
      expect(inputBox.width).toBeGreaterThan(bounds.width * 0.62);
      expect((await matchCase.boundingBox())!.y).toBeGreaterThan(inputBox.y + inputBox.height);
    } else {
      expect(inputBox.width).toBeGreaterThan(80);
    }
    const countBox = (await count.boundingBox())!;
    const previousBox = (await search.getByRole("button", { name: "Previous Occurrence", exact: true }).boundingBox())!;
    expect(previousBox.x - countBox.x - countBox.width).toBeLessThanOrEqual(4);
    expect(countBox.y + countBox.height / 2).toBeCloseTo(previousBox.y + previousBox.height / 2, 0);

    await matchCase.focus();
    await page.keyboard.press("Enter");
    await expect(matchCase).toHaveAttribute("aria-pressed", "true");
    await expect(search.locator("[aria-live=polite]")).toHaveText(/\d+\/2/);
    await input.fill("missing");
    await expect(search.locator("[aria-live=polite]")).toHaveText("0 results");
    await expect(search.getByRole("button", { name: "Next Occurrence", exact: true })).toBeDisabled();
    await search.getByRole("button", { name: "Close", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(search).toBeHidden();
    await expect(terminal.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  });
}

test("Copy Working Directory copies the session cwd and is disabled without one", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    const layout = await import(path);
    layout.showToolWindow("terminal", true);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  const output = terminal.getByRole("tabpanel").locator(".xterm");
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  const cwd = await page.evaluate(async () => {
    const path = "/src/features/terminal/runtime.ts";
    const { activeSession } = await import(path);
    return activeSession().state.cwd;
  });
  expect(cwd).not.toBe("");
  await page.evaluate(() => {
    const writes: string[] = [];
    (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites = writes;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void writes.push(text) },
    });
  });
  await output.click({ button: "right", position: { x: 25, y: 50 } });
  const menu = page.getByRole("menu", { name: "Context menu" });
  const copyCwd = menu.getByRole("menuitem", { name: "Copy Working Directory" });
  await expect(copyCwd).toBeEnabled();
  await copyCwd.click();
  await expect(menu).toBeHidden();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __clipboardWrites: string[] }).__clipboardWrites))
    .toEqual([cwd]);

  await page.evaluate(async () => {
    const path = "/src/features/terminal/runtime.ts";
    const { activeSession } = await import(path);
    activeSession().state.cwd = "";
  });
  await output.click({ button: "right", position: { x: 25, y: 50 } });
  await expect(menu.getByRole("menuitem", { name: "Copy Working Directory" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});

test("Paste on right click pastes on a plain right-click and keeps the menu on Shift+right-click", async ({
  workbench: page,
}) => {
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await page.evaluate(async () => {
    const layout = await import("/src/workbench/toolwindows/store.ts" as string);
    layout.showToolWindow("terminal", true);
  });
  const output = terminal.getByRole("tabpanel").locator(".xterm");
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await page.evaluate(async () => {
    const { useProject } = await import("/src/platform/project.ts" as string);
    const settings = useProject.getState().settings ?? {};
    useProject.setState({
      settings: { ...settings, terminal: { ...settings.terminal, rightClickPaste: true } },
    });
    const { activeSession } = await import("/src/features/terminal/store.ts" as string);
    const session = activeSession();
    const w = window as unknown as { __pastes: number };
    w.__pastes = 0;
    session.pasteClipboard = () => {
      w.__pastes += 1;
      return Promise.resolve();
    };
  });
  const menu = page.getByRole("menu", { name: "Context menu" });
  await output.click({ button: "right", position: { x: 25, y: 50 } });
  await expect.poll(() => page.evaluate(() => (window as unknown as { __pastes: number }).__pastes)).toBe(1);
  await expect(menu).toBeHidden();
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await output.click({ button: "right", modifiers: ["Shift"], position: { x: 25, y: 50 } });
  await expect(menu.getByRole("menuitem", { name: /^Paste(?! from History)/ })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __pastes: number }).__pastes)).toBe(1);
});

test("wide terminal search leaves the grid in place and avoids covering the active match", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    const layout = await import(path);
    layout.setToolWindowSize("bottom", 280);
    layout.showToolWindow("terminal", true);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  const panel = terminal.getByRole("tabpanel");
  const before = (await panel.boundingBox())!;
  await page.evaluate(async () => {
    const path = "/src/features/terminal/runtime.ts";
    const { activeSession } = await import(path);
    const { term } = activeSession();
    await new Promise<void>((resolve) =>
      term.write(`\x1b[2J\x1b[1;${term.cols - 16}Hright-edge\x1b[1;2Hleft-side\x1b[6;1H`, resolve),
    );
  });

  await page.keyboard.press("Meta+f");
  const search = terminal.getByRole("search", { name: "Find in terminal" });
  const input = search.getByRole("textbox", { name: "Find in terminal" });
  await expect(input).toBeFocused();
  expect(await panel.boundingBox()).toEqual(before);
  const top = (await search.boundingBox())!;
  expect(top.y).toBeCloseTo(before.y, 0);
  expect(top.x + top.width).toBeCloseTo(before.x + before.width, 0);
  expect(top.width).toBeLessThan(420);

  await input.fill("right-edge");
  await expect(search.locator("[aria-live=polite]")).toHaveText("1/1");
  await expect
    .poll(async () => {
      const box = (await search.boundingBox())!;
      return box.y + box.height;
    })
    .toBeCloseTo(before.y + before.height, 0);
  await expect(input).toBeFocused();
  expect(await panel.boundingBox()).toEqual(before);

  await input.fill("left-side");
  await expect(search.locator("[aria-live=polite]")).toHaveText("1/1");
  await expect.poll(async () => (await search.boundingBox())!.y).toBeCloseTo(before.y, 0);

  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    const { setToolWindowSize } = await import(path);
    setToolWindowSize("bottom", 130);
  });
  await expect
    .poll(async () => {
      const box = (await search.boundingBox())!;
      return box.y + box.height - (await panel.boundingBox())!.y;
    })
    .toBeCloseTo(0, 0);
  await expect(input).toHaveValue("left-side");
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
});

test("terminal ⌘F highlights active/inactive search matches and seeds with a new selection", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    const layout = await import(path);
    layout.showToolWindow("terminal", true);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();

  await page.evaluate(async () => {
    const path = "/src/features/terminal/runtime.ts";
    const { activeSession } = await import(path);
    const s = activeSession()!;
    s.term.reset();
    await new Promise<void>((resolve) => s.term.write("needle other needle\r\nneedle gamma gamma\r\n", resolve));
    s.term.select(0, 0, 6);
  });

  // Pressing ⌘F seeds the Find bar with "needle" and highlights all 3 matches + 1 active top-layer match.
  await page.keyboard.press("Meta+f");
  const search = terminal.getByRole("search", { name: "Find in terminal" });
  const input = search.getByRole("textbox", { name: "Find in terminal" });
  await expect(input).toHaveValue("needle");
  await expect(search.locator("[aria-live=polite]")).toHaveText(/\d+\/3/);
  await expect(terminal.locator(".xterm-find-active-result-decoration")).toHaveCount(1);
  await expect(terminal.locator(".xterm-rows .xterm-decoration-top")).not.toHaveCount(0);
  if (process.env.OPENIDEA_TERMINAL_SHOTS)
    await terminal.screenshot({ path: `${process.env.OPENIDEA_TERMINAL_SHOTS}/terminal-search-matches.png` });

  // Selecting a new word ("gamma") while Find is open and pressing ⌘F seeds the Find bar with it.
  await page.evaluate(async () => {
    const path = "/src/features/terminal/runtime.ts";
    const { activeSession } = await import(path);
    activeSession()!.term.select(7, 1, 5);
  });
  await page.keyboard.press("Meta+f");
  await expect(input).toHaveValue("gamma");
  await expect(search.locator("[aria-live=polite]")).toHaveText(/\d+\/2/);
});

test("terminal shows URLs in the link colour with an underline without hovering, in light and dark themes", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const path = "/src/workbench/toolwindows/store.ts";
    const layout = await import(path);
    layout.showToolWindow("terminal", true);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await page.evaluate(async () => {
    const path = "/src/features/terminal/runtime.ts";
    const { activeSession } = await import(path);
    const s = activeSession()!;
    s.term.reset();
    await new Promise<void>((resolve) =>
      s.term.write(
        "  ➜  Local:   http://localhost:5173/\r\n文档 https://example.com/docs 和 https://example.org/a\r\nno link\r\n",
        resolve,
      ),
    );
  });
  const links = terminal.locator(".openidea-terminal-link");
  await expect(links).toHaveCount(3);

  for (const theme of ["light", "dark"]) {
    const link = await page.evaluate(async (theme) => {
      const path = "/src/workbench/theme.ts";
      const { setTheme } = await import(path);
      await setTheme(theme);
      const probe = document.createElement("span");
      probe.style.color = "var(--link)";
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    }, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    // The underline and the recoloured text both follow the theme's `--link`.
    await expect(links.first()).toHaveCSS("border-bottom-color", link);
    await expect(terminal.locator(".xterm-rows span", { hasText: /^h$/ }).first()).toHaveCSS("color", link);
    if (process.env.OPENIDEA_TERMINAL_SHOTS)
      await terminal.screenshot({ path: `${process.env.OPENIDEA_TERMINAL_SHOTS}/terminal-links-${theme}.png` });
  }
});

test("terminal composition follows a drawn caret inside the session", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const layout = "/src/workbench/toolwindows/store.ts";
    (await import(layout)).showToolWindow("terminal", true);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  const textarea = terminal.locator(".xterm-helper-textarea");
  await expect(textarea).toBeFocused();
  await page.evaluate(async () => {
    const module = "/src/features/terminal/runtime.ts";
    const { term } = (await import(module)).activeSession();
    term.reset();
    // Hide the hardware cursor, draw a reverse-video cell at column five, then park at the right edge.
    await new Promise<void>((done) => term.write("\x1b[?25l\x1b[1;5H\x1b[7mX\x1b[0m\x1b[1;999H", done));
  });
  const caret = terminal.locator(".xterm-rows .xterm-bg-257", { hasText: "X" });
  await expect(caret).toBeVisible();
  await expect
    .poll(async () => {
      const [input, drawn] = await Promise.all([textarea.boundingBox(), caret.boundingBox()]);
      return input && drawn && Math.abs(input.x - drawn.x) <= 1 && Math.abs(input.y - drawn.y) <= 1;
    })
    .toBe(true);
});

test("dragging terminal tabs into editor strips and split edges preserves live sessions and scrollback", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const handlers = window.__ipc.handlers;
    let id = 0;
    const killed: number[] = [];
    (window as unknown as { __killedPtys: number[] }).__killedPtys = killed;
    handlers.term_default_shell = () => "/bin/zsh";
    handlers.term_available_shells = () => ["/bin/zsh"];
    handlers.term_spawn = () => ({ id: ++id, title: "zsh", pid: id });
    handlers.term_resize = () => null;
    handlers.term_write = () => null;
    handlers.term_is_busy = () => false;
    handlers.term_kill = (args: unknown) => {
      killed.push((args as { id: number }).id);
      return null;
    };

    const contributions = "/src/workbench/contributions.ts";
    const editor = (await import(contributions)).editorService();
    await editor.openFile("/dev/acme-api/App.tsx", { focus: false });
    await editor.openFile("/dev/acme-api/README.md", { focus: false });
    const store = "/src/workbench/toolwindows/store.ts";
    const layout = await import(store);
    layout.setToolWindowSize("bottom", 240);
    layout.showToolWindow("terminal", true);
  });

  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();

  // Open a second terminal tab and write distinct output into both sessions.
  await terminal.getByRole("button", { name: "New Tab", exact: true }).click();
  const termStrip = terminal.getByRole("tablist", { name: "Terminal sessions" });
  await expect(termStrip.getByRole("tab")).toHaveCount(2);

  await page.evaluate(async () => {
    const store = "/src/features/terminal/store.ts";
    const rt = await import(store);
    const [first, second] = rt.useTerminals.getState().tabs;
    const s1 = rt.getSession(first!.session)!;
    const s2 = rt.getSession(second!.session)!;
    await new Promise<void>((done) => s1.term.write("ALPHA-SESSION-OUTPUT\r\n", done));
    await new Promise<void>((done) => s2.term.write("BETA-TEST-RUNNER\r\n", done));
  });

  // 1) Drag "Local" into the editor tab strip between App.tsx and README.md.
  const localTab = termStrip.getByRole("tab").nth(0);
  const readmeTab = page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab", { name: "README.md" });
  const from1 = (await localTab.boundingBox())!;
  const to1 = (await readmeTab.boundingBox())!;
  await page.mouse.move(from1.x + from1.width / 2, from1.y + from1.height / 2);
  await page.mouse.down();
  await page.mouse.move(to1.x + 6, to1.y + to1.height / 2, { steps: 8 });
  if (process.env.OPENIDEA_TERMINAL_SHOTS)
    await page.screenshot({
      path: `${process.env.OPENIDEA_TERMINAL_SHOTS}/after-strip-hover.png`,
      animations: "disabled",
    });
  await page.mouse.up();

  const editorLists = page.getByRole("tablist", { name: "Editor tabs" });
  await expect(editorLists.first().getByRole("tab")).toHaveText(["App.tsx", "Local", "README.md"]);
  await expect(termStrip.getByRole("tab")).toHaveCount(1);

  const editorArea = page.locator("[data-pane-id]");
  await expect(editorArea.locator(".xterm-rows")).toContainText("ALPHA-SESSION-OUTPUT");
  await expect(editorArea.locator(".xterm-helper-textarea")).toBeFocused();

  // 2) Drag the remaining "Local (2)" onto the right edge of the editor pane to split it, hiding the empty tool window.
  const local2Tab = termStrip.getByRole("tab", { name: "Local (2)", exact: true });
  const paneBox = (await editorArea.first().locator('[role="tabpanel"]').boundingBox())!;
  const from2 = (await local2Tab.boundingBox())!;
  await page.mouse.move(from2.x + from2.width / 2, from2.y + from2.height / 2);
  await page.mouse.down();
  await page.mouse.move(paneBox.x + paneBox.width - 20, paneBox.y + paneBox.height / 2, { steps: 8 });
  if (process.env.OPENIDEA_TERMINAL_SHOTS)
    await page.screenshot({
      path: `${process.env.OPENIDEA_TERMINAL_SHOTS}/after-split-hover.png`,
      animations: "disabled",
    });
  await page.mouse.up();

  await expect(terminal).toBeHidden();
  await expect(editorArea).toHaveCount(2);
  await expect(editorArea.nth(1).locator(".xterm-rows")).toContainText("BETA-TEST-RUNNER");
  await expect(editorArea.nth(1).locator(".xterm-helper-textarea")).toBeFocused();

  // 3) Resize the editor split divider and confirm both panes and the live PTY survive.
  const widthBefore = (await editorArea.nth(1).boundingBox())!.width;
  const divider = page.locator("[data-editor-area]").getByRole("separator");
  const divBox = (await divider.boundingBox())!;
  await page.mouse.move(divBox.x + divBox.width / 2, divBox.y + divBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(divBox.x - 100, divBox.y + divBox.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await editorArea.nth(1).boundingBox())!.width).toBeGreaterThan(widthBefore + 50);
  await expect(editorArea.nth(1).locator(".xterm-rows")).toContainText("BETA-TEST-RUNNER");
  if (process.env.OPENIDEA_TERMINAL_SHOTS)
    await page.screenshot({
      path: `${process.env.OPENIDEA_TERMINAL_SHOTS}/after-final.png`,
      animations: "disabled",
    });
  expect(await page.evaluate(() => (window as unknown as { __killedPtys: number[] }).__killedPtys)).toEqual([]);
});

test("editor terminal tabs move and drag back to the Terminal stripe, tab strip, and split edges", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const handlers = window.__ipc.handlers;
    let id = 0;
    const killed: number[] = [];
    (window as unknown as { __killedPtys: number[] }).__killedPtys = killed;
    handlers.term_default_shell = () => "/bin/zsh";
    handlers.term_available_shells = () => ["/bin/zsh"];
    handlers.term_spawn = () => ({ id: ++id, title: "zsh", pid: id });
    handlers.term_resize = () => null;
    handlers.term_write = () => null;
    handlers.term_is_busy = () => true;
    handlers.term_kill = (args: unknown) => {
      killed.push((args as { id: number }).id);
      return null;
    };

    const contributions = "/src/workbench/contributions.ts";
    const editor = (await import(contributions)).editorService();
    await editor.openFile("/dev/acme-api/App.tsx", { focus: false });
    await editor.openFile("/dev/acme-api/README.md", { focus: false });
    const store = "/src/workbench/toolwindows/store.ts";
    const layout = await import(store);
    layout.setToolWindowSize("bottom", 240);
    layout.showToolWindow("terminal", true);
  });

  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await terminal.getByRole("button", { name: "New Tab", exact: true }).click();
  const termStrip = terminal.getByRole("tablist", { name: "Terminal sessions" });
  await expect(termStrip.getByRole("tab")).toHaveCount(2);

  await page.evaluate(async () => {
    const store = "/src/features/terminal/store.ts";
    const rt = await import(store);
    const [first, second] = rt.useTerminals.getState().tabs;
    await new Promise<void>((done) => rt.getSession(first!.session)!.term.write("ALPHA-SESSION-OUTPUT\r\n", done));
    await new Promise<void>((done) => rt.getSession(second!.session)!.term.write("BETA-TEST-RUNNER\r\n", done));
    const actions = "/src/platform/actions.ts";
    const { executeAction } = await import(actions);
    await executeAction("terminal.moveToEditor", first!.id);
    await executeAction("terminal.moveToEditor", second!.id);
  });

  await expect(terminal).toBeHidden();
  const editorTabs = page.getByRole("tablist", { name: "Editor tabs" });
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx", "README.md", "Local", "Local (2)"]);

  // 1) Drag "Local" from the editor onto the Terminal stripe button while Terminal is hidden.
  const editorLocal = editorTabs.getByRole("tab", { name: "Local", exact: true });
  const stripeBtn = page.locator('[data-stripe-button="terminal"]');
  const from1 = (await editorLocal.boundingBox())!;
  const to1 = (await stripeBtn.boundingBox())!;
  await page.mouse.move(from1.x + from1.width / 2, from1.y + from1.height / 2);
  await page.mouse.down();
  await page.mouse.move(to1.x + to1.width / 2, to1.y + to1.height / 2, { steps: 8 });
  await page.mouse.up();

  await expect(terminal).toBeVisible();
  await expect(termStrip.getByRole("tab").nth(0)).toBeVisible();
  await expect(terminal.locator(".xterm-rows")).toContainText("ALPHA-SESSION-OUTPUT");
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();

  // 2) Drag "Local (2)" from the editor onto the right edge of the Terminal pane to create a split.
  const editorLocal2 = editorTabs.getByRole("tab", { name: "Local (2)", exact: true });
  const termPanelBox = (await terminal.getByRole("tabpanel").boundingBox())!;
  const from2 = (await editorLocal2.boundingBox())!;
  await page.mouse.move(from2.x + from2.width / 2, from2.y + from2.height / 2);
  await page.mouse.down();
  await page.mouse.move(termPanelBox.x + termPanelBox.width - 20, termPanelBox.y + termPanelBox.height / 2, {
    steps: 8,
  });
  await page.mouse.up();

  const termStrips = terminal.getByRole("tablist", { name: "Terminal sessions" });
  await expect(termStrips).toHaveCount(2);
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx", "README.md"]);
  await expect(terminal.locator(".xterm-rows").nth(1)).toContainText("BETA-TEST-RUNNER");

  // 3) Context menu round-trip: Move to Editor -> editor tab context menu Move to Terminal.
  await termStrips.nth(1).getByRole("tab", { name: "Local (2)", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to Editor" }).click();
  const reopenedEditorTab = editorTabs.getByRole("tab", { name: "Local (2)", exact: true });
  await expect(reopenedEditorTab).toBeVisible();
  await reopenedEditorTab.click({ button: "right" });
  const moveBackItem = page.getByRole("menuitem", { name: "Move to Terminal" });
  await expect(moveBackItem).toBeVisible();
  await moveBackItem.click();
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx", "README.md"]);
  await expect(termStrip.getByRole("tab")).toHaveText(["Local", "Local (2)"]);
  expect(await page.evaluate(() => (window as unknown as { __killedPtys: number[] }).__killedPtys)).toEqual([]);
});

test("⌘+hover turns existing terminal files and folders into hyperlinks and routes clicks by target kind and project scope", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const handlers = window.__ipc.handlers;
    let id = 0;
    const revealed: string[][] = [];
    (window as unknown as { __revealedInFinder: string[][] }).__revealedInFinder = revealed;
    const entries: Record<string, "file" | "dir"> = {
      "/dev/acme-api/App.tsx": "file",
      "/dev/acme-api/src": "dir",
      "/tmp/outside.log": "file",
      "/tmp/outside-dir": "dir",
    };
    handlers.term_default_shell = () => "/bin/zsh";
    handlers.term_available_shells = () => ["/bin/zsh"];
    handlers.term_spawn = () => ({ id: ++id, title: "zsh", pid: id });
    handlers.term_resize = () => null;
    handlers.term_write = () => null;
    handlers.term_is_busy = () => false;
    handlers.term_kill = () => null;
    handlers.fs_entry_kind = (args) => {
      const p = String(args.path ?? "");
      if (p in entries) return entries[p];
      throw { kind: "notFound", message: `No such entry: ${p}` };
    };
    handlers.fs_read_dir = (args) => {
      if (args.path === "/dev/acme-api/src") {
        return [{ name: "main.ts", path: "/dev/acme-api/src/main.ts", kind: "file", ignored: false }];
      }
      return [];
    };
    handlers.find_files = () => [];
    handlers["plugin:opener|reveal_item_in_dir"] = (args) => {
      revealed.push(args.paths as string[]);
      return null;
    };

    const store = "/src/workbench/toolwindows/store.ts";
    const layout = await import(store);
    layout.hideToolWindow("project");
    layout.setToolWindowSize("bottom", 240);
    layout.showToolWindow("terminal", true);
  });

  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();

  // Row 0 has all 6 cases: in-project file, non-existent file, in-project dir, non-existent dir,
  // out-of-project file, out-of-project dir, and non-existent out-of-project dir.
  const line = "App.tsx  missing.ts  src  no_dir/  /tmp/outside.log  /tmp/outside-dir  /tmp/nope";
  await page.evaluate(async (text) => {
    const store = "/src/features/terminal/store.ts";
    const rt = await import(store);
    const s = rt.getSession(rt.useTerminals.getState().tabs[0]!.session)!;
    s.term.reset();
    await new Promise<void>((done) => s.term.write(`${text}\r\n`, done));
  }, line);

  const screen = terminal.locator(".xterm-screen");
  const pointFor = async (token: string) => {
    const startCol = line.indexOf(token);
    const box = (await screen.boundingBox())!;
    const dims = await page.evaluate(async () => {
      const store = "/src/features/terminal/store.ts";
      const rt = await import(store);
      const { term } = rt.getSession(rt.useTerminals.getState().tabs[0]!.session)!;
      return { cols: term.cols, rows: term.rows };
    });
    return {
      x: box.x + ((startCol + Math.min(2, token.length / 2)) / dims.cols) * box.width,
      y: box.y + (0.5 / dims.rows) * box.height,
    };
  };

  const pathLink = terminal.locator(".openidea-terminal-path-link");
  const editorTabs = page.getByRole("tablist", { name: "Editor tabs" });

  // 1) Hover & click `App.tsx` WITHOUT ⌘: no link decoration and no editor tab opens.
  const appPt = await pointFor("App.tsx");
  await page.mouse.move(appPt.x, appPt.y);
  await expect(pathLink).toHaveCount(0);
  await page.mouse.click(appPt.x, appPt.y);
  await expect(editorTabs).toHaveCount(0);

  // 2) Press ⌘ while already hovering `App.tsx`: becomes a hyperlink; ⌘+click opens `App.tsx` in editor!
  await page.keyboard.down("Meta");
  await expect(pathLink).toHaveCount(1);
  if (process.env.OPENIDEA_TERMINAL_SHOTS)
    await page.screenshot({
      path: `${process.env.OPENIDEA_TERMINAL_SHOTS}/pr3-hover-file.png`,
      animations: "disabled",
    });
  await page.mouse.click(appPt.x, appPt.y);
  await page.keyboard.up("Meta");
  await expect(editorTabs.getByRole("tab", { name: "App.tsx", selected: true })).toBeVisible();

  // 3) Non-existent targets (`missing.ts`, `no_dir/`, `/tmp/nope`) do NOT turn into links on ⌘+hover or ⌘+click.
  for (const absent of ["missing.ts", "no_dir/", "/tmp/nope"]) {
    const pt = await pointFor(absent);
    await page.keyboard.down("Meta");
    await page.mouse.move(pt.x, pt.y);
    await expect(pathLink).toHaveCount(0);
    await page.mouse.click(pt.x, pt.y);
    await page.keyboard.up("Meta");
  }
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx"]);

  // 4) Out-of-project existing file (`/tmp/outside.log`) opens in an editor tab of the current window.
  const outFilePt = await pointFor("/tmp/outside.log");
  await page.keyboard.down("Meta");
  await page.mouse.move(outFilePt.x, outFilePt.y);
  await expect(pathLink).toHaveCount(1);
  await page.mouse.click(outFilePt.x, outFilePt.y);
  await page.keyboard.up("Meta");
  await expect(editorTabs.getByRole("tab", { name: "outside.log", selected: true })).toBeVisible();

  // 5) In-project folder (`src`) opens the Project tool window on the left, expands `src`, and selects it.
  const projectRegion = page.getByRole("region", { name: "Project", exact: true });
  await expect(projectRegion).toBeHidden();
  const srcPt = await pointFor("src");
  await page.keyboard.down("Meta");
  await page.mouse.move(srcPt.x, srcPt.y);
  await expect(pathLink).toHaveCount(1);
  if (process.env.OPENIDEA_TERMINAL_SHOTS)
    await page.screenshot({
      path: `${process.env.OPENIDEA_TERMINAL_SHOTS}/pr3-hover-folder.png`,
      animations: "disabled",
    });
  await page.mouse.click(srcPt.x, srcPt.y);
  await page.keyboard.up("Meta");
  await expect(projectRegion).toBeVisible();
  const srcItem = projectRegion.getByRole("treeitem", { name: "src", exact: true });
  await expect(srcItem).toHaveAttribute("aria-expanded", "true");
  await expect(srcItem).toHaveAttribute("aria-selected", "true");
  await expect(projectRegion.getByRole("treeitem", { name: "main.ts", exact: true })).toBeVisible();
  if (process.env.OPENIDEA_TERMINAL_SHOTS)
    await page.screenshot({
      path: `${process.env.OPENIDEA_TERMINAL_SHOTS}/pr3-opened-folder.png`,
      animations: "disabled",
    });

  // 6) Out-of-project folder (`/tmp/outside-dir`) reveals in Finder instead of changing Project selection.
  const outDirPt = await pointFor("/tmp/outside-dir");
  await page.keyboard.down("Meta");
  await page.mouse.move(outDirPt.x, outDirPt.y);
  await expect(pathLink).toHaveCount(1);
  await page.mouse.click(outDirPt.x, outDirPt.y);
  await page.keyboard.up("Meta");
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __revealedInFinder: string[][] }).__revealedInFinder))
    .toEqual([["/tmp/outside-dir"]]);
});

test("New Terminal Tab in Editor shares ⌘T with Terminal tool window and routes by focus", async ({
  workbench: page,
}) => {
  // 1) Assign ⌘T to New Terminal Tab in Editor in Settings › Keymap.
  //    Conflict detection should flag Update Project… and NOT New Terminal Tab (disjoint keyWhen).
  await page.keyboard.press("Meta+,");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await settings.getByRole("treeitem", { name: "Keymap", exact: true }).click();
  await settings.getByRole("textbox", { name: "Search actions", exact: true }).fill("New Terminal Tab in Editor");
  const actionTree = settings.getByRole("tree", { name: "Actions" });
  const row = actionTree.getByRole("treeitem", { name: /New Terminal Tab in Editor/ });
  await row.click();
  await settings.getByRole("button", { name: "Add Keyboard Shortcut", exact: true }).click();
  const shortcutDialog = page.getByRole("dialog", {
    name: "Keyboard Shortcut: New Terminal Tab in Editor",
    exact: true,
  });
  await expect(shortcutDialog.getByRole("textbox", { name: "First stroke" })).toBeFocused();
  await page.keyboard.press("Meta+t");
  const conflicts = shortcutDialog.getByRole("list", { name: "Conflicts:" });
  await expect(conflicts.getByText("Update Project…", { exact: true })).toBeVisible();
  await expect(conflicts.getByText("New Terminal Tab", { exact: true })).toHaveCount(0);
  await shortcutDialog.getByRole("button", { name: "OK", exact: true }).click();
  const warning = page.getByRole("dialog", { name: "Warning", exact: true });
  await warning.getByRole("button", { name: "Remove", exact: true }).click();
  await settings.getByRole("button", { name: "OK", exact: true }).click();
  await expect(settings).toBeHidden();

  // Open a file, the Terminal tool window, and the Agents tool window.
  await page.evaluate(async () => {
    const contributions = "/src/workbench/contributions.ts";
    const editor = (await import(contributions)).editorService();
    await editor.openFile("/dev/acme-api/App.tsx", { focus: false });
    const store = "/src/workbench/toolwindows/store.ts";
    const layout = await import(store);
    layout.setToolWindowSize("bottom", 220);
    layout.showToolWindow("agents", false);
    layout.showToolWindow("terminal", true);
  });

  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  const termStrip = terminal.getByRole("tablist", { name: "Terminal sessions" });
  const editorArea = page.locator("[data-editor-area]");
  const editorTabs = page.getByRole("tablist", { name: "Editor tabs" });

  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(termStrip.getByRole("tab")).toHaveCount(1);
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx"]);

  // 2) Focus in Terminal tool window: ⌘T opens a new tab in the Terminal tool window.
  await page.keyboard.press("Meta+t");
  await expect(termStrip.getByRole("tab")).toHaveCount(2);
  await expect(terminal.getByRole("tabpanel", { name: "Local (2)" }).locator(".xterm-helper-textarea")).toBeFocused();
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx"]);

  // 3) Focus in Terminal Find Bar: ⌘T does not accidentally open an editor terminal tab.
  await page.keyboard.press("Meta+f");
  const findInput = terminal.getByRole("textbox", { name: "Find in terminal" });
  await expect(findInput).toBeFocused();
  await page.keyboard.press("Meta+t");
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx"]);
  await page.keyboard.press("Escape");
  await expect(terminal.locator(".xterm-helper-textarea:focus")).toHaveCount(1);

  // 4) Focus in a code editor file: ⌘T opens a new terminal tab in the editor area with focus in xterm.
  await editorArea.locator(".cm-content").click();
  await expect(editorArea.locator(".cm-content")).toBeFocused();
  await page.keyboard.press("Meta+t");
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx", "Local (3)"]);
  await expect(editorArea.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  await expect(termStrip.getByRole("tab")).toHaveCount(2);

  // 5) Focus inside that editor terminal tab: ⌘T opens another terminal tab in the editor area.
  await page.keyboard.press("Meta+t");
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx", "Local (3)", "Local (4)"]);
  await expect(editorArea.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  await expect(termStrip.getByRole("tab")).toHaveCount(2);

  // 6) Focus in another tool window (Agents): ⌘T opens a new terminal tab in the editor area.
  const agents = page.getByRole("region", { name: "Agents", exact: true });
  await expect(agents).toBeVisible();
  await agents.click({ position: { x: 24, y: 24 } });
  await expect(agents).toBeFocused();
  await page.keyboard.press("Meta+t");
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx", "Local (3)", "Local (4)", "Local (5)"]);
  await expect(editorArea.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  await expect(termStrip.getByRole("tab")).toHaveCount(2);

  // 7) Popup open (Find Action): ⌘T does not spawn a terminal behind the popup.
  await page.keyboard.press("Meta+Shift+a");
  const popup = page.getByRole("dialog", { name: "Search Everywhere" });
  await expect(popup).toBeVisible();
  await page.keyboard.press("Meta+t");
  await expect(editorTabs.getByRole("tab")).toHaveText(["App.tsx", "Local (3)", "Local (4)", "Local (5)"]);
  await page.keyboard.press("Escape");
});

test("Select Next / Previous Tab cycle the terminal's session tabs and keep focus in the shell", async ({
  workbench: page,
}) => {
  await page.evaluate(async () => {
    const store = "/src/workbench/toolwindows/store.ts";
    const layout = await import(store);
    layout.setToolWindowSize("bottom", 220);
    layout.showToolWindow("terminal", true);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  const termStrip = terminal.getByRole("tablist", { name: "Terminal sessions" });
  await expect(terminal.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.press("Meta+t");
  await expect(termStrip.getByRole("tab")).toHaveCount(2);
  const focusedIn = (name: string) =>
    expect(terminal.getByRole("tabpanel", { name }).locator(".xterm-helper-textarea")).toBeFocused();
  await focusedIn("Local (2)");

  // ⌃→ / ⌃← (IntelliJ macOS) wrap around the session tabs.
  await page.keyboard.press("Control+ArrowRight");
  await expect(termStrip.getByRole("tab").nth(0)).toHaveAttribute("aria-selected", "true");
  await focusedIn("Local");
  await page.keyboard.press("Control+ArrowLeft");
  await expect(termStrip.getByRole("tab").nth(1)).toHaveAttribute("aria-selected", "true");
  await focusedIn("Local (2)");
  await page.keyboard.press("Meta+Shift+BracketRight");
  await expect(termStrip.getByRole("tab").nth(0)).toHaveAttribute("aria-selected", "true");
});

test("resizing the terminal keeps a single scrollbar for scrollback", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const layout = await import("/src/workbench/toolwindows/store.ts" as string);
    layout.moveToolWindow("terminal", "bottom");
    layout.setToolWindowSize("bottom", 220);
    layout.showToolWindow("terminal", true);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal.locator(".xterm-screen")).toBeVisible();
  await page.evaluate(async () => {
    const { activeSession } = await import("/src/features/terminal/runtime.ts" as string);
    await new Promise<void>((resolve) => activeSession().term.write("scrollback\r\n".repeat(120), resolve));
  });
  const viewport = terminal.locator(".xterm-viewport");
  for (const height of [360, 220]) {
    await page.evaluate(async (height) => {
      const layout = await import("/src/workbench/toolwindows/store.ts" as string);
      layout.setToolWindowSize("bottom", height);
    }, height);
    await expect(viewport).toHaveCSS("overflow-y", "hidden", { timeout: 5000 });
    await expect(terminal.locator(".xterm-scrollbar.xterm-vertical .xterm-slider")).toBeVisible();
  }
  await terminal.locator(".xterm-screen").hover();
  await page.mouse.wheel(0, -300);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { activeSession } = await import("/src/features/terminal/runtime.ts" as string);
        const buffer = activeSession().term.buffer.active;
        return buffer.viewportY < buffer.baseY;
      }),
    )
    .toBe(true);
});

test("terminal scrollbar slider matches the IDE scrollbar width and tokens", async ({ workbench: page }) => {
  await page.evaluate(async () => {
    const layout = await import("/src/workbench/toolwindows/store.ts" as string);
    layout.moveToolWindow("terminal", "bottom");
    layout.setToolWindowSize("bottom", 220);
    layout.showToolWindow("terminal", true);
  });
  const terminal = page.getByRole("region", { name: "Terminal", exact: true });
  await expect(terminal.locator(".xterm-screen")).toBeVisible();
  await page.evaluate(async () => {
    const { activeSession } = await import("/src/features/terminal/runtime.ts" as string);
    await new Promise<void>((resolve) => activeSession().term.write("scrollback\r\n".repeat(120), resolve));
  });
  const slider = terminal.locator(".xterm-scrollbar.xterm-vertical .xterm-slider");
  await expect(slider).toBeVisible();

  const expected = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.color = "var(--scrollbar-thumb)";
    probe.style.backgroundColor = "var(--scrollbar-thumb-hover)";
    document.body.append(probe);
    const cs = getComputedStyle(probe);
    const result = { thumb: cs.color, thumbHover: cs.backgroundColor };
    probe.remove();
    return result;
  });

  // 10px track with a 2px transparent border clipped to content-box → 6px visible pill, matching global.css.
  await expect(slider).toHaveCSS("width", "10px");
  await expect(slider).toHaveCSS("border-left-width", "2px");
  await expect(slider).toHaveCSS("border-right-width", "2px");
  await expect(slider).toHaveCSS("background-clip", "content-box");
  await expect(slider).toHaveCSS("background-color", expected.thumb);

  // Reveal xterm's auto-hiding scrollbar before hovering the slider (it fades to pointer-events: none when idle).
  await terminal.locator(".xterm-screen").hover();
  await expect(terminal.locator(".xterm-scrollbar.xterm-vertical")).toHaveClass(/xterm-visible/);
  await slider.hover();
  await expect(slider).toHaveCSS("background-clip", "content-box");
  await expect(slider).toHaveCSS("background-color", expected.thumbHover);

  const box = await slider.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  try {
    await expect(slider).toHaveClass(/xterm-active/);
    await expect(slider).toHaveCSS("background-clip", "content-box");
    await expect(slider).toHaveCSS("background-color", expected.thumbHover);
  } finally {
    await page.mouse.up();
  }
});
