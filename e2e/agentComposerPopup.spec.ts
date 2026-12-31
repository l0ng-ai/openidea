import type { Locator, Page } from "@playwright/test";
import type { EditorView } from "@codemirror/view";
import type { AgentMemoryCatalog, AgentTask } from "../src/bindings";
import { expect, test } from "./fixtures";

const task: AgentTask = {
  id: "composer-popup",
  title: "Composer popup task",
  provider: "codex",
  status: "ready",
  isolation: "local",
  model: null,
  cwd: "/dev/acme-api",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: [],
  commands: [
    {
      name: "skills",
      description: "Manage skills for enhanced capabilities",
      hint: "[list|info|reload|add|remove]",
      source: "command",
      choices: [
        { name: "list", description: "List all available skills" },
        { name: "info", description: "Show details for a skill" },
        { name: "reload", description: "Reload skills from disk" },
        { name: "add", description: "Install a skill file, directory or HTTPS URL" },
        { name: "remove", description: "Remove a personal or project skill" },
      ],
    },
    {
      name: "review",
      description: "Run code review agent to analyze changes",
      hint: "additional instructions",
      source: "command",
    },
    {
      name: "triage",
      description: "One pass over open issues and PRs",
      hint: null,
      source: "skill",
    },
  ],
  usage: null,
  queue: [],
};

async function openTask(page: Page, delayFiles = false, home = false) {
  await page.evaluate(
    async ({ task, delayFiles, home }) => {
      // Load the workbench modules in Vite's browser realm, not the Playwright runner.
      const storePath = "/src/features/agents/store.ts";
      const ipcPath = "/src/platform/ipc.ts";
      const store = await import(storePath);
      const { commands } = await import(ipcPath);
      const { promise: filesReady, resolve } = Promise.withResolvers<void>();
      if (delayFiles) window.addEventListener("test:release-composer-files", () => resolve(), { once: true });
      else resolve();
      const file = (name: string) => ({ path: `${task.cwd}/${name}`, relPath: name, score: 1, indices: [] });
      commands.agentChanges = async () => ({ status: "ok", data: [] });
      commands.findFiles = async (query: string) => {
        if (!query) await filesReady;
        return {
          status: "ok",
          data: query ? [file("a.ts")] : Array.from({ length: 12 }, (_, i) => file(`file${i}.ts`)),
        };
      };
      commands.findDirs = async () => ({ status: "ok", data: [] });
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [],
        tasks: new Map([[task.id, task]]),
        entries: new Map([[task.id, [{ type: "agent", text: "Reply" }]]]),
        composers: new Map(),
        unread: new Set(),
        docked: null,
        homeOpen: false,
        sessionLocation: "editor",
      });
      if (home) store.openHome();
      else store.openTask(task.id);
    },
    { task, delayFiles, home },
  );
  const editor = page.getByRole("textbox", { name: "Message", exact: true });
  await editor.click();
  return { editor, list: page.getByRole("listbox", { name: "Files", exact: true }) };
}

function geometry(list: Locator) {
  return list.evaluate((list) => {
    const popup = list.closest<HTMLElement>("[data-popup]")!;
    const rect = popup.getBoundingClientRect();
    // A collapsed native Range can have a zero rect in WebKit; CodeMirror owns the caret.
    const editor = document.activeElement as HTMLElement & { cmTile: { view: EditorView } };
    const view = editor.cmTile.view;
    const selection = view.state.selection.main;
    const caret = view.coordsAtPos(selection.head, selection.assoc || -1)!;
    const footer = popup.querySelector("span:last-child > kbd")!.getBoundingClientRect();
    return {
      side: rect.bottom <= caret.top ? "above" : rect.top >= caret.bottom ? "below" : "overlap",
      gap: rect.top >= caret.bottom ? rect.top - caret.bottom : caret.top - rect.bottom,
      horizontalGap: Math.abs(rect.left - caret.left),
      height: popup.offsetHeight,
      listHeight: list.clientHeight,
      inViewport: rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth,
      footerVisible: footer.height > 0 && footer.top >= rect.top && footer.bottom <= rect.bottom,
    };
  });
}

const fullList = { side: "above", listHeight: 300, inViewport: true, footerVisible: true };

test("New Agent Task opens completion directly below the caret", async ({ workbench: page }, info) => {
  const { editor, list } = await openTask(page, false, true);
  await editor.pressSequentially("First line");
  await editor.press("Shift+Enter");
  await editor.pressSequentially("Reference @a");
  await expect(list.getByText("a.ts", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("composer-completion.png"), animations: "disabled" });
  await expect.poll(() => geometry(list)).toMatchObject({ side: "below", inViewport: true, footerVisible: true });
  await expect.poll(async () => (await geometry(list)).gap).toBeLessThan(10);
  await expect.poll(async () => (await geometry(list)).horizontalGap).toBeLessThan(3);
  await expect(editor).toBeFocused();
});

test("erasing the @ filter restores the popup's fitting side and height", async ({ workbench: page }) => {
  const { editor, list } = await openTask(page);
  await editor.pressSequentially("@");
  await expect(list.getByText("file0.ts", { exact: true })).toBeVisible();
  await expect.poll(() => geometry(list)).toMatchObject(fullList);
  const initial = await geometry(list);

  await editor.pressSequentially("a");
  await expect(list.getByText("a.ts", { exact: true })).toBeVisible();
  await expect.poll(() => geometry(list)).toMatchObject({ side: "below", inViewport: true, footerVisible: true });
  const narrowed = await geometry(list);
  expect(narrowed.height).toBeLessThan(initial.height);
  await editor.press("Backspace");
  await expect(list.getByText("file0.ts", { exact: true })).toBeVisible();
  // The popup is placed again: the caret's line may differ by a fraction of a pixel.
  await expect.poll(() => geometry(list)).toEqual({ ...initial, gap: expect.closeTo(initial.gap, 0) });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText("@");
});

test("first-open @ results can grow and flip after asynchronous file search", async ({ workbench: page }) => {
  const { editor, list } = await openTask(page, true);
  for (let i = 0; i < 3; i++) await editor.press("Shift+Enter");
  await editor.press("ArrowUp");
  await editor.press("ArrowUp");
  await editor.press("ArrowUp");
  await editor.pressSequentially("@");
  await expect(list.getByRole("option").first()).toBeVisible();
  await expect.poll(() => geometry(list)).toMatchObject({ side: "below", inViewport: true, footerVisible: true });
  await expect(list.getByText("file0.ts", { exact: true })).toHaveCount(0);

  await page.evaluate(() => window.dispatchEvent(new Event("test:release-composer-files")));
  await expect(list.getByText("file0.ts", { exact: true })).toBeVisible();
  await expect.poll(() => geometry(list)).toMatchObject(fullList);
  await expect(editor).toBeFocused();
});

test("slash command arguments autocomplete subcommands, skills, and inline hints", async ({ workbench: page }) => {
  const { editor } = await openTask(page);
  const commandsList = page.getByRole("listbox", { name: "Commands", exact: true });

  await editor.pressSequentially("/skills ");
  await expect(commandsList).toBeVisible();
  await expect(commandsList.getByRole("option")).toHaveCount(5);
  await expect(commandsList.getByRole("option").nth(1)).toContainText("/skills info");
  await expect(commandsList.getByRole("option").nth(1)).toContainText("Show details for a skill");

  await editor.pressSequentially("in");
  await expect(commandsList.getByRole("option")).toHaveCount(1);
  await editor.press("Enter");
  await expect(editor).toContainText("/skills info ");

  // Choosing `info` chains into active skills.
  await expect(commandsList).toBeVisible();
  await expect(commandsList.getByRole("option")).toHaveCount(1);
  await expect(commandsList.getByRole("option").first()).toContainText("/skills info triage");
  await editor.press("Enter");
  await expect(commandsList).toBeHidden();
  await expect(editor).toHaveText("/skills info triage ");

  // Free-text hints show inline after `/command ` and vanish once typing begins.
  // Cleared key by key: the select-all shortcut depends on the host and the mocked platform.
  await editor.press("End");
  for (let i = 0; i < "/skills info triage ".length; i++) await editor.press("Backspace");
  await expect(editor).not.toContainText("/skills");
  await editor.pressSequentially("/review ");
  await expect(commandsList).toBeHidden();
  await expect(editor.locator('span[aria-hidden="true"]')).toHaveText("additional instructions");
  await editor.pressSequentially("auth");
  await expect(editor.locator('span[aria-hidden="true"]')).toHaveCount(0);
});

test("Add Context keeps each session picker next to the plus button", async ({ workbench: page }, info) => {
  await openTask(page);
  const add = page.getByRole("button", { name: "Add Context", exact: true });
  for (const [item, title] of [
    ["Memory…", "Session Memory"],
    ["Skills…", "Session Skills"],
    ["MCP Servers…", "Session MCP Servers"],
  ]) {
    await add.click();
    await page.getByRole("menuitem", { name: item, exact: true }).click();
    const popup = page.getByRole("dialog", { name: title, exact: true });
    await expect(popup).toBeVisible();
    if (item === "Memory…")
      await page.screenshot({
        path: info.outputPath("session-memory.png"),
        animations: "disabled",
      });
    const button = (await add.boundingBox())!;
    await expect
      .poll(async () => {
        const rect = (await popup.boundingBox())!;
        return Math.abs(rect.x - button.x) < 2 && Math.abs(rect.y + rect.height - button.y + 6) < 2;
      })
      .toBe(true);
    if (item === "Memory…") {
      await add.click();
      await expect(popup).toBeHidden();
      await expect(page.getByRole("menu", { name: "Add Context" })).toBeVisible();
    }
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    await expect(add).toBeFocused();
  }
});

test("/memory opens Session Memory and navigates to Settings › Agents › Rules & Memory", async ({
  workbench: page,
}) => {
  const catalog: AgentMemoryCatalog = {
    workspaceTrusted: true,
    providers: [
      {
        provider: "codex",
        label: "Codex",
        mode: "readWrite",
        origin: "workspace",
        noteCount: 2,
        rolloutCount: 4,
        approxTokens: 280,
        storagePath: "/Users/dev/.codex/memories",
        supportedModes: ["inherit", "readWrite", "readOnly", "off"],
        nativeConfigOnly: false,
        supportsReset: true,
      },
    ],
    entries: [
      {
        id: "workspace::AGENTS.md",
        title: "AGENTS.md",
        description: "Shared Rust & TypeScript architecture conventions",
        kind: "instruction",
        source: "workspace",
        alsoIn: ["claudeWorkspace"],
        path: "/dev/acme-api/AGENTS.md",
        approxTokens: 540,
        lineCount: 112,
        byteLen: 2160,
        writable: false,
        valid: true,
      },
      {
        id: "codexAuto::MEMORY.md",
        title: "MEMORY.md",
        description: "Consolidated Codex session learnings",
        kind: "autoNote",
        source: "codexAuto",
        path: "/Users/dev/.codex/memories/MEMORY.md",
        approxTokens: 180,
        lineCount: 38,
        byteLen: 720,
        writable: true,
        valid: true,
      },
    ],
  };

  await page.evaluate(async (catalogData) => {
    const memModelPath = "/src/features/agents/memoryModel.ts";
    const { useMemoryCatalog } = await import(memModelPath);
    useMemoryCatalog.setState({
      loaded: true,
      catalog: catalogData,
    });
  }, catalog);

  const { editor } = await openTask(page);
  await editor.pressSequentially("/memory");
  await editor.press("Enter");
  await expect(editor).not.toContainText("/memory");

  await expect(page.getByText("Session Memory")).toBeVisible();
  await expect(page.getByText("AGENTS.md")).toBeVisible();
  await expect(page.getByText("MEMORY.md")).toBeVisible();

  await page.getByRole("button", { name: "Memory…" }).click();
  await expect(page.getByRole("tablist", { name: "Rules and memory views" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "AGENTS.md" })).toBeVisible();
});
