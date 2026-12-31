import { expect, stubDesktop, test } from "./fixtures";

const EVIDENCE = process.env.AGENT_CHANGES_REVIEW_EVIDENCE;

test("Agent Changes review supports diff navigation, scrollbar markers, tree context menu, copy, and first-diff jump (#10708)", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1200, height: 760 });
  await stubDesktop(page);

  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const docPath = "/src/editor/core/backend.ts";
    const optsPath = "/src/features/vcs/diffOptions.ts";
    const { useAgents, openTask } = await import(/* @vite-ignore */ storePath);
    const { docBackend } = await import(/* @vite-ignore */ docPath);
    const { loadDiffOptions, saveDiffOptions } = await import(/* @vite-ignore */ optsPath);
    saveDiffOptions({ ...loadDiffOptions(), collapse: false });

    const make = (prefix: string, count: number, edits: Record<number, string> = {}) =>
      Array.from({ length: count }, (_, i) => {
        const n = i + 1;
        return edits[n] ?? `export const ${prefix}_line_${n} = ${n};`;
      }).join("\n") + "\n";

    const aPath = "/dev/acme-api/src/service.ts";
    const bPath = "/dev/acme-api/src/config.ts";
    const cPath = "/dev/acme-api/src/routes.ts";
    const aBase = make("service", 60);
    const aAfter = make("service", 60, {
      10: 'export const service_line_10 = "first-hunk";',
      42: 'export const service_line_42 = "second-hunk";',
    });
    const bBase = make("config", 70);
    const bAfter = make("config", 70, {
      50: 'export const config_line_50 = "strict-mode";',
    });
    const cBase = "";
    const cAfter = make("routes", 20);

    docBackend().files.set(aPath, aAfter);
    docBackend().files.set(bPath, bAfter);
    docBackend().files.set(cPath, cAfter);

    const changes = [
      {
        path: aPath,
        relPath: "src/service.ts",
        kind: "modified" as const,
        added: 2,
        removed: 2,
        oldPath: null,
        repo: null,
      },
      {
        path: bPath,
        relPath: "src/config.ts",
        kind: "modified" as const,
        added: 1,
        removed: 1,
        oldPath: null,
        repo: null,
      },
      {
        path: cPath,
        relPath: "src/routes.ts",
        kind: "added" as const,
        added: 20,
        removed: 0,
        oldPath: null,
        repo: null,
      },
    ];
    const task = {
      id: "review-parity-1",
      projectRoot: "/dev/acme-api",
      title: "Update service handler and config",
      provider: "claude",
      model: "claude-sonnet-4",
      status: "ready" as const,
      isolation: "local" as const,
      cwd: "/dev/acme-api",
      branch: null,
      base: "main",
      baseCommit: "1111111",
      error: null,
      createdMs: Date.now() - 1200_000,
      updatedMs: Date.now() - 60_000,
      expiredCheckpoints: null,
      config: [],
      commands: [],
      usage: null,
      queue: [],
      capabilities: {},
      resetsMs: null,
      retry: null,
      background: [],
      mcpOverrides: {},
      skillOverrides: {},
      stats: { compressions: 0 },
      interrupted: null,
      unread: false,
      recoveryWindowMins: null,
      applied: false,
      remote: null,
    };

    window.__ipc.handlers.agent_changes = () => changes;
    window.__ipc.handlers.agent_grouped_changes = () => ({ uncommitted: changes, commits: [] });
    window.__ipc.handlers.agent_recorded_changes = () => [];
    window.__ipc.handlers.agent_base_text = (args) =>
      String(args.path).endsWith("service.ts") ? aBase : String(args.path).endsWith("config.ts") ? bBase : cBase;
    window.__ipc.handlers.agent_entries = () => [
      { type: "user", text: "Update service timeout, config, and routes", attachments: [] },
      { type: "agent", text: "Updated src/service.ts, src/config.ts, and added src/routes.ts." },
    ];
    window.__ipc.handlers.fs_read_text = (args) => docBackend().files.get(String(args.path)) ?? "";
    window.__ipc.handlers.fs_probe = (args) => {
      const text = docBackend().files.get(String(args.path)) ?? "";
      return { size: text.length, binary: false, tooLarge: false };
    };

    // Record clipboard writes through desktop IPC (stubDesktop runs with isTauri() = true).
    (window as unknown as { __copied: string[] }).__copied = [];
    window.__ipc.handlers.clipboard_write_text = (args) => {
      (window as unknown as { __copied: string[] }).__copied.push(String(args.text ?? ""));
      return null;
    };

    useAgents.setState({
      loaded: true,
      tasks: new Map([[task.id, task]]),
      entries: new Map([
        [
          task.id,
          [
            { type: "user", text: "Update service timeout, config, and routes", attachments: [] },
            { type: "agent", text: "Updated src/service.ts, src/config.ts, and added src/routes.ts." },
          ],
        ],
      ]),
      changes: new Map([[task.id, changes]]),
    });
    openTask(task.id);
  });

  await page.getByRole("button", { name: "Review", exact: true }).click();
  const changesSection = page.locator('section[aria-label="Changes"]');
  await expect(changesSection).toBeVisible();
  await expect(changesSection.getByText('"first-hunk"')).toBeVisible();

  const toolbar = changesSection.getByRole("toolbar", { name: "Combined Changes Diff" });
  const prevDiff = toolbar.getByRole("button", { name: "Previous Difference" });
  const nextDiff = toolbar.getByRole("button", { name: "Next Difference" });
  await expect(prevDiff).toBeVisible();
  await expect(nextDiff).toBeVisible();

  // Viewport overview lane renders colored diff markers on the right scrollbar track.
  const overview = changesSection.locator("[data-combined-overview]");
  await expect(overview).toBeVisible();
  await expect(overview.locator('[data-overview-mark][data-kind="modified"]').first()).toBeVisible();
  await expect(overview.locator('[data-overview-mark][data-kind="inserted"]').first()).toBeVisible();

  const inScrollerView = async (text: string) => {
    const scrollerBox = await changesSection.locator("[data-combined-scroll]").boundingBox();
    const box = await changesSection.getByText(text).first().boundingBox();
    return Boolean(
      box && scrollerBox && box.y >= scrollerBox.y + 30 && box.y + box.height <= scrollerBox.y + scrollerBox.height,
    );
  };

  // Clicking config.ts in the left tree jumps directly to its first difference (line 50).
  const tree = changesSection.getByRole("tree", { name: "Changed files" });
  await tree.getByText("config.ts").click();
  await expect.poll(() => inScrollerView('"strict-mode"')).toBe(true);

  if (EVIDENCE) {
    await changesSection.screenshot({ path: `${EVIDENCE}/after-light.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.waitForTimeout(150);
    await changesSection.screenshot({ path: `${EVIDENCE}/after-dark.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // Previous Difference crosses back from config.ts to service.ts's second hunk, then first hunk.
  await prevDiff.click();
  await expect.poll(() => inScrollerView('"second-hunk"')).toBe(true);
  await prevDiff.click();
  await expect.poll(() => inScrollerView('"first-hunk"')).toBe(true);

  // Next Difference steps forward across hunks and files.
  await nextDiff.click();
  await expect.poll(() => inScrollerView('"second-hunk"')).toBe(true);
  await nextDiff.click();
  await expect.poll(() => inScrollerView('"strict-mode"')).toBe(true);

  // Clicking the green overview mark at the bottom jumps to routes.ts.
  const addedMark = overview.locator('[data-overview-mark][data-kind="inserted"]').first();
  const markBox = (await addedMark.boundingBox())!;
  await page.mouse.click(markBox.x + 2, markBox.y + Math.min(2, markBox.height / 2));
  await expect.poll(() => inScrollerView("routes_line_1")).toBe(true);

  // Right-click context menu and Cmd+C / Cmd+Shift+C copy in the Changed files tree.
  const configTreeItem = tree.getByRole("treeitem", { name: /config\.ts/ });
  await configTreeItem.click();
  await expect.poll(() => inScrollerView('"strict-mode"')).toBe(true);
  await page.keyboard.press("Meta+c");
  await page.keyboard.press("Meta+Shift+c");
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied))
    .toEqual(["config.ts", "/dev/acme-api/src/config.ts"]);

  await configTreeItem.click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: /Show Diff/ })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /Jump to Source/ })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Copy Path" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Copy File Name" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Rollback…" })).toBeVisible();

  if (EVIDENCE) {
    await changesSection.screenshot({ path: `${EVIDENCE}/after-menu-light.png`, animations: "disabled" });
  }

  await menu.getByRole("menuitem", { name: "Copy File Name" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied))
    .toEqual(["config.ts", "/dev/acme-api/src/config.ts", "config.ts"]);

  // Pressing F4 on the selected file opens it in the editor.
  await configTreeItem.focus();
  await page.keyboard.press("F4");
  await expect(page.getByRole("tab", { name: "config.ts" })).toBeVisible();

  await page.evaluate(() => {
    window.__ipc.handlers.fs_diff_texts = () => [{ kind: "changes", changes: [] }];
  });
  // Keep in a file's header folds it and leads to the next file; a held Enter answers one (#11595).
  await page.getByRole("tab", { name: /^Changes:/ }).click();
  await tree.getByRole("treeitem", { name: /service\.ts/ }).click();
  const file = (name: string) => changesSection.locator(`[data-combined-block$="/${name}"]`);
  await file("service.ts").getByRole("button", { name: "Keep", exact: true }).focus();
  // Pressed again while down, a key repeats.
  for (let i = 0; i < 5; i++) await page.keyboard.down("Enter");
  await expect(file("config.ts").getByRole("button", { name: "Keep", exact: true })).toBeFocused();
  for (let i = 0; i < 5; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(tree.getByRole("img", { name: "Kept" })).toHaveCount(1);
  await expect(file("service.ts")).toHaveAttribute("data-collapsed", "true");
  // Selected in the tree, the kept file is shown again.
  await tree.getByRole("treeitem", { name: /service\.ts/ }).click();
  await expect(file("service.ts")).not.toHaveAttribute("data-collapsed");
  await file("service.ts").getByRole("button", { name: "Undo Keep" }).click();
  await expect(file("service.ts").getByRole("button", { name: "Keep", exact: true })).toBeFocused();

  // Accept… of a worktree task asks first; Enter still held from opening the question doesn't answer it.
  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const { useAgents, refreshChanges } = await import(/* @vite-ignore */ storePath);
    window.__ipc.handlers.vcs_file_at = window.__ipc.handlers.agent_base_text!;
    const accepted: string[] = [];
    window.__ipc.handlers.agent_accept_changes = (args) => {
      accepted.push(...(args.paths as string[]));
      return { accepted: args.paths, skipped: [] };
    };
    const { agent_changes: list } = window.__ipc.handlers;
    window.__ipc.handlers.agent_grouped_changes = () => ({
      uncommitted: (list!({}) as { relPath: string }[]).map((row) => ({
        ...row,
        accept: { version: "1", accepted: accepted.includes(row.relPath), whole: true },
      })),
      commits: [],
    });
    const [task] = useAgents.getState().tasks.values();
    useAgents.setState({ tasks: new Map([[task.id, { ...task, isolation: "worktree", branch: "agent/timeouts" }]]) });
    await refreshChanges(task.id);
  });
  const accept = (name: string) => file(name).getByRole("button", { name: "Accept…", exact: true });
  await tree.getByRole("treeitem", { name: /service\.ts/ }).click();
  await accept("service.ts").focus();
  for (let i = 0; i < 5; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  const question = page.getByRole("dialog", { name: "Accept Changes" });
  await expect(question).toContainText("service.ts");
  await page.keyboard.press("Enter");
  await expect(question).toBeHidden();
  await expect(accept("config.ts")).toBeFocused();
  await expect(file("service.ts")).toHaveAttribute("data-collapsed", "true");
  await expect(tree.getByRole("img", { name: "Accepted" })).toHaveCount(1);
});
