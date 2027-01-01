import { expect, stubDesktop, test } from "./fixtures";

const EVIDENCE = process.env.AGENT_RECORDED_CHANGES_EVIDENCE;

test("local task keeps recorded edited files visible after commit and checkpoint expiry", async ({
  workbench: page,
}) => {
  await page.setViewportSize({ width: 1200, height: 760 });
  await stubDesktop(page);

  await page.evaluate(async () => {
    const storePath = "/src/features/agents/store.ts";
    const docPath = "/src/editor/core/backend.ts";
    const { useAgents, openTask } = await import(/* @vite-ignore */ storePath);
    const { docBackend } = await import(/* @vite-ignore */ docPath);

    const aPath = "/dev/acme-api/src/auth.py";
    const newPath = "/dev/acme-api/src/tokens.py";
    docBackend().files.set(aPath, "def verify(token):\n    return validate_jwt(token)\n");
    docBackend().files.set(newPath, "def issue_token(user):\n    return f'tok:{user}'\n");

    const task = {
      id: "committed-local-1",
      projectRoot: "/dev/acme-api",
      title: "Refactor auth validation",
      provider: "claude",
      model: "claude-sonnet-4",
      status: "ready" as const,
      isolation: "local" as const,
      cwd: "/dev/acme-api",
      branch: null,
      base: "main",
      baseCommit: "1111111",
      error: null,
      createdMs: Date.now() - 3600_000,
      updatedMs: Date.now() - 1800_000,
      expiredCheckpoints: { baseline: true, turns: 1 },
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

    const recorded = [
      { path: aPath, relPath: "src/auth.py", added: 12, removed: 4, hasBefore: true },
      { path: newPath, relPath: "src/tokens.py", added: 18, removed: 0, hasBefore: false },
    ];

    // Live git working tree is clean after commit, while recorded edits still come from task history.
    window.__ipc.handlers.agent_changes = () => [];
    window.__ipc.handlers.agent_grouped_changes = () => ({ uncommitted: [], commits: [] });
    window.__ipc.handlers.agent_recorded_changes = () => recorded;
    window.__ipc.handlers.agent_before_text = (args) =>
      String(args.path).endsWith("auth.py") ? "def verify(token):\n    return bool(token)\n" : null;
    window.__ipc.handlers.agent_entries = () => [
      { type: "user", text: "Refactor auth token verification", attachments: [] },
      { type: "agent", text: "Updated src/auth.py and added src/tokens.py." },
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
            { type: "user", text: "Refactor auth token verification", attachments: [] },
            { type: "agent", text: "Updated src/auth.py and added src/tokens.py." },
          ],
        ],
      ]),
      changes: new Map([[task.id, []]]),
      recordedChanges: new Map([[task.id, recorded]]),
    });
    openTask(task.id);
  });

  // 1. Session ActivityBar shows recorded edited files even though working-tree changes are empty.
  const editsChip = page.getByRole("button", { name: /2 edited files/ });
  await expect(editsChip).toBeVisible();
  await expect(editsChip).toContainText("+30");
  await expect(editsChip).toContainText("−4");

  // Checkpoint-expired rollback button stays disabled with the existing tooltip.
  const rollbackBtn = page.getByRole("button", {
    name: "File rollback is unavailable because this checkpoint expired.",
  });
  await expect(rollbackBtn).toBeDisabled();

  // Expand inline drawer to inspect recorded files and "View Before Task" action.
  await editsChip.click();
  await expect(page.getByRole("button", { name: /auth\.py/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /tokens\.py/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "View Before Task" })).toHaveCount(1);

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/session-drawer-light.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: `${EVIDENCE}/session-drawer-dark.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }

  // 2. Click Review to open ChangesTab showing Recorded edits tree and Before Task diff.
  await page.getByRole("button", { name: "Review" }).click();
  const changesSection = page.locator('section[aria-label="Changes"]');
  await expect(changesSection).toBeVisible();
  await expect(changesSection).toContainText("Recorded edits");
  await expect(changesSection.getByRole("tree", { name: "Changed files" })).toContainText("auth.py");
  await expect(changesSection.getByRole("tree", { name: "Changed files" })).toContainText("tokens.py");
  await expect(changesSection.locator('[data-combined-block="/dev/acme-api/src/auth.py"]')).toBeVisible();
  await expect(
    changesSection.getByRole("button", {
      name: "File rollback is unavailable because this checkpoint expired.",
    }),
  ).toBeDisabled();

  if (EVIDENCE) {
    await page.screenshot({ path: `${EVIDENCE}/changes-tab-light.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("dark");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: `${EVIDENCE}/changes-tab-dark.png`, animations: "disabled" });
    await page.evaluate(async () => {
      const themePath = "/src/workbench/theme.ts";
      await (await import(/* @vite-ignore */ themePath)).setTheme("light");
    });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  }
});
