import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const EVIDENCE = process.env.AGENT_DIFF_COMMENTS_EVIDENCE;

test("Agent Changes review supports inline diff line comments, edit/remove, and batch Send to task composer (#8979)", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  await stubDesktop(page);

  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const docPath = "/src/editor/core/backend.ts";
    const optsPath = "/src/features/vcs/diffOptions.ts";
    const changesOptsPath = "/src/features/agents/changesOptions.ts";
    const { useAgents, openTask } = await import(/* @vite-ignore */ storePath);
    const { docBackend } = await import(/* @vite-ignore */ docPath);
    const { loadDiffOptions, saveDiffOptions } = await import(/* @vite-ignore */ optsPath);
    const { setChangesOptions } = await import(/* @vite-ignore */ changesOptsPath);
    saveDiffOptions({ ...loadDiffOptions(), collapse: false, mode: "split" });
    setChangesOptions({ scope: "task", groupByCommit: false });

    const servicePath = "/dev/acme-api/src/service.ts";
    const configPath = "/dev/acme-api/src/config.ts";
    const serviceBase = [
      "export async function fetchOrder(id: string) {",
      "  const timeoutMs = 1000;",
      "  const retries = 1;",
      "  return request(id, { timeoutMs, retries });",
      "}",
      "",
    ].join("\n");
    const serviceAfter = [
      "export async function fetchOrder(id: string) {",
      "  const timeoutMs = 15000;",
      "  const retries = 5;",
      "  return request(id, { timeoutMs, retries });",
      "}",
      "",
    ].join("\n");
    const configBase = "export const maxConcurrency = 4;\nexport const strictMode = false;\n";
    const configAfter = "export const maxConcurrency = 32;\nexport const strictMode = true;\n";

    docBackend().files.set(servicePath, serviceAfter);
    docBackend().files.set(configPath, configAfter);

    const changes = [
      {
        path: servicePath,
        relPath: "src/service.ts",
        kind: "modified" as const,
        added: 2,
        removed: 2,
        oldPath: null,
        repo: null,
      },
      {
        path: configPath,
        relPath: "src/config.ts",
        kind: "modified" as const,
        added: 2,
        removed: 2,
        oldPath: null,
        repo: null,
      },
    ];
    const task = {
      id: "review-comments-1",
      projectRoot: "/dev/acme-api",
      title: "Tune order timeout and concurrency",
      provider: "claude",
      model: "claude-sonnet-4",
      status: "ready" as const,
      isolation: "local" as const,
      cwd: "/dev/acme-api",
      branch: null,
      base: "main",
      baseCommit: "1111111",
      error: null,
      createdMs: Date.now() - 600_000,
      updatedMs: Date.now() - 30_000,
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
      String(args.path).endsWith("service.ts") ? serviceBase : configBase;
    window.__ipc.handlers.agent_entries = () => [
      { type: "user", text: "Increase order timeout and concurrency defaults", attachments: [] },
      { type: "agent", text: "Updated timeout/retries in src/service.ts and defaults in src/config.ts." },
    ];
    window.__ipc.handlers.fs_read_text = (args) => docBackend().files.get(String(args.path)) ?? "";
    window.__ipc.handlers.fs_probe = (args) => {
      const text = docBackend().files.get(String(args.path)) ?? "";
      return { size: text.length, binary: false, tooLarge: false };
    };

    useAgents.setState({
      loaded: true,
      tasks: new Map([[task.id, task]]),
      entries: new Map([
        [
          task.id,
          [
            { type: "user", text: "Increase order timeout and concurrency defaults", attachments: [] },
            { type: "agent", text: "Updated timeout/retries in src/service.ts and defaults in src/config.ts." },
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

  // Add an inline review comment on line 2 of src/service.ts via the review gutter "+".
  const serviceBlock = changesSection.locator('[data-combined-block="/dev/acme-api/src/service.ts"]');
  const serviceRight = serviceBlock.locator(".cm-editor.cm-merge-b");
  await expect(serviceRight.locator(".cm-line").filter({ hasText: "timeoutMs = 15000" })).toBeVisible();
  await serviceRight
    .locator(".cm-line")
    .filter({ hasText: "timeoutMs = 15000" })
    .hover({ position: { x: 8, y: 8 } });
  await serviceRight.locator('.cm-reviewControls[data-line="1"] .cm-reviewControl-add').click();

  const field = serviceRight.getByRole("textbox", { name: "Write a comment for the agent…" });
  await expect(field).toBeFocused();
  await field.pressSequentially("15s is too high for checkout requests; cap at 5s.");
  await serviceRight.getByRole("button", { name: "Add Review Comment", exact: true }).click();
  await expect(serviceRight.getByText("15s is too high for checkout requests; cap at 5s.")).toBeVisible();

  // Edit the queued comment inline.
  await serviceRight.getByRole("button", { name: "Edit", exact: true }).click();
  const editField = serviceRight.getByRole("textbox", { name: "Save Changes" });
  await expect(editField).toBeFocused();
  await editField.pressSequentially(" Also add jitter.");
  await serviceRight.getByRole("button", { name: "Save Changes", exact: true }).click();
  await expect(
    serviceRight.getByText("15s is too high for checkout requests; cap at 5s. Also add jitter."),
  ).toBeVisible();

  // Add a second comment on line 1 of src/config.ts.
  const configBlock = changesSection.locator('[data-combined-block="/dev/acme-api/src/config.ts"]');
  const configRight = configBlock.locator(".cm-editor.cm-merge-b");
  await configRight
    .locator(".cm-line")
    .filter({ hasText: "maxConcurrency = 32" })
    .hover({ position: { x: 8, y: 8 } });
  await configRight.locator('.cm-reviewControls[data-line="0"] .cm-reviewControl-add').click();
  const configField = configRight.getByRole("textbox", { name: "Write a comment for the agent…" });
  await expect(configField).toBeFocused();
  await configField.pressSequentially("Make maxConcurrency configurable via env.");
  await configRight.getByRole("button", { name: "Add Review Comment", exact: true }).click();

  // File tree shows comment badges and toolbar shows "Send 2 comments".
  const tree = changesSection.getByRole("tree", { name: "Changed files" });
  await expect(tree.locator('[title="1 comment"]')).toHaveCount(2);
  const sendBtn = changesSection.getByRole("button", { name: "Send 2 comments", exact: true });
  await expect(sendBtn).toBeVisible();

  if (EVIDENCE) {
    await page.evaluate(() => {
      for (const scroller of document.querySelectorAll<HTMLElement>(".cm-scroller")) scroller.scrollLeft = 0;
    });
    await page.screenshot({ path: `${EVIDENCE}/after-light.png` });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.waitForTimeout(200);
    await page.screenshot({ path: `${EVIDENCE}/after-dark.png` });
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // The agent adds lines above a comment while the diff is closed: it stays on its line.
  await page.getByRole("tab", { name: /^Changes:/ }).click({ button: "middle" });
  await expect(changesSection).toBeHidden();
  await page.evaluate(async () => {
    const docPath = "/src/editor/core/backend.ts";
    const { docBackend } = await import(/* @vite-ignore */ docPath);
    const { files } = docBackend();
    const path = "/dev/acme-api/src/service.ts";
    files.set(path, `import { request } from "./http";\n\n${files.get(path)}`);
  });
  await page.getByRole("button", { name: "Review", exact: true }).click();
  await expect(serviceRight.getByText("Line 4", { exact: true })).toBeVisible();

  // Closing the window asks before the unsent comments are lost.
  await page.evaluate(async () => {
    const closePath = "/src/features/app/closeGuard.ts";
    const { installCloseGuard } = await import(/* @vite-ignore */ closePath);
    window.__ipc.handlers.window_close_context = () => ({ windows: 2, quitting: false });
    window.__ipc.handlers.window_begin_prompt = () => true;
    window.__ipc.handlers.window_end_prompt = () => null;
    window.__ipc.handlers.window_group_cancel_close = () => null;
    installCloseGuard();
  });
  await expect
    .poll(async () => (await ipcCalls(page, "plugin:event|listen")).map((e) => e.event))
    .toContain("tauri://close-requested");
  await page.evaluate(() => window.__ipc.dispatch("tauri://close-requested", null));
  const discard = page.getByRole("dialog", { name: "Discard Comment" });
  await discard.getByRole("button", { name: "No", exact: true }).click();
  await expect(discard).toBeHidden();

  // Send queued comments to the task's composer and verify the formatted references arrive there.
  await sendBtn.click();
  await expect(page.getByTestId("session-header")).toBeVisible();
  const composerText = await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const { composerDraft } = await import(/* @vite-ignore */ storePath);
    return composerDraft("review-comments-1");
  });
  expect(composerText.text).toContain(
    "@src/service.ts:4 15s is too high for checkout requests; cap at 5s. Also add jitter.",
  );
  expect(composerText.text).toContain("@src/config.ts:1 Make maxConcurrency configurable via env.");
  expect(composerText.files.map((f: { rel: string }) => f.rel)).toEqual(["src/service.ts", "src/config.ts"]);
});
