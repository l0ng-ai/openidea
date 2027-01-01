import { conversationOf } from "@/test/conversation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentConfigOption, AgentTask } from "@/bindings";
import {
  canOptimizePrompt,
  cancelOptimization,
  registerOptimizer,
  MAX_OPTIMIZE_CHARS,
  optimizePrompt,
  optimizedPromptOf,
  optimizePromptPrompt,
  optimizerAgent,
  undoOptimization,
} from "./optimizePrompt";
import { composerDraft, updateComposer, useAgents } from "./store";

const backend = vi.hoisted(() => ({
  create: vi.fn(),
  entries: vi.fn(),
  cancel: vi.fn(),
  remove: vi.fn(),
  notify: vi.fn(),
}));

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  commands: {
    agentCreate: backend.create,
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    agentEntries: backend.entries,
    agentCancel: backend.cancel,
    agentDelete: backend.remove,
  },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: backend.notify }),
}));

const ok = (data: unknown) => Promise.resolve({ status: "ok" as const, data });

const task = (id: string, provider: string, patch: Partial<AgentTask> = {}): AgentTask => ({
  id,
  title: id,
  provider,
  model: null,
  status: "ready",
  isolation: "local",
  cwd: "/p",
  branch: null,
  base: null,
  baseCommit: null,
  error: null,
  createdMs: 0,
  updatedMs: 0,
  config: [],
  commands: [],
  usage: null,
  queue: [],
  ...patch,
});

const modelOption = (current: string | null): AgentConfigOption => ({
  id: "model",
  name: "Model",
  description: null,
  category: "model",
  current,
  values: ["fast", "smart"].map((value) => ({ value, name: value, description: null })),
  via: "option",
});

const modeOption: AgentConfigOption = {
  ...modelOption("ask"),
  id: "mode",
  category: "mode",
  values: ["ask", "read-only"].map((value) => ({ value, name: value, description: null })),
};
const target = { provider: "codex", config: [modelOption("smart"), modeOption] };
const agent = {
  provider: "codex",
  projectRoot: "/p",
  config: [
    { id: "model", value: "smart" },
    { id: "mode", value: "read-only" },
  ],
};
let unregister: (() => void) | undefined;
afterEach(() => unregister?.());

describe("optimizePromptPrompt", () => {
  it("carries the draft and the rules that keep its meaning", () => {
    const prompt = optimizePromptPrompt("add logout to settings\n");
    expect(prompt).toContain("<prompt>\nadd logout to settings\n</prompt>");
    expect(prompt).toContain("Keep the draft's language");
    expect(prompt).toContain("Keep @file references");
    expect(prompt).toContain("only rewrite it");
    expect(prompt).toContain("no code fence");
  });
});

describe("optimizedPromptOf", () => {
  it("keeps a plain prompt", () => {
    expect(optimizedPromptOf("Add a logout button to Settings, then check the menu.")).toBe(
      "Add a logout button to Settings, then check the menu.",
    );
  });

  it("takes the text out of a fence and drops a label", () => {
    expect(optimizedPromptOf("```text\nAdd a logout button\n```")).toBe("Add a logout button");
    expect(optimizedPromptOf("Improved prompt: Add a logout button")).toBe("Add a logout button");
  });

  it("drops wrapping quotes but keeps quotes inside", () => {
    expect(optimizedPromptOf('"Add a logout button"')).toBe("Add a logout button");
    expect(optimizedPromptOf('Rename "Settings" to "Preferences"')).toBe('Rename "Settings" to "Preferences"');
  });

  it("normalises line endings and is empty for a reply without text", () => {
    expect(optimizedPromptOf("Add a button\r\n\r\nCheck it.")).toBe("Add a button\n\nCheck it.");
    expect(optimizedPromptOf(" \n")).toBe("");
  });
});

describe("optimizerAgent", () => {
  it("uses exactly the displayed recipient, model and an explicit read-only mode", () => {
    expect(optimizerAgent(target, "/p")).toEqual(agent);
    expect(optimizerAgent({ ...target, provider: "another" }, "/other")).toEqual({
      ...agent,
      provider: "another",
      projectRoot: "/other",
    });
  });

  it("uses Claude Code's plan mode, and no other agent's", () => {
    const modes = (...values: string[]) => ({
      ...modeOption,
      values: values.map((value) => ({ ...modeOption.values[0]!, value })),
    });
    const claude = modes("default", "acceptEdits", "plan", "bypassPermissions");
    expect(optimizerAgent({ ...target, config: [modelOption("smart"), claude] }, "/p")?.config[1]).toEqual({
      id: modeOption.id,
      value: "plan",
    });
    const other = modes("default", "plan", "yolo");
    expect(optimizerAgent({ ...target, config: [modelOption("smart"), other] }, "/p")).toBeNull();
  });

  it("never falls back to a different model, an ask mode or another composer", () => {
    for (const config of [
      [modelOption(null), modeOption],
      [modelOption("gone"), modeOption],
      [modelOption("smart"), { ...modeOption, values: modeOption.values.slice(0, 1) }],
    ]) {
      expect(optimizerAgent({ ...target, config }, "/p")).toBeNull();
    }
    updateComposer("edit:1", { text: "draft" });
    expect(canOptimizePrompt("edit:1")).toBe(false);
  });

  it("does not send a hidden composer or a shell command from Find Action", () => {
    let visible = false;
    unregister = registerOptimizer("home", agent, () => visible);
    updateComposer("home", { text: "draft" });
    expect(canOptimizePrompt(undefined)).toBe(false);
    visible = true;
    expect(canOptimizePrompt(undefined)).toBe(true);
    updateComposer("home", { text: "!echo hello" });
    expect(canOptimizePrompt(undefined)).toBe(false);
  });
});

describe("optimizePrompt", () => {
  const reply = "```\nAdd a logout button to Settings and check the menu shows it.\n```";

  /** The created task ends its turn with `status` right after it is created. */
  function createdTask(status: AgentTask["status"], answer = reply) {
    backend.create.mockImplementation((request: { provider: string }) => {
      setTimeout(() => {
        useAgents.setState((s) => ({ tasks: new Map(s.tasks).set("new", task("new", request.provider, { status })) }));
      }, 0);
      return ok(task("new", request.provider, { status: "starting" }));
    });
    backend.entries.mockImplementation(() =>
      ok([
        { type: "user", text: "q", attachments: [] },
        { type: "agent", text: answer },
      ]),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    backend.cancel.mockImplementation(() => ok(null));
    backend.remove.mockImplementation(() => ok(null));
    useAgents.setState({
      tasks: new Map(),
      composers: new Map(),
      unread: new Set(),
    });
    unregister = registerOptimizer("t1", agent, () => true);
    updateComposer("t1", { text: "add logout" });
  });

  it("rewrites the draft with the composer's agent and removes the task", async () => {
    createdTask("ready");
    await optimizePrompt("t1");

    expect(backend.create).toHaveBeenCalledOnce();
    const request = backend.create.mock.calls[0]![0] as {
      provider: string;
      config: unknown;
      ephemeral: boolean;
      prompt: { text: string };
    };
    expect(request).toMatchObject({
      ...agent,
      ephemeral: true,
      promptOptimization: true,
    });
    expect(request.prompt.text).toContain("add logout");
    expect(composerDraft("t1").text).toBe("Add a logout button to Settings and check the menu shows it.");
    expect(backend.remove).toHaveBeenCalledWith("new", false, false);
    expect(backend.cancel).not.toHaveBeenCalled();
    expect(backend.notify).not.toHaveBeenCalled();
  });

  it("keeps attachments local and restores the whole draft on undo", async () => {
    const draft = {
      text: "see @a.ts [Image #1] /review",
      files: [
        { path: "/p/a.ts", rel: "a.ts" },
        { path: "/secret", rel: "secret", attached: true },
      ],
      images: [{ inlineNumber: 1, name: null, mimeType: "image/png", data: "private" }],
    };
    updateComposer("t1", draft);
    createdTask("ready", "Check @a.ts [Image #1] /review");
    await optimizePrompt("t1");
    expect(backend.create).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: expect.objectContaining({ images: [], files: [] }) }),
    );
    expect(composerDraft("t1")).toMatchObject({ ...draft, text: "Check @a.ts [Image #1] /review" });
    undoOptimization("t1");
    expect(composerDraft("t1")).toMatchObject(draft);
  });

  it.each(["Check @a.ts", "Check [Image #1]", "!echo @a.ts [Image #1]"])(
    "rejects an unsafe rewrite: %s",
    async (answer) => {
      updateComposer("t1", {
        text: "see @a.ts [Image #1]",
        images: [{ inlineNumber: 1, name: null, mimeType: "image/png", data: "private" }],
      });
      const original = composerDraft("t1");
      createdTask("ready", answer);
      await optimizePrompt("t1");
      expect(composerDraft("t1")).toBe(original);
    },
  );

  it("keeps the whole path of a file mention with spaces", async () => {
    updateComposer("t1", { text: "Read @my docs.txt", files: [{ path: "/p/my docs.txt", rel: "my docs.txt" }] });
    createdTask("ready", "Read @my notes.txt");
    await optimizePrompt("t1");
    expect(composerDraft("t1").text).toBe("Read @my docs.txt");
  });

  it("discards a reply after the recipient changes", async () => {
    createdTask("ready");
    const pending = optimizePrompt("t1");
    unregister?.();
    unregister = registerOptimizer("t1", { ...agent, provider: "other" }, () => true);
    await pending;
    expect(composerDraft("t1").text).toBe("add logout");
  });

  it("discards a reply after a change to attachments alone", async () => {
    createdTask("ready");
    const pending = optimizePrompt("t1");
    updateComposer("t1", { files: [{ path: "/p/a", rel: "a", attached: true }] });
    await pending;
    expect(composerDraft("t1").text).toBe("add logout");
  });

  it("cancels and deletes a turn even if creation was still pending", async () => {
    backend.create.mockImplementation(() => ok(task("new", "codex", { status: "starting" })));
    const pending = optimizePrompt("t1");
    cancelOptimization("t1");
    await pending;
    expect(backend.cancel).toHaveBeenCalledWith("new", null);
    expect(backend.remove).toHaveBeenCalledWith("new", false, false);
    expect(backend.notify).not.toHaveBeenCalled();
    expect(composerDraft("t1").text).toBe("add logout");
  });

  it("puts the previous draft back on undo", async () => {
    createdTask("ready");
    await optimizePrompt("t1");
    undoOptimization("t1");
    expect(composerDraft("t1").text).toBe("add logout");
  });

  it("keeps a draft edited while it was being optimized", async () => {
    createdTask("ready");
    const pending = optimizePrompt("t1");
    updateComposer("t1", { text: "add logout and remember me" });
    await pending;
    expect(composerDraft("t1").text).toBe("add logout and remember me");
    expect(backend.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", title: "Prompt not replaced" }),
    );
  });

  it("refuses a draft too long to send", async () => {
    updateComposer("t1", { text: "x".repeat(MAX_OPTIMIZE_CHARS + 1) });
    await optimizePrompt("t1");
    expect(backend.create).not.toHaveBeenCalled();
    expect(backend.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warning", title: "The prompt is too long to optimize" }),
    );
  });

  it("reports a reply without a prompt and removes the task", async () => {
    createdTask("ready", "   ");
    await optimizePrompt("t1");
    expect(composerDraft("t1").text).toBe("add logout");
    expect(backend.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", body: "The agent did not reply with an optimized prompt" }),
    );
    expect(backend.remove).toHaveBeenCalledWith("new", false, false);
  });

  it("stops and removes a task left asking for input", async () => {
    vi.useFakeTimers();
    try {
      createdTask("needsInput");
      const pending = optimizePrompt("t1");
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(180_000);
      await pending;
      expect(backend.cancel).toHaveBeenCalledWith("new", null);
      expect(backend.remove).toHaveBeenCalledWith("new", false, false);
      expect(backend.notify).toHaveBeenCalledWith(
        expect.objectContaining({ level: "error", body: "The agent asked for permission to continue" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
