import type { AgentEntry, AgentTask } from "../src/bindings";
import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

const task: AgentTask = {
  id: "export-e2e-1",
  title: "Fix login redirect loop",
  provider: "claude",
  status: "ready",
  isolation: "local",
  model: "claude-sonnet-4-5",
  cwd: "/dev/acme-api",
  branch: "fix/login-redirect",
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 1766400000000,
  updatedMs: 1766400120000,
  config: [],
  commands: [],
  usage: null,
  queue: [],
};

const entries: AgentEntry[] = [
  { type: "user", text: "Fix the login redirect loop when session cookies expire.", attachments: [] },
  { type: "thought", text: "Checking login.ts first." },
  {
    type: "tool",
    id: "t1",
    title: "Read /dev/acme-api/src/auth/login.ts",
    kind: "read",
    status: "completed",
    locations: ["/dev/acme-api/src/auth/login.ts"],
    output: "file body omitted",
    diffs: [],
  },
  {
    type: "tool",
    id: "t2",
    title: "Edit",
    kind: "edit",
    status: "completed",
    locations: [],
    output: null,
    diffs: [{ path: "/dev/acme-api/src/auth/login.ts", added: 4, removed: 1 }],
  },
  {
    type: "tool",
    id: "t3",
    title: "Run tests",
    kind: "execute",
    status: "completed",
    command: "cd /dev/acme-api && pnpm test",
    locations: [],
    output: "All tests passed",
    diffs: [],
  },
  {
    type: "agent",
    text: "I cleared expired session cookies before redirecting in `src/auth/login.ts`.",
  },
];

test("Export as Markdown… in the task menu writes prompts, replies, and tool lines to the chosen file", async ({
  workbench: page,
}) => {
  await stubDesktop(page);
  await page.evaluate(
    async ({ sampleTask, sampleEntries }) => {
      const h = window.__ipc.handlers;
      h.file_dialog_needs_gtk = () => false;
      h["plugin:dialog|save"] = () => "/tmp/fix-login-redirect.md";
      h.agent_entries = () => sampleEntries;
      h.agent_changes = () => [];
      h.fs_delete = () => null;
      h.fs_create_file_bytes = () => null;

      const storePath = "/src/features/agents/store.ts";
      const contribPath = "/src/workbench/contributions.ts";
      const [store, { toolWindowService }] = await Promise.all([
        import(/* @vite-ignore */ storePath),
        import(/* @vite-ignore */ contribPath),
      ]);
      store.useAgents.setState({
        loaded: true,
        error: null,
        providers: [{ id: "claude", name: "Claude Code", installed: true } as never],
        tasks: new Map([[sampleTask.id, sampleTask]]),
        entries: new Map(),
        unread: new Set(),
        docked: null,
        homeOpen: false,
        sessionLocation: "editor",
      });
      toolWindowService().show("agents", true);
    },
    { sampleTask: task, sampleEntries: entries },
  );

  // Right-click an unopened task in the Agents tree and export it without opening its tab.
  const row = page.getByRole("tree", { name: "Agent tasks" }).getByText(task.title, { exact: true });
  await expect(row).toBeVisible();
  await row.click({ button: "right" });
  const exportItem = page.getByRole("menuitem", { name: "Export as Markdown…", exact: true });
  await expect(exportItem).toBeVisible();
  await exportItem.click();

  await expect.poll(() => ipcCalls(page, "fs_create_file_bytes")).toHaveLength(1);
  const saveCalls = await ipcCalls(page, "plugin:dialog|save");
  expect(saveCalls).toHaveLength(1);
  expect((saveCalls[0] as { options?: { defaultPath?: string } }).options?.defaultPath).toBe(
    "Fix login redirect loop.md",
  );

  const writeCall = (await ipcCalls(page, "fs_create_file_bytes"))[0] as { path: string; data: string };
  expect(writeCall.path).toBe("/tmp/fix-login-redirect.md");
  const written = Buffer.from(writeCall.data, "base64").toString("utf8");
  expect(written).toContain("# Fix login redirect loop");
  expect(written).toContain("- **Agent:** Claude Code");
  expect(written).toContain("## You\n\nFix the login redirect loop when session cookies expire.");
  expect(written).toContain("- Read src/auth/login.ts");
  expect(written).toContain("- Edit `src/auth/login.ts` (+4 / -1)");
  expect(written).toContain("- Run `pnpm test`");
  expect(written).toContain("I cleared expired session cookies before redirecting in `src/auth/login.ts`.");
  expect(written).not.toContain("Checking login.ts first.");
  expect(written).not.toContain("file body omitted");

  // Also verify Export as Markdown… appears in the open session header context menu.
  await row.click();
  const header = page.getByTestId("session-header");
  await expect(header).toBeVisible();
  await header.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Export as Markdown…", exact: true })).toBeVisible();
});
