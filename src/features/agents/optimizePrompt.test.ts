import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentConfigOption, AgentProvider, AgentTask } from "@/bindings";
import {
  canOptimizePrompt,
  MAX_OPTIMIZE_CHARS,
  optimizePrompt,
  optimizedPromptOf,
  optimizePromptPrompt,
  optimizerAgent,
  undoOptimization,
} from "./optimizePrompt";
import { composerDraft, updateComposer, useAgents, type Draft } from "./store";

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

const provider = (id: string, installed = true, config: AgentConfigOption[] = []) =>
  ({ id, name: id, installed, config }) as AgentProvider;

const draft = (id: string): Draft => ({ provider: id, config: {}, isolation: "local", base: null });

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
  beforeEach(() => {
    vi.clearAllMocks();
    useAgents.setState({
      providers: [provider("claude"), provider("codex")],
      tasks: new Map([["t1", task("t1", "claude", { config: [modelOption("smart")] })]]),
      draft: draft("codex"),
    });
  });

  it("uses the agent and model of the composer's own task", () => {
    expect(optimizerAgent("t1")).toEqual({ provider: "claude", config: [{ id: "model", value: "smart" }] });
  });

  it("uses the New Task draft's agent and model for the home composer", () => {
    useAgents.setState({ providers: [provider("codex", true, [modelOption("fast")])] });
    expect(optimizerAgent("home")).toEqual({ provider: "codex", config: [{ id: "model", value: "fast" }] });
  });

  it("is null without an installed agent", () => {
    useAgents.setState({ providers: [provider("claude", false)] });
    expect(optimizerAgent("t1")).toBeNull();
  });
});

describe("canOptimizePrompt", () => {
  it("needs text in the composer", () => {
    updateComposer("c1", { text: "  " });
    expect(canOptimizePrompt("c1")).toBe(false);
    updateComposer("c1", { text: "do it" });
    expect(canOptimizePrompt("c1")).toBe(true);
    useAgents.setState({ lastComposer: "c1" });
    expect(canOptimizePrompt(undefined)).toBe(true);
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
      providers: [provider("claude")],
      tasks: new Map([["t1", task("t1", "claude", { config: [modelOption("smart")] })]]),
      unread: new Set(),
      draft: draft("claude"),
    });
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
      provider: "claude",
      config: [{ id: "model", value: "smart" }],
      ephemeral: true,
    });
    expect(request.prompt.text).toContain("add logout");
    expect(composerDraft("t1").text).toBe("Add a logout button to Settings and check the menu shows it.");
    expect(backend.remove).toHaveBeenCalledWith("new", false, false);
    expect(backend.cancel).not.toHaveBeenCalled();
    expect(backend.notify).not.toHaveBeenCalled();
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

  it("stops and removes a task that asks for permission", async () => {
    createdTask("needsInput");
    await optimizePrompt("t1");
    expect(backend.cancel).toHaveBeenCalledWith("new", null);
    expect(backend.remove).toHaveBeenCalledWith("new", false, false);
    expect(backend.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", body: "The agent asked for permission to continue" }),
    );
  });
});
