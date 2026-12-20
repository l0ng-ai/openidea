import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands, type AgentTask } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { PaneShownProvider } from "@/ui/paneShown";
import { useClaudeStatusline } from "./useClaudeStatusline";

const response = (text: string | null, refreshIntervalSeconds: number | null = null) =>
  ({ status: "ok", data: { text, refreshIntervalSeconds } }) as const;

let nextTask = 0;

function project(trusted = true, enabled = true, root = "/project") {
  const settings = { agents: { showClaudeStatusLine: enabled } };
  useProject.setState({ project: { root, name: "project", isGit: false, trusted, settings }, settings });
}

function defer() {
  let resolve!: (value: ReturnType<typeof response>) => void;
  const promise = new Promise<ReturnType<typeof response>>((done) => {
    resolve = done;
  });
  vi.mocked(commands.agentStatusline).mockReturnValueOnce(promise);
  return (text: string | null, interval?: number) =>
    act(async () => {
      resolve(response(text, interval));
    });
}

async function advance(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe.each(["claude", "claude-acp"])("useClaudeStatusline for %s", (provider) => {
  let task: AgentTask;
  let focused: boolean;
  let shown: boolean;

  function mount() {
    return renderHook((current: AgentTask) => useClaudeStatusline(current), {
      initialProps: task,
      wrapper: ({ children }: { children: ReactNode }) => (
        <PaneShownProvider value={shown}>{children}</PaneShownProvider>
      ),
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    focused = shown = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    vi.spyOn(commands, "agentStatusline").mockResolvedValue(response("ready"));
    vi.spyOn(commands, "cancelRequest").mockResolvedValue(undefined);
    project();
    task = {
      id: String(++nextTask),
      title: "one",
      provider,
      status: "ready",
      isolation: "local",
      model: "sonnet",
      cwd: "/project",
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
    };
  });

  afterEach(() => {
    cleanup();
    useProject.setState({ project: null, settings: null });
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("retries a failed command from its start time and stops on a reply without an interval", async () => {
    const finish = defer();
    const { result } = mount();
    await advance(2000);
    await finish(null, 5);
    expect(result.current.text).toBeNull();
    await advance(2999);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(result.current.text).toBe("ready");
    await advance(30000);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
  });

  it.each(["ready", "failed", "limited"] as const)(
    "updates after a turn ends in %s, never for NeedsInput alone",
    async (status) => {
      task.status = "running";
      const { rerender } = mount();
      await advance(6000);
      rerender({ ...task, status: "needsInput" });
      await advance(6000);
      rerender({ ...task, status: "needsInput", updatedMs: 100 });
      await advance();
      expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
      rerender({ ...task, status });
      await advance();
      expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
    },
  );

  it("combines model, effort, turn and timer updates and keeps the old text while refreshing", async () => {
    vi.mocked(commands.agentStatusline).mockResolvedValueOnce(response("old", 5));
    const { rerender, result } = mount();
    await advance(1000);
    const finish = defer();
    const model = { ...task, model: "opus" };
    rerender(model);
    rerender({ ...model, status: "running" });
    rerender({ ...model, status: "ready" });
    const config: AgentTask["config"] = [
      {
        id: "effort",
        category: "thought_level",
        current: "high",
        values: [],
        via: "option",
        name: "Effort",
        description: null,
      },
    ];
    rerender({ ...model, config });
    await advance(3999);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
    expect(result.current.text).toBe("old");
    await finish("new");
    expect(result.current.text).toBe("new");
    await advance(5000);
    rerender({ ...model, config: [{ ...config[0]!, current: "low" }] });
    await advance();
    expect(commands.agentStatusline).toHaveBeenCalledTimes(3);
  });

  it("pauses while blurred or hidden and catches up once when shown and focused", async () => {
    vi.mocked(commands.agentStatusline).mockResolvedValue(response("line", 5));
    const { rerender } = mount();
    await advance(1000);
    focused = false;
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await advance(20000);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
    shown = false;
    rerender(task);
    focused = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await advance(10000);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
    shown = true;
    rerender(task);
    await advance();
    expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
    await advance(4999);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
  });

  it("shares one request across splits and preserves the minimum on reopening", async () => {
    const first = mount();
    const second = mount();
    await advance(1000);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
    expect(second.result.current.text).toBe("ready");
    first.unmount();
    second.unmount();
    const reopened = mount();
    await advance(3999);
    expect(reopened.result.current.text).toBe("ready");
    await advance(1);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
  });

  it("keeps an event queued when the pending response has no refresh interval", async () => {
    const finish = defer();
    const { rerender } = mount();
    await advance(1000);
    rerender({ ...task, model: "opus" });
    await finish("first");
    await advance(3999);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
  });

  it("waits for document visibility before the first request", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    mount();
    await advance(10000);
    expect(commands.agentStatusline).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await advance();
    expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
  });

  it("does not poll a Codex task and resets when the Claude provider changes", async () => {
    const claude = task;
    task = { ...task, provider: "codex" };
    const { rerender, result } = mount();
    await advance(10000);
    expect(commands.agentStatusline).not.toHaveBeenCalled();
    rerender(claude);
    await advance();
    expect(result.current.text).toBe("ready");
    rerender({ ...claude, provider: provider === "claude" ? "claude-acp" : "claude" });
    expect(result.current.text).toBeNull();
    await advance(4999);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
  });

  it("shows the last text at once after the composer remounts and drops it when the project changes", async () => {
    const first = mount();
    await advance();
    expect(first.result.current.text).toBe("ready");
    first.unmount();
    const second = mount();
    expect(second.result.current.text).toBe("ready");
    expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
    second.unmount();
    project(true, true, "/other");
    const third = mount();
    expect(third.result.current.text).toBeNull();
  });

  it("cancels a replaced request and ignores its late reply for the same task", async () => {
    const finish = defer();
    const { rerender, result } = mount();
    await advance(5000);
    const id = vi.mocked(commands.agentStatusline).mock.calls[0]![2];
    rerender({ ...task, model: "opus" });
    await advance();
    expect(commands.cancelRequest).toHaveBeenCalledWith(id);
    await finish("stale", 5);
    expect(result.current.text).toBe("ready");
    await advance(10000);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
  });

  it("ignores a late reply after switching tasks or projects", async () => {
    const finish = defer();
    const { rerender, result } = mount();
    await advance();
    const other = { ...task, id: "other-" + task.id };
    const finishOther = defer();
    rerender(other);
    await advance();
    expect(commands.agentStatusline).toHaveBeenLastCalledWith(other.id, null, expect.any(Number));
    await finish("wrong task");
    expect(result.current.text).toBeNull();
    act(() => project(true, true, "/elsewhere"));
    await advance();
    await finishOther("wrong project");
    expect(result.current.text).toBe("ready");
    expect(commands.cancelRequest).toHaveBeenCalledTimes(2);
  });

  it.each(["archive", "trust", "setting", "provider", "close"])("clears text and cancels on %s", async (reason) => {
    vi.mocked(commands.agentStatusline).mockResolvedValueOnce(response("line", 5));
    const { result, unmount, rerender } = mount();
    await advance();
    const finish = defer();
    await advance(5000);
    expect(result.current.text).toBe("line");
    if (reason === "archive") rerender({ ...task, status: "archived" });
    if (reason === "trust") act(() => project(false));
    if (reason === "setting") act(() => project(true, false));
    if (reason === "provider") rerender({ ...task, provider: "codex" });
    if (reason === "close") unmount();
    expect(commands.cancelRequest).toHaveBeenCalledTimes(1);
    await finish("stale", 5);
    await advance(15000);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
    if (reason !== "close") expect(result.current.text).toBeNull();
  });

  it("starts automatically after trust and permission are granted and throttles re-enabling", async () => {
    project(false);
    const { result } = mount();
    await advance(5000);
    act(() => project(true, false));
    await advance(5000);
    expect(commands.agentStatusline).not.toHaveBeenCalled();
    act(() => project());
    await advance(1000);
    expect(result.current.text).toBe("ready");
    act(() => project(false));
    act(() => project());
    await advance(3999);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(commands.agentStatusline).toHaveBeenCalledTimes(2);
  });
});
