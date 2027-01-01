import { conversationOf } from "@/test/conversation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AgentProvider, AgentTask, ProjectInfo } from "@/bindings";
import { isMacHost } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { HomeEditor } from "./HomeEditor";
import { SessionEditor } from "./SessionEditor";
import { emptyDraft, type ComposerDraft } from "./composerModel";
import { textOf, typeIn } from "./composerTesting";
import { HOME_KEY, SESSION_KIND, sessionKey } from "./model";
import {
  HOME,
  composerDraft,
  connect,
  disconnect,
  sendMessage,
  startTask,
  updateComposer,
  updateDraft,
  useAgents,
} from "./store";

const backend = vi.hoisted(() => ({
  tauri: false,
  create: vi.fn(),
  entries: vi.fn(),
  prompt: vi.fn(),
  unqueue: vi.fn(),
  sendQueued: vi.fn(),
  notify: vi.fn(),
  open: vi.fn(),
  close: vi.fn(),
  saveAll: undefined as undefined | ((opts?: { skipUntitled?: boolean }) => Promise<void>),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = () => {};
  },
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => backend.tauri,
  commands: {
    agentCreate: backend.create,
    agentPrompt: backend.prompt,
    agentUnqueue: backend.unqueue,
    agentSendQueuedNow: backend.sendQueued,
    fsProbe: async () => ({ status: "ok", data: null }),
    agentSubscribe: async () => ({ status: "ok", data: [] }),
    agentProviders: async () => ({ status: "ok", data: [provider] }),
    agentRefreshModels: async (id: string) => ({
      status: "ok",
      data: {
        provider: id,
        config: provider.config,
        thoughtLevels: {},
        refreshing: false,
        refreshedAtMs: Date.now(),
        retryAtMs: null,
        error: null,
      },
    }),
    agentProbe: async () => ({ status: "ok", data: null }),
    get agentConversation() {
      return conversationOf(this.agentEntries);
    },
    agentEntries: backend.entries,
    agentChanges: async () => ({ status: "ok", data: [] }),
    agentStatusline: async () => ok({ text: null, refreshIntervalSeconds: null }),
    cancelRequest: async () => {},
    findFiles: async () => ({ status: "ok", data: [] }),
    findDirs: async () => ({ status: "ok", data: [] }),
    vcsBranchInfo: async () => ({ status: "ok", data: { head: "main" } }),
    vcsBranches: async () => ({ status: "ok", data: [] }),
    recentProjects: async () => [],
  },
}));
vi.mock("@/workbench/contributions", async (original) => ({
  ...(await original<typeof import("@/workbench/contributions")>()),
  editorService: () => ({ openInput: backend.open, closeInput: backend.close }),
  maybeEditorService: () => ({ activePath: () => null, saveAll: backend.saveAll }),
  toolWindowService: () => ({ show: vi.fn() }),
  notifications: () => ({ notify: backend.notify }),
}));

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const task = (id: string): AgentTask => ({
  id,
  title: id,
  provider: "codex",
  status: "ready",
  isolation: "local",
  model: null,
  cwd: "/project-a",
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
});
const provider: AgentProvider = {
  id: "codex",
  name: "Codex",
  command: "codex",
  program: "codex",
  args: [],
  defaultProgram: null,
  defaultArgs: [],
  loginHint: null,
  commandOverridden: false,
  commandEditable: true,
  commandReadOnlyReason: null,
  installed: true,
  env: {},
  commands: [],
  source: { kind: "custom" },
  config: [],
  thoughtLevels: {},
};
const file = (name: string) => ({ path: `/project-a/${name}`, rel: name, attached: true });
const image = (name: string) => ({ mimeType: "image/png", data: name, name });
const mixed = (): ComposerDraft => ({
  text: "  submitted prompt  ",
  files: [file("sent.ts")],
  images: [image("sent.png")],
});
const setProject = (root: string) => useProject.setState({ project: { root, trusted: true } as ProjectInfo });

beforeEach(() => {
  disconnect();
  vi.resetAllMocks();
  backend.tauri = false;
  backend.entries.mockResolvedValue(ok([]));
  backend.close.mockResolvedValue(false);
  setProject("/project-a");
  useProject.setState({ settings: null });
  useAgents.setState({
    loaded: true,
    tasks: new Map([["A", task("A")]]),
    entries: new Map([["A", []]]),
    providers: [provider],
    draft: { provider: "codex", config: {}, isolation: "local", base: null },
    composers: new Map(),
    sessionLocation: "editor",
    lastComposer: HOME,
    history: [],
    focus: null,
  });
});
afterEach(() => {
  cleanup();
  disconnect();
});

const paths = [
  { name: "queued message", key: "A", send: () => sendMessage("A", false), mock: backend.prompt },
  { name: "send now", key: "A", send: () => sendMessage("A", true), mock: backend.prompt },
  { name: "new task", key: HOME, send: () => startTask(), mock: backend.create },
];

describe.each(paths)("$name with unsaved documents", (path) => {
  afterEach(() => {
    backend.saveAll = undefined;
  });

  // The agent reads the files on disk: a selection sent from an unsaved editor must be there first.
  it("saves them before the agent gets the message", async () => {
    const order: string[] = [];
    backend.saveAll = vi.fn(async (opts) => {
      order.push(`save ${JSON.stringify(opts)}`);
    });
    path.mock.mockImplementationOnce(async () => {
      order.push("send");
      return ok(path.key === HOME ? task("created") : null);
    });
    updateComposer(path.key, { ...emptyDraft(), text: "explain this" });
    await path.send();
    expect(order).toEqual(['save {"skipUntitled":true}', "send"]);
  });
});

describe("new task agent", () => {
  it("starts with the agent the composer shows when the draft names a removed agent", async () => {
    updateDraft({ provider: "removed-agent" });
    updateComposer(HOME, { ...emptyDraft(), text: "hello" });
    backend.create.mockResolvedValueOnce(ok(task("created")));
    await startTask();
    expect(backend.create).toHaveBeenCalledWith(expect.objectContaining({ provider: "codex" }));
  });
});

describe.each(paths)("$name acknowledgement", (path) => {
  function begin() {
    const response = deferred();
    path.mock.mockReturnValueOnce(response.promise);
    const pending = path.send();
    return { ...response, pending };
  }
  const success = () => ok(path.key === HOME ? task("created") : null);
  // A session send clears its composer at once; a new task clears Home once it's created.
  const clearsAtOnce = path.key !== HOME;

  it.each([
    { name: "text", draft: { ...emptyDraft(), text: "hello" } },
    { name: "file only", draft: { ...emptyDraft(), files: [file("sent.ts")] } },
    { name: "image only", draft: { ...emptyDraft(), images: [image("sent.png")] } },
    { name: "text, files and images", draft: mixed() },
  ])("clears unchanged $name after success", async ({ draft }) => {
    updateComposer(path.key, draft);
    const response = begin();
    expect(path.mock).toHaveBeenCalledTimes(1);
    expect(composerDraft(path.key)).toEqual(clearsAtOnce ? emptyDraft() : draft);
    response.resolve(success());
    await response.pending;
    expect(composerDraft(path.key)).toEqual(emptyDraft());
  });

  it.each(["", " \n\t "])("does not send an empty draft (%j)", async (text) => {
    updateComposer(path.key, { text });
    await path.send();
    expect(path.mock).not.toHaveBeenCalled();
    expect(composerDraft(path.key).text).toBe(text);
  });

  it.each([
    { name: "replace text", patch: { text: "next prompt" } },
    { name: "append text", patch: { text: mixed().text + "and another instruction" } },
    { name: "delete text", patch: { text: "" } },
    { name: "whitespace edit", patch: { text: mixed().text + " " } },
    { name: "add file", patch: { files: [...mixed().files, file("next.ts")] } },
    { name: "remove file", patch: { files: [] } },
    { name: "replace file", patch: { files: [file("next.ts")] } },
    { name: "add image", patch: { images: [...mixed().images, image("next.png")] } },
    { name: "remove image", patch: { images: [] } },
    { name: "replace image", patch: { images: [image("next.png")] } },
    {
      name: "replace everything",
      patch: { text: "next prompt", files: [file("next.ts")], images: [image("next.png")] },
    },
  ])("keeps the newer draft after $name", async ({ patch }) => {
    updateComposer(path.key, mixed());
    const response = begin();
    updateComposer(path.key, patch);
    const next = structuredClone(composerDraft(path.key));
    response.resolve(success());
    await response.pending;
    expect(composerDraft(path.key)).toEqual(next);
  });

  it("keeps a new revision even when edits restore the submitted content", async () => {
    const submitted = mixed();
    updateComposer(path.key, submitted);
    const response = begin();
    updateComposer(path.key, { text: "temporary change" });
    updateComposer(path.key, submitted);
    response.resolve(success());
    await response.pending;
    expect(composerDraft(path.key)).toEqual(submitted);
  });

  it.each([false, true])("keeps current content after a command error (edited=%s)", async (edited) => {
    updateComposer(path.key, mixed());
    const response = begin();
    if (edited) updateComposer(path.key, { text: "unsent changes", images: [image("new.png")] });
    const next = structuredClone(composerDraft(path.key));
    const rejected = expect(response.pending).rejects.toThrow("send failed");
    response.resolve({ status: "error", error: { kind: "internal", message: "send failed" } });
    await rejected;
    if (!clearsAtOnce) expect(composerDraft(path.key)).toEqual(next);
    else if (!edited) expect(composerDraft(path.key)).toEqual(mixed());
    else
      expect(composerDraft(path.key)).toMatchObject({
        text: `${mixed().text}\nunsent changes`,
        files: mixed().files,
        images: [image("sent.png"), image("new.png")],
      });
  });

  it.each([false, true])("keeps current content after a transport error (edited=%s)", async (edited) => {
    updateComposer(path.key, mixed());
    const response = begin();
    if (edited) updateComposer(path.key, { files: [file("new.ts")] });
    const next = structuredClone(composerDraft(path.key));
    const rejected = expect(response.pending).rejects.toThrow("connection lost");
    response.reject(new Error("connection lost"));
    await rejected;
    if (!clearsAtOnce) expect(composerDraft(path.key)).toEqual(next);
    else
      expect(composerDraft(path.key)).toMatchObject({
        text: mixed().text,
        files: edited ? [file("sent.ts"), file("new.ts")] : mixed().files,
        images: mixed().images,
      });
  });

  it("clears only the submitted composer and keeps the last edited destination", async () => {
    updateComposer(path.key, mixed());
    const response = begin();
    updateComposer("B", { text: "another session", files: [file("other.ts")] });
    response.resolve(success());
    await response.pending;
    expect(composerDraft(path.key)).toEqual(emptyDraft());
    expect(composerDraft("B")).toEqual({ text: "another session", files: [file("other.ts")], images: [] });
    expect(useAgents.getState().lastComposer).toBe("B");
  });

  it("still clears when task status, provider or model settings change", async () => {
    updateComposer(path.key, mixed());
    const response = begin();
    updateDraft({ provider: "other", config: { model: "new-model", mode: "plan", effort: "high" } });
    useAgents.setState({
      providers: [],
      tasks: new Map([["A", { ...task("A"), status: "running", model: "new-model" }]]),
    });
    response.resolve(success());
    await response.pending;
    expect(composerDraft(path.key)).toEqual(emptyDraft());
  });

  it.each(["disconnect", "reconnect", "switch project", "switch away and back"])(
    "does not consume a retained draft after %s",
    async (change) => {
      updateComposer(path.key, mixed());
      const response = begin();
      disconnect();
      if (change.startsWith("switch")) setProject("/project-b");
      if (change === "switch away and back") {
        disconnect();
        setProject("/project-a");
      }
      if (change !== "disconnect") {
        backend.tauri = true;
        await connect();
      }
      response.resolve(success());
      await response.pending;
      expect(composerDraft(path.key)).toEqual(mixed());
    },
  );

  it("does not recreate a deleted composer", async () => {
    updateComposer(path.key, mixed());
    const response = begin();
    useAgents.setState({ composers: new Map() });
    response.resolve(success());
    await response.pending;
    expect(useAgents.getState().composers.has(path.key)).toBe(false);
  });

  it("does not consume a retained draft after replacing the connection without disconnecting", async () => {
    updateComposer(path.key, mixed());
    const response = begin();
    backend.tauri = true;
    await connect();
    response.resolve(success());
    await response.pending;
    expect(composerDraft(path.key)).toEqual(mixed());
  });

  it.each(["old first", "new first"])("handles overlapping submissions with %s", async (order) => {
    updateComposer(path.key, { text: "first" });
    const first = begin();
    updateComposer(path.key, { text: "second" });
    const second = begin();
    if (order === "old first") {
      first.resolve(success());
      await first.pending;
      expect(composerDraft(path.key).text).toBe(clearsAtOnce ? "" : "second");
      second.resolve(success());
      await second.pending;
    } else {
      second.resolve(success());
      await second.pending;
      updateComposer(path.key, { text: "third" });
      first.resolve(success());
      await first.pending;
    }
    expect(composerDraft(path.key).text).toBe(order === "old first" ? "" : "third");
  });

  it("keeps a third draft when both earlier acknowledgements arrive", async () => {
    updateComposer(path.key, { text: "first" });
    const first = begin();
    updateComposer(path.key, { text: "second" });
    const second = begin();
    updateComposer(path.key, { text: "third", images: [image("third.png")] });
    first.resolve(success());
    second.resolve(success());
    await Promise.all([first.pending, second.pending]);
    expect(composerDraft(path.key)).toEqual({ text: "third", files: [], images: [image("third.png")] });
  });

  it("sends the submitted payload and remembers only the submitted Home prompt", async () => {
    updateComposer(path.key, mixed());
    const response = begin();
    const prompt = { text: "submitted prompt", files: [file("sent.ts").path], images: mixed().images };
    if (path.key === HOME) expect(backend.create).toHaveBeenCalledWith(expect.objectContaining({ prompt }));
    else expect(backend.prompt).toHaveBeenCalledWith("A", prompt, path.name === "send now");
    updateComposer(path.key, { text: "not submitted", images: [] });
    response.resolve(success());
    await response.pending;
    expect(useAgents.getState().history).toEqual(path.key === HOME ? ["submitted prompt"] : []);
  });
});

describe("queued message actions", () => {
  const item = (id: string) => ({ id, prompt: { text: id, files: [], images: [] } });
  function showQueue() {
    useAgents.setState({
      tasks: new Map([["A", { ...task("A"), status: "running", queue: [item("first"), item("second")] }]]),
    });
    updateComposer("A", { text: "unsent draft" });
    render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("A"), data: { task: "A" } }} />);
    return within(screen.getByLabelText("Queued messages"));
  }

  describe("the send-now key in an empty composer", () => {
    const steering = { steer: true, images: true };
    function showRunning(agents: object, capabilities: object = steering) {
      useProject.setState({ settings: { agents } as never });
      useAgents.setState({
        tasks: new Map([
          ["A", { ...task("A"), status: "running", capabilities, queue: [item("first"), item("second")] }],
        ]),
      });
      render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("A"), data: { task: "A" } }} />);
      return screen.getByRole("textbox", { name: "Message" });
    }

    it.each([
      { agents: { sendWith: "enter", whileRunning: "queue" }, key: { metaKey: true } },
      { agents: { sendWith: "enter", whileRunning: "queue" }, key: { ctrlKey: true } },
      { agents: { sendWith: "enter", whileRunning: "steer" }, key: {} },
      { agents: { sendWith: "modEnter", whileRunning: "queue" }, key: { metaKey: true, shiftKey: true } },
      { agents: { sendWith: "modEnter", whileRunning: "steer" }, key: { metaKey: true } },
    ])("sends the oldest queued message with $agents.sendWith/$agents.whileRunning", async ({ agents, key }) => {
      backend.sendQueued.mockResolvedValue(ok(null));
      const box = showRunning(agents);
      fireEvent.keyDown(box, { key: "Enter", ...key });
      await waitFor(() => expect(backend.sendQueued).toHaveBeenCalledExactlyOnceWith("A", "first"));
      expect(backend.prompt).not.toHaveBeenCalled();
    });

    it.each([
      { name: "the queue key", agents: { whileRunning: "queue" }, capabilities: steering, keys: [{}] },
      {
        name: "steering without agent support",
        agents: { whileRunning: "steer" },
        capabilities: {},
        keys: [{}, { metaKey: true }],
      },
    ])("leaves the queue alone with $name", async ({ agents, capabilities, keys }) => {
      const box = showRunning(agents, capabilities);
      for (const key of keys) fireEvent.keyDown(box, { key: "Enter", ...key });
      await act(async () => {});
      expect(backend.sendQueued).not.toHaveBeenCalled();
      expect(backend.prompt).not.toHaveBeenCalled();
    });

    it("sends the draft instead when there is one", async () => {
      backend.prompt.mockResolvedValue(ok(null));
      const box = showRunning({ whileRunning: "queue" });
      typeIn(box, "typed");
      fireEvent.keyDown(box, { key: "Enter", metaKey: true });
      await waitFor(() =>
        expect(backend.prompt).toHaveBeenCalledWith("A", expect.objectContaining({ text: "typed" }), true),
      );
      expect(backend.sendQueued).not.toHaveBeenCalled();
    });

    it("reports a failure other than a queue already changed", async () => {
      backend.sendQueued.mockResolvedValueOnce({ status: "error", error: { kind: "outOfSync", message: "gone" } });
      const box = showRunning({ whileRunning: "queue" });
      fireEvent.keyDown(box, { key: "Enter", metaKey: true });
      await waitFor(() => expect(backend.sendQueued).toHaveBeenCalledTimes(1));
      await act(async () => {});
      expect(backend.notify).not.toHaveBeenCalled();
      backend.sendQueued.mockResolvedValueOnce({
        status: "error",
        error: { kind: "notFound", message: "missing task" },
      });
      fireEvent.keyDown(box, { key: "Enter", metaKey: true });
      await waitFor(() =>
        expect(backend.notify).toHaveBeenCalledWith(expect.objectContaining({ body: "IpcError: missing task" })),
      );
    });

    it("shows the key on the oldest queued message only", () => {
      showRunning({ sendWith: "enter", whileRunning: "queue" });
      const [first, second] = within(screen.getByLabelText("Queued messages")).getAllByRole("button", {
        name: "Send now",
      });
      expect(first).toHaveAttribute("aria-keyshortcuts", isMacHost() ? "⌘↵" : "Ctrl+↵");
      expect(second).not.toHaveAttribute("aria-keyshortcuts");
      typeIn(screen.getByRole("textbox", { name: "Message" }), "typed");
      expect(first).not.toHaveAttribute("aria-keyshortcuts");
    });
  });

  describe("messages waiting for the agent to pick them up", () => {
    function showWaiting() {
      useProject.setState({ settings: { agents: { sendWith: "enter", whileRunning: "steer" } } as never });
      useAgents.setState({
        tasks: new Map([
          [
            "A",
            {
              ...task("A"),
              status: "running",
              capabilities: { steer: true, images: true },
              steering: [item("waiting")],
              queue: [item("queued")],
            },
          ],
        ]),
      });
      render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("A"), data: { task: "A" } }} />);
      return within(screen.getByLabelText("Queued messages"));
    }

    it("come first and can only be sent now", () => {
      const queue = showWaiting();
      const waiting = queue.getByText("waiting");
      expect(waiting.compareDocumentPosition(queue.getByText("queued"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(queue.getByRole("img", { name: "Waiting for the agent to pick it up" })).toBeInTheDocument();
      const [sendWaiting, sendQueued] = queue.getAllByRole("button", { name: "Send now" });
      expect(sendWaiting).toHaveAttribute("aria-keyshortcuts", "↵");
      expect(sendQueued).not.toHaveAttribute("aria-keyshortcuts");
      expect(queue.getAllByRole("button", { name: "Edit" })).toHaveLength(1);
      expect(queue.getAllByRole("button", { name: "Remove" })).toHaveLength(1);
    });

    it("are sent now from their row or with the send-now key, oldest first", async () => {
      backend.sendQueued.mockResolvedValue(ok(null));
      const queue = showWaiting();
      fireEvent.click(queue.getAllByRole("button", { name: "Send now" })[0]!);
      await waitFor(() => expect(backend.sendQueued).toHaveBeenCalledExactlyOnceWith("A", "waiting"));
      fireEvent.keyDown(screen.getByRole("textbox", { name: "Message" }), { key: "Enter" });
      await waitFor(() => expect(backend.sendQueued).toHaveBeenCalledTimes(2));
      expect(backend.sendQueued).toHaveBeenLastCalledWith("A", "waiting");
      expect(backend.prompt).not.toHaveBeenCalled();
    });
  });

  it("sends rather than queues while only subagents work, with Stop still offered", () => {
    useAgents.setState({ tasks: new Map([["A", { ...task("A"), status: "running", turnEnded: true }]]) });
    updateComposer("A", { text: "follow up" });
    render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("A"), data: { task: "A" } }} />);
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
  });

  it("labels an attachment-only message as queued", () => {
    const queued = {
      id: "image-only",
      prompt: { text: "[Image #1]", files: [], images: [{ ...image("queued.png"), inlineNumber: 1 }] },
    };
    useAgents.setState({ tasks: new Map([["A", { ...task("A"), status: "running", queue: [queued] }]]) });
    render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("A"), data: { task: "A" } }} />);
    const queue = within(screen.getByLabelText("Queued messages"));
    expect(queue.getByText("Queued")).toBeInTheDocument();
    expect(queue.queryByText("[Image #1]")).not.toBeInTheDocument();
    expect(queue.getByRole("button", { name: "Edit" })).toBeEnabled();
  });

  it("shows a queued row's provider prefix only when it hands off to a different agent", () => {
    useAgents.setState({
      providers: [provider, { ...provider, id: "claude", name: "Claude Code" }],
      tasks: new Map([
        [
          "A",
          {
            ...task("A"),
            provider: "codex",
            status: "running",
            queue: [
              { id: "q1", prompt: { text: "same agent", files: [], images: [], targetProvider: "codex" } },
              { id: "q2", prompt: { text: "switch to claude", files: [], images: [], targetProvider: "claude" } },
              { id: "q3", prompt: { text: "stay on claude", files: [], images: [], targetProvider: "claude" } },
              { id: "q4", prompt: { text: "back to codex", files: [], images: [], targetProvider: "codex" } },
            ],
          },
        ],
      ]),
    });
    render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("A"), data: { task: "A" } }} />);
    const queue = within(screen.getByLabelText("Queued messages"));
    expect(queue.getByText("same agent").textContent).toBe("same agent");
    expect(queue.getByText(/switch to claude/).textContent).toBe("Claude Code · switch to claude");
    expect(queue.getByText("stay on claude").textContent).toBe("stay on claude");
    expect(queue.getByText(/back to codex/).textContent).toBe("Codex · back to codex");
  });

  it("locks only the pending row and leaves the draft alone when another turn takes it", async () => {
    const response = deferred();
    backend.unqueue.mockReturnValue(response.promise);
    const queue = showQueue();
    fireEvent.click(queue.getAllByRole("button", { name: "Edit" })[0]!);
    for (const name of ["Send now", "Edit", "Remove"]) {
      const [first, second] = queue.getAllByRole("button", { name });
      expect(first).toBeDisabled();
      expect(second).toBeEnabled();
      fireEvent.click(first!);
    }
    expect(backend.unqueue).toHaveBeenCalledTimes(1);
    expect(backend.sendQueued).not.toHaveBeenCalled();
    await act(async () => {
      useAgents.setState({ tasks: new Map([["A", { ...task("A"), queue: [item("second")] }]]) });
      response.resolve({ status: "error", error: { kind: "outOfSync", message: "Message is no longer queued" } });
    });
    expect(queue.queryByText("first")).not.toBeInTheDocument();
    expect(composerDraft("A").text).toBe("unsent draft");
    expect(backend.notify).not.toHaveBeenCalled();
  });

  it("still reports a missing task and allows another action after a real failure", async () => {
    backend.sendQueued.mockResolvedValue({ status: "error", error: { kind: "notFound", message: "missing task" } });
    const queue = showQueue();
    fireEvent.click(queue.getAllByRole("button", { name: "Send now" })[0]!);
    await waitFor(() =>
      expect(backend.notify).toHaveBeenCalledWith(expect.objectContaining({ body: "IpcError: missing task" })),
    );
    backend.unqueue.mockResolvedValue(ok(item("first")));
    fireEvent.click(queue.getAllByRole("button", { name: "Edit" })[0]!);
    await waitFor(() => expect(composerDraft("A").text).toBe("first"));
    expect(screen.getByText("Editing queued message")).toBeInTheDocument();
    expect(screen.getByText(/Draft preserved/)).toBeInTheDocument();

    backend.prompt.mockResolvedValue(ok(null));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(composerDraft("A").text).toBe("unsent draft"));
    expect(backend.prompt).toHaveBeenCalledWith("A", item("first").prompt, false);
  });

  it("restores a preserved draft after sending an edited queued message and supports Alt+Up", async () => {
    const withAttachments = {
      id: "second",
      prompt: {
        text: "[Image #1] @a.ts:2-4 second queued @teammate",
        files: ["/project-a/a.ts"],
        images: [{ ...image("queued.png"), inlineNumber: 1 }],
      },
    };
    useAgents.setState({
      tasks: new Map([["A", { ...task("A"), queue: [item("first"), withAttachments] }]]),
    });
    updateComposer("A", { text: "in progress draft" });
    render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("A"), data: { task: "A" } }} />);

    const queue = within(screen.getByLabelText("Queued messages"));
    expect(queue.getByText("second queued @teammate")).toHaveAttribute("title", "second queued @teammate");
    expect(queue.queryByLabelText("2 attachments")).not.toBeInTheDocument();
    backend.unqueue.mockResolvedValueOnce(ok(withAttachments));
    backend.prompt.mockResolvedValueOnce(ok(null));
    fireEvent.click(queue.getAllByRole("button", { name: "Edit" })[1]!);
    await waitFor(() => expect(composerDraft("A").text).toBe(withAttachments.prompt.text));

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(composerDraft("A").text).toBe("in progress draft"));
    expect(backend.prompt).toHaveBeenLastCalledWith("A", withAttachments.prompt, false);

    // Alt+Up at the start of an empty composer edits the most recently queued item.
    act(() => updateComposer("A", emptyDraft()));
    backend.unqueue.mockResolvedValueOnce(ok(withAttachments));
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.keyDown(box, { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(backend.unqueue).toHaveBeenCalledTimes(2));
    expect(backend.unqueue).toHaveBeenLastCalledWith("A", "second");
    await waitFor(() => expect(composerDraft("A").text).toBe(withAttachments.prompt.text));
  });

  it.each([
    ["is idle", { status: "ready" as const }],
    ["waits for its subagents", { status: "running" as const, turnEnded: true }],
  ])("re-queues a prior edited item and avoids executing on cancel once the task %s", async (_, ended) => {
    const queue = showQueue();
    backend.unqueue.mockResolvedValueOnce(ok(item("first")));
    fireEvent.click(queue.getAllByRole("button", { name: "Edit" })[0]!);
    await waitFor(() => expect(composerDraft("A").text).toBe("first"));

    // Editing a second queued item while the first is open must re-queue the first item first.
    backend.unqueue.mockResolvedValueOnce(ok(item("second")));
    backend.prompt.mockResolvedValueOnce(ok(null));
    fireEvent.click(queue.getAllByRole("button", { name: "Edit" })[1]!);
    await waitFor(() => expect(composerDraft("A").text).toBe("second"));
    expect(backend.prompt).toHaveBeenCalledWith("A", item("first").prompt, false);

    // If the turn ends while editing, Cancel must NOT start a new turn.
    backend.prompt.mockClear();
    act(() => {
      useAgents.setState({
        tasks: new Map([["A", { ...task("A"), ...ended, queue: [] }]]),
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(composerDraft("A").text).toBe("unsent draft"));
    expect(backend.prompt).not.toHaveBeenCalled();
    expect(useAgents.getState().queuedEdits.has("A")).toBe(false);
  });
});

describe("composer UI during submission", () => {
  it("withdraws the preview on rejection and keeps the newer draft", async () => {
    const response = deferred();
    backend.prompt.mockReturnValue(response.promise);
    updateComposer("A", mixed());
    const result = sendMessage("A", false);
    expect(useAgents.getState().pendingPrompts.get("A")).toMatchObject({
      text: "submitted prompt",
      attachments: ["sent.ts", "sent.png"],
      images: [image("sent.png")],
    });
    expect(useAgents.getState().entries.get("A")).toEqual([]);
    updateComposer("A", { text: "Newer draft" });
    response.reject(new Error("Send failed"));
    await expect(result).rejects.toThrow("Send failed");
    expect(useAgents.getState().pendingPrompts.has("A")).toBe(false);
    expect(composerDraft("A").text).toBe("  submitted prompt  \nNewer draft");
  });

  it("shows a queued send only in the queue, even if the idle status was stale", async () => {
    backend.prompt.mockResolvedValue(ok(null));
    updateComposer("A", { text: "follow up" });
    await sendMessage("A", false);
    const running = {
      ...task("A"),
      status: "running" as const,
      queue: [{ id: "queued", prompt: { text: "follow up", files: [], images: [] } }],
    };
    useAgents.setState({ tasks: new Map([["A", running]]) });
    expect(useAgents.getState().pendingPrompts.has("A")).toBe(false);
    updateComposer("A", { text: "another follow up" });
    await sendMessage("A", false);
    expect(useAgents.getState().pendingPrompts.has("A")).toBe(false);
    expect(useAgents.getState().entries.get("A")).toEqual([]);
  });

  it("loads the first prompt recorded before task creation was acknowledged", async () => {
    const created = { ...task("created"), provider: "claude", status: "starting" as const };
    backend.create.mockResolvedValue(ok(created));
    backend.entries.mockResolvedValue(ok([{ type: "user", text: "Initial request", attachments: [], steered: false }]));
    updateComposer(HOME, { text: "Initial request" });
    await startTask();
    render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey(created.id), data: { task: created.id } }} />);
    expect(await screen.findByText("Initial request", { exact: true })).toBeVisible();
    expect(backend.entries).toHaveBeenCalledWith(created.id, null);
  });

  it("keeps typing and attachments in the session after Send completes", async () => {
    const response = deferred();
    backend.prompt.mockReturnValue(response.promise);
    render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("A"), data: { task: "A" } }} />);
    const box = screen.getByRole("textbox", { name: "Message" });
    typeIn(box, "sent message");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(backend.prompt).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(box).toHaveAttribute("contenteditable", "true");
    typeIn(box, "next unsent message");
    act(() => updateComposer("A", { files: [file("next.ts")], images: [image("next.png")] }));
    await act(async () => response.resolve(ok(null)));
    expect(textOf(box)).toBe("next unsent message");
    expect(composerDraft("A").files).toEqual([file("next.ts")]);
    expect(composerDraft("A").images).toEqual([image("next.png")]);
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("names the task's agent under the composer", () => {
    render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("A"), data: { task: "A" } }} />);
    expect(screen.getByTitle("Codex")).toHaveTextContent("Codex");
  });

  it("clears the session composer as soon as Send is pressed", async () => {
    const response = deferred();
    backend.prompt.mockReturnValue(response.promise);
    render(<SessionEditor input={{ kind: SESSION_KIND, key: sessionKey("A"), data: { task: "A" } }} />);
    const box = screen.getByRole("textbox", { name: "Message" });
    typeIn(box, "sent message");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(textOf(box)).toBe("");
    await act(async () => response.resolve(ok(null)));
    expect(textOf(box)).toBe("");
  });

  it("puts a session message back when the connection drops before Send is acknowledged", () => {
    backend.prompt.mockReturnValue(new Promise(() => {}));
    updateComposer("A", mixed());
    void sendMessage("A", false);
    expect(composerDraft("A")).toEqual(emptyDraft());
    disconnect();
    expect(composerDraft("A")).toEqual(mixed());
  });

  it("keeps the next Home draft when task creation succeeds and opens the created task", async () => {
    const response = deferred();
    backend.create.mockReturnValue(response.promise);
    backend.close.mockResolvedValue(true);
    const home = render(<HomeEditor />);
    const box = screen.getByRole("textbox");
    typeIn(box, "submitted task");
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => expect(backend.create).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Starting…" })).toBeDisabled();
    typeIn(box, "next unsent task");
    await act(async () => response.resolve(ok(task("created"))));
    expect(backend.close).toHaveBeenCalledWith(HOME_KEY);
    expect(backend.open).toHaveBeenCalledWith(
      { kind: SESSION_KIND, key: sessionKey("created"), data: { task: "created", title: "created" } },
      { focus: true },
    );
    home.unmount();
    render(<HomeEditor />);
    expect(textOf(screen.getByRole("textbox"))).toBe("next unsent task");
    expect(useAgents.getState().history).toEqual(["submitted task"]);
  });

  it("does not leak stale draft.worktreePath when HomeEditor starts with no selected worktree and clears worktreePath after creation", async () => {
    backend.create.mockResolvedValue(ok(task("created-wt")));
    backend.close.mockResolvedValue(true);
    const prevProject = useProject.getState().project;
    useProject.setState({ project: { ...(prevProject ?? { root: "/project-a", name: "a" }), isGit: true } as never });
    try {
      useAgents.setState((s) => ({
        draft: {
          ...s.draft,
          isolation: "worktree",
          isolationChosen: true,
          base: "main",
          worktreePath: "/stale/deleted-worktree",
        },
      }));
      render(<HomeEditor />);
      const box = screen.getByRole("textbox");
      typeIn(box, "start in new worktree");
      fireEvent.click(screen.getByRole("button", { name: "Start" }));
      await waitFor(() => expect(backend.create).toHaveBeenCalledTimes(1));
      expect(backend.create).toHaveBeenCalledWith(
        expect.objectContaining({
          isolation: "worktree",
          base: "main",
          worktreePath: null,
        }),
      );
      expect(useAgents.getState().draft.worktreePath).toBeNull();
    } finally {
      useProject.setState({ project: prevProject });
    }
  });
});
