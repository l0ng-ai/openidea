import { conversationOf } from "@/test/conversation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEntry, AgentTask } from "@/bindings";

const save = vi.fn(async (_options?: unknown): Promise<string | null> => "/tmp/exported.md");
const writeDesktopText = vi.fn(async (_path: string, _text: string) => {});
const notify = vi.fn();
const agentEntries = vi.fn(async (_task: string, _subagent: string | null) => ({
  status: "ok" as const,
  data: [] as AgentEntry[],
}));
const tauriState = vi.hoisted(() => ({ active: true }));

vi.mock(import("@/platform/dialog"), async (importOriginal) => ({ ...(await importOriginal()), save }));
vi.mock(import("@/platform/desktopFiles"), async (importOriginal) => ({
  ...(await importOriginal()),
  writeDesktopText,
}));
vi.mock(import("@/platform/ipc"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    isTauri: () => tauriState.active,
    commands: {
      ...original.commands,
      get agentConversation() {
        return conversationOf(agentEntries);
      },
      agentEntries: (...args: [string, string | null]) => agentEntries(...args),
    },
  };
});
vi.mock(import("@/workbench/contributions"), async (importOriginal) => ({
  ...(await importOriginal()),
  notifications: () => ({ notify }) as never,
}));

const { defaultExportFilename, exportTaskAsMarkdown, formatConversationMarkdown, formatToolCallLine } =
  await import("./exportMarkdown");
const { useAgents } = await import("./store");
const { taskActions, taskMenu } = await import("./taskActions");
const { setFocusedTaskList } = await import("./taskListFocus");
const { setFocusedSession } = await import("./sessionFocus");

function makeTask(over: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "task-1",
    title: "Fix login redirect loop",
    provider: "claude",
    status: "ready",
    isolation: "local",
    model: "claude-sonnet-4-5",
    cwd: "/Users/alice/work/acme-api",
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
    ...over,
  };
}

beforeEach(() => {
  tauriState.active = true;
  useAgents.setState({
    providers: [
      { id: "claude", name: "Claude Code", installed: true } as never,
      { id: "codex", name: "Codex", installed: true } as never,
      { id: "codex-work", name: "Codex Work", base: "codex", installed: true } as never,
    ],
    tasks: new Map(),
    entries: new Map(),
    docked: null,
  });
});

afterEach(() => {
  setFocusedTaskList(null);
  setFocusedSession(null);
  save.mockReset().mockResolvedValue("/tmp/exported.md");
  writeDesktopText.mockReset().mockResolvedValue(undefined);
  notify.mockReset();
  agentEntries.mockReset().mockResolvedValue({ status: "ok", data: [] });
});

describe("defaultExportFilename", () => {
  it("sanitizes forbidden filesystem characters, dots, Windows reserved names, and non-BMP truncation", () => {
    expect(defaultExportFilename("Fix login redirect loop")).toBe("Fix login redirect loop.md");
    expect(defaultExportFilename('Review src/auth: "cookies"? | *fix*')).toBe("Review src-auth- -cookies- - -fix.md");
    expect(defaultExportFilename("Update README.md")).toBe("Update README.md");
    expect(defaultExportFilename("   ...   ")).toBe("conversation.md");
    expect(defaultExportFilename("CON")).toBe("CON-chat.md");
    expect(defaultExportFilename("nul.ts")).toBe("nul-chat.ts.md");
    expect(defaultExportFilename("CON.foo")).toBe("CON-chat.foo.md");
    expect(Array.from(defaultExportFilename("a".repeat(120))).length).toBeLessThanOrEqual(83);

    const withEmoji = defaultExportFilename(`${"a".repeat(79)}🚀extra`);
    expect(() => encodeURIComponent(withEmoji)).not.toThrow();
    expect(withEmoji).toBe(`${"a".repeat(79)}🚀.md`);
  });
});

describe("formatToolCallLine", () => {
  const task = makeTask();

  it("formats edit and delete diffs with relative paths and line counts", () => {
    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t1",
        title: "Edit file",
        kind: "edit",
        status: "completed",
        locations: [],
        output: null,
        diffs: [{ path: "/Users/alice/work/acme-api/src/auth/login.ts", added: 4, removed: 1 }],
      }),
    ).toBe("Edit `src/auth/login.ts` (+4 / -1)");

    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t2",
        title: "Delete file",
        kind: "delete",
        status: "failed",
        locations: [],
        output: null,
        diffs: [{ path: "/Users/alice/work/acme-api/src/old.ts", added: 0, removed: 12 }],
      }),
    ).toBe("Delete `src/old.ts` (-12) (failed)");
  });

  it("formats execute calls without leading cd, keeps other dirs and exit codes, and escapes backticks", () => {
    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t3",
        title: "Run tests",
        kind: "execute",
        status: "completed",
        command: "cd /Users/alice/work/acme-api && pnpm test",
        locations: [],
        output: "42 passed",
        diffs: [],
      }),
    ).toBe("Run `pnpm test`");

    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t4",
        title: "Run build",
        kind: "execute",
        status: "failed",
        command: "cd /Users/alice/work/acme-api/packages/web && echo `date`",
        locations: [],
        output: "$ echo `date`\n- **exit_code:** 2\nfailed",
        diffs: [],
      }),
    ).toBe("Run `` echo `date` `` (in `packages/web`) (exit 2)");

    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t4b",
        title: "Run script",
        kind: "execute",
        status: "failed",
        command: "echo line1\necho line2",
        locations: [],
        output: "boom",
        diffs: [],
      }),
    ).toBe("Run `echo line1 echo line2` (failed)");

    // Compound / >80-char commands must keep the actual command instead of localized shellSummary prose.
    const longCompound =
      "pnpm vitest run src/features/agents/exportMarkdown.test.ts && pnpm oxlint src/features/agents/exportMarkdown.ts";
    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t4c",
        title: "Run checks",
        kind: "execute",
        status: "completed",
        command: longCompound,
        locations: [],
        output: null,
        diffs: [],
      }),
    ).toBe(`Run \`${longCompound}\``);

    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t4d",
        title: "cat src/a.ts && cat src/b.ts",
        kind: "execute",
        status: "completed",
        command: "cat src/a.ts && cat src/b.ts",
        locations: [],
        output: null,
        diffs: [],
      }),
    ).toBe("Run `cat src/a.ts && cat src/b.ts`");

    // Prose-only execute entries without a command must not double-wrap in `Run \`Run tests\``.
    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t4e",
        title: "Run tests",
        kind: "execute",
        status: "completed",
        locations: [],
        output: null,
        diffs: [],
      }),
    ).toBe("Run tests");
  });

  it("formats quiet tools, workspace-root trailing slashes, non-BMP truncation, and compaction states", () => {
    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t5",
        title: "Read",
        kind: "read",
        status: "completed",
        locations: ["/Users/alice/work/acme-api/src/auth/login.ts", "/Users/alice/work/acme-api/src/auth/session.ts"],
        output: null,
        diffs: [],
      }),
    ).toBe("Read `src/auth/login.ts` (+1 more)");

    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t5b",
        title: "Search",
        kind: "search",
        status: "completed",
        locations: ["/Users/alice/work/acme-api/"],
        output: null,
        diffs: [],
      }),
    ).toBe("Search `.`");

    const truncated = formatToolCallLine(task, {
      type: "tool",
      id: "t5c",
      title: `${"x".repeat(158)}🚀tail`,
      kind: "other",
      status: "completed",
      locations: [],
      output: null,
      diffs: [],
    });
    expect(() => encodeURIComponent(truncated)).not.toThrow();
    expect(truncated.endsWith("🚀…")).toBe(true);

    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t6",
        title: "Read /Users/alice/work/acme-api/src/auth/login.ts",
        kind: "read",
        status: "completed",
        locations: ["/Users/alice/work/acme-api/src/auth/login.ts"],
        output: null,
        diffs: [],
      }),
    ).toBe("Read src/auth/login.ts");

    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t7",
        title: "Compact",
        kind: "other",
        status: "completed",
        locations: [],
        output: null,
        diffs: [],
        compaction: { preTokens: 85000, postTokens: 12000, stopped: false },
      }),
    ).toBe("Compacted conversation (85K → 12K tokens)");

    expect(
      formatToolCallLine(task, {
        type: "tool",
        id: "t7b",
        title: "Compact",
        kind: "other",
        status: "running",
        locations: [],
        output: null,
        diffs: [],
        compaction: { preTokens: null, postTokens: null, stopped: false },
      }),
    ).toBe("Compacting conversation…");
  });
});

describe("formatConversationMarkdown", () => {
  it("writes title, metadata, user prompts, replies, tool call bullets, and handles provider switches", () => {
    const task = makeTask({
      provider: "codex",
      previousAgents: [{ provider: "claude", endEntry: 6 }],
    });
    const entries: AgentEntry[] = [
      { type: "user", text: "Fix the redirect loop.\r\nCheck cookies too.", attachments: ["src/auth/login.ts"] },
      { type: "thought", text: "Internal reasoning that should be omitted." },
      {
        type: "permission",
        id: 1,
        title: "Allow running pnpm test",
        options: [],
        chosen: "Allow",
      },
      {
        type: "tool",
        id: "t1",
        title: "Read /Users/alice/work/acme-api/src/auth/login.ts",
        kind: "read",
        status: "completed",
        locations: ["/Users/alice/work/acme-api/src/auth/login.ts"],
        output: "long file contents that should not appear",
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
        diffs: [{ path: "/Users/alice/work/acme-api/src/auth/login.ts", added: 4, removed: 1 }],
      },
      { type: "agent", text: "I cleared expired session cookies in `src/auth/login.ts`." },
      { type: "user", text: "Double-check edge cases.", attachments: [] },
      {
        type: "error",
        message: "Automatic approval review approved (risk: low, authorization: high): safe test run",
      },
      {
        type: "subagent",
        id: "sub-1",
        title: "Audit cookie handling",
        description: null,
        status: "done",
        error: null,
        prompt: null,
        reply: null,
        tools: 3,
        activity: null,
        startedMs: null,
        endedMs: null,
        cancellable: false,
      },
      { type: "agent", text: "Added empty-cookie coverage; all tests pass." },
    ];

    const md = formatConversationMarkdown(task, entries);
    expect(md).toBe(
      [
        "# Fix login redirect loop",
        "",
        "- **Agent:** Claude Code, Codex",
        "- **Model:** claude-sonnet-4-5",
        "- **Branch:** fix/login-redirect",
        "",
        "## You",
        "",
        "Fix the redirect loop.",
        "Check cookies too.",
        "",
        "_Attachments: `src/auth/login.ts`_",
        "",
        "## Claude Code",
        "",
        "- Read src/auth/login.ts",
        "- Edit `src/auth/login.ts` (+4 / -1)",
        "",
        "I cleared expired session cookies in `src/auth/login.ts`.",
        "",
        "## You",
        "",
        "Double-check edge cases.",
        "",
        "## Codex",
        "",
        "- Subagent: Audit cookie handling (3 tools)",
        "",
        "Added empty-cookie coverage; all tests pass.",
        "",
      ].join("\n"),
    );
    expect(md).not.toContain("Internal reasoning");
    expect(md).not.toContain("long file contents");
    expect(md).not.toContain("Automatic approval review approved");
    expect(md).not.toContain("/Users/alice/work/acme-api");
  });

  it("renders asksInCard permissions, deduplicates Codex async question replies, and filters recovery/Swarm notices", () => {
    const task = makeTask({ provider: "codex-work", model: null, branch: null });
    const entries: AgentEntry[] = [
      {
        type: "user",
        text: "The previous turn was interrupted because the host restarted.",
        attachments: [],
        recovery: "restart",
      },
      {
        type: "user",
        text: "[Swarm] New posts for you:\nReview PR #42",
        attachments: [],
      },
      {
        type: "question",
        id: "q1",
        title: "Answer question",
        questions: [{ answerKey: "k1", question: "Which format?", options: [] }],
        chosen: "Which format?: Markdown",
      },
      {
        type: "user",
        text: '<send_user_message_question_reply>\n[{"questionItemId":"k1","question":"Which format?","answer":"Markdown"}]\n</send_user_message_question_reply>',
        attachments: [],
      },
      {
        type: "permission",
        id: 2,
        title: "AskUserQuestion",
        options: [],
        questions: [{ question: "Include tests in /Users/alice/work/acme-api/src/auth/login.ts?", options: [] }],
        chosen: "Include tests in /Users/alice/work/acme-api/src/auth/login.ts?: Yes",
      },
      {
        type: "permission",
        id: 20,
        title: "Which database?",
        options: [],
        questions: [
          { question: "Which database?", options: [] },
          { question: "Which metrics?", options: [] },
        ],
        chosen: "Postgres; Disk, Memory",
      },
      {
        type: "permission",
        id: 3,
        title: "Select environment",
        options: [],
        form: { fields: [] },
        chosen: "Staging",
      },
      {
        type: "permission",
        id: 30,
        title: "",
        options: [],
        form: {
          fields: [{ name: "region", title: "Region", kind: "text" }],
        },
        chosen: "us-west-2",
      },
      {
        type: "permission",
        id: 31,
        title: "",
        options: [],
        urlElicitation: { elicitationId: "e1", url: "https://example.com/oauth" },
        chosen: "Opened link",
      },
      {
        type: "user",
        text: '<send_user_message_question_reply>[{"questionItemId":"orphan","question":"Keep orphan?","answer":"Yes"}]</send_user_message_question_reply>',
        attachments: [],
      },
      { type: "error", message: "Line 1\nLine 2" },
      { type: "error", message: "Deprecated option", warning: true },
      {
        type: "error",
        message: "Automatic approval review approved (risk: low, authorization: high): ok",
      },
    ];
    const md = formatConversationMarkdown(task, entries)!;
    expect(md).not.toContain("The previous turn was interrupted");
    expect(md).toContain("> **Swarm:** New posts for you:\n> Review PR #42");
    expect(md).toContain("> **Question:** Which format?\n>\n> **Answer:** Markdown");
    expect(md).not.toContain("> **Answer:** Which format?: Markdown");
    // Paired wire reply for k1 is not duplicated under ## You, while an orphan wire reply is preserved.
    expect(md.match(/Which format\?/g)).toHaveLength(1);
    expect(md).toContain("> **Question:** Include tests in src/auth/login.ts?\n>\n> **Answer:** Yes");
    expect(md).not.toContain("/Users/alice/work/acme-api");
    expect(md).toContain(
      "> **Questions:**\n> 1. Which database?\n> 2. Which metrics?\n>\n> **Answer:** Postgres; Disk, Memory",
    );
    expect(md).toContain("> **Question:** Select environment\n>\n> **Answer:** Staging");
    expect(md).toContain("> **Question:** Region\n>\n> **Answer:** us-west-2");
    expect(md).toContain("> **Question:** `https://example.com/oauth`\n>\n> **Answer:** Opened link");
    expect(md).toContain("## You\n\nKeep orphan?\nYes");
    expect(md).not.toContain("send_user_message_question_reply");
    expect(md).toContain("> **Error:** Line 1\n> Line 2");
    expect(md).toContain("> **Warning:** Deprecated option");
    expect(md).not.toContain("Automatic approval review approved");
  });

  it("closes unclosed code fences, preserves image-only user entries, and handles agent names matching internal roles", () => {
    const task = makeTask({ provider: "user" });
    const entries: AgentEntry[] = [
      {
        type: "user",
        text: "",
        attachments: [],
        images: [{ mimeType: "image/png", data: "abc", name: "screen.png" }],
      },
      {
        type: "agent",
        text: "Partial snippet:\n```ts\nconst x = 1;",
      },
      { type: "user", text: "Continue please", attachments: [] },
      { type: "agent", text: "Done." },
    ];
    const md = formatConversationMarkdown(task, entries, (id) => id)!;
    expect(md).toContain("## You\n\n_Attachments: `screen.png`_");
    expect(md).toContain("## user\n\nPartial snippet:\n```ts\nconst x = 1;\n```\n\n## You\n\nContinue please");
  });

  it("keeps the first line of an indented Markdown code block inside the block", () => {
    const md = formatConversationMarkdown(makeTask(), [
      { type: "user", text: "    # sample\n    x = 1", attachments: [] },
      { type: "agent", text: "\r\n    # response\r\n    y = 2\r\n" },
    ]);
    expect(md).toContain("## You\n\n    # sample\n    x = 1");
    expect(md).toContain("\n\n    # response\n    y = 2\n");
  });

  it("returns null when there are no exportable messages or tool calls", () => {
    const task = makeTask();
    expect(formatConversationMarkdown(task, [])).toBeNull();
    expect(
      formatConversationMarkdown(task, [
        { type: "thought", text: "Thinking..." },
        { type: "notice", title: "Cache", description: "Hit", severity: "info" },
      ]),
    ).toBeNull();
  });
});

describe("exportTaskAsMarkdown & agents.exportMarkdown action", () => {
  it("loads full entries via agentEntries, opens the save dialog with a relative .md filename, and writes via writeDesktopText", async () => {
    const task = makeTask();
    useAgents.setState({ tasks: new Map([[task.id, task]]) });
    agentEntries.mockResolvedValueOnce({
      status: "ok",
      data: [
        { type: "user", text: "Summarize the diff", attachments: [] },
        { type: "agent", text: "Two files changed." },
      ],
    });

    const ok = await exportTaskAsMarkdown(task);
    expect(ok).toBe(true);
    expect(agentEntries).toHaveBeenCalledWith(task.id, null);
    expect(save).toHaveBeenCalledWith({
      title: "Export Conversation as Markdown",
      defaultPath: "Fix login redirect loop.md",
      filters: [{ name: "Markdown File", extensions: ["md"] }],
    });
    expect(writeDesktopText).toHaveBeenCalledWith(
      "/tmp/exported.md",
      expect.stringContaining("## You\n\nSummarize the diff\n\n## Claude Code\n\nTwo files changed.\n"),
    );
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", title: "Conversation exported", body: "/tmp/exported.md" }),
    );
  });

  it("notifies without opening the save dialog when the task has no messages", async () => {
    const task = makeTask();
    agentEntries.mockResolvedValueOnce({ status: "ok", data: [] });

    expect(await exportTaskAsMarkdown(task)).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(writeDesktopText).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", title: "This task has no messages to export" }),
    );
  });

  it("stays silent when the save dialog is cancelled and reports write errors", async () => {
    const task = makeTask();
    const entries: AgentEntry[] = [{ type: "agent", text: "Done." }];
    agentEntries.mockResolvedValue({ status: "ok", data: entries });

    save.mockResolvedValueOnce(null);
    expect(await exportTaskAsMarkdown(task)).toBe(false);
    expect(writeDesktopText).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    writeDesktopText.mockRejectedValueOnce(new Error("disk full"));
    expect(await exportTaskAsMarkdown(task)).toBe(false);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot export conversation", body: "disk full" }),
    );

    notify.mockReset();
    save.mockClear();
    agentEntries.mockRejectedValueOnce(new Error("history missing"));
    expect(await exportTaskAsMarkdown(task)).toBe(false);
    expect(save).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", title: "Cannot export conversation", body: "history missing" }),
    );
  });

  it("ignores overlapping export calls for the same task while the save dialog is open", async () => {
    const task = makeTask();
    agentEntries.mockResolvedValue({ status: "ok", data: [{ type: "agent", text: "Hello" }] });
    let resolveSave!: (path: string | null) => void;
    save.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveSave = resolve;
        }),
    );

    const first = exportTaskAsMarkdown(task);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(await exportTaskAsMarkdown(task)).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);

    resolveSave("/tmp/exported.md");
    expect(await first).toBe(true);
    expect(writeDesktopText).toHaveBeenCalledTimes(1);
  });

  it("exposes Export as Markdown… for single desktop tasks (including archived) and runs via agents.exportMarkdown", async () => {
    const one = makeTask({ id: "one", title: "Task One" });
    const archived = makeTask({ id: "old", title: "Archived Task", status: "archived" });
    const two = makeTask({ id: "two", title: "Task Two" });
    useAgents.setState({
      tasks: new Map([
        [one.id, one],
        [archived.id, archived],
        [two.id, two],
      ]),
    });

    expect(taskMenu([one])).toContainEqual(
      expect.objectContaining({ action: "agents.exportMarkdown", label: "Export as Markdown…", arg: "one" }),
    );
    expect(taskMenu([archived])).toContainEqual(
      expect.objectContaining({ action: "agents.exportMarkdown", label: "Export as Markdown…", arg: "old" }),
    );
    expect(taskMenu([one, two])).not.toContainEqual(expect.objectContaining({ action: "agents.exportMarkdown" }));
    expect(taskMenu([one], [], { comparisonBatchId: "batch-1" })).not.toContainEqual(
      expect.objectContaining({ action: "agents.exportMarkdown" }),
    );
    expect(taskMenu([one], [], { phoneActions: [] })).not.toContainEqual(
      expect.objectContaining({ action: "agents.exportMarkdown" }),
    );

    const action = taskActions.find((a) => a.id === "agents.exportMarkdown")!;
    expect(action.enabled!({ ctx: {}, arg: "one" })).toBe(true);
    expect(action.enabled!({ ctx: {}, arg: undefined })).toBe(false);

    setFocusedTaskList(() => ["one"]);
    expect(action.enabled!({ ctx: {}, arg: undefined })).toBe(true);

    // Find Action blurs the task list into its search box while passing snapshotted `agentTaskListFocus`.
    setFocusedTaskList(null);
    expect(action.enabled!({ ctx: { agentTaskListFocus: true }, arg: undefined })).toBe(true);

    // Multi-selection in the task list disables Find Action export rather than falling back to another task.
    setFocusedTaskList(() => ["one", "two"]);
    setFocusedTaskList(null);
    useAgents.setState({ docked: "one" });
    expect(action.enabled!({ ctx: { agentTaskListFocus: true }, arg: undefined })).toBe(false);

    // Focused session takes precedence over docked/editor fallback.
    setFocusedSession({ taskId: "two", openFind: () => {} });
    agentEntries.mockResolvedValueOnce({ status: "ok", data: [{ type: "user", text: "Hello", attachments: [] }] });
    await action.run({ ctx: {}, arg: undefined });
    expect(writeDesktopText).toHaveBeenCalledWith("/tmp/exported.md", expect.stringContaining("# Task Two"));
  });

  it("uses refreshed task metadata after awaiting agentEntries", async () => {
    const stale = makeTask({ id: "one", title: "New Task" });
    const updated = makeTask({ id: "one", title: "Renamed After Load" });
    useAgents.setState({ tasks: new Map([[stale.id, stale]]) });
    agentEntries.mockImplementationOnce(async () => {
      useAgents.setState({ tasks: new Map([[updated.id, updated]]) });
      return { status: "ok", data: [{ type: "agent", text: "Reply" }] };
    });

    expect(await exportTaskAsMarkdown(stale)).toBe(true);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: "Renamed After Load.md" }));
    expect(writeDesktopText).toHaveBeenCalledWith("/tmp/exported.md", expect.stringContaining("# Renamed After Load"));
  });
});
