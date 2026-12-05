import { describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import type { AgentTask } from "@/bindings";
import { resolveAgentSettings } from "./agentSettings";
import { clearCrossTasksMirror, useCrossTasksSubscription } from "./crossTasks";

const backend = vi.hoisted(() => ({
  subscribe: vi.fn(async () => ({ status: "ok", data: [] })),
  unsubscribe: vi.fn(async () => ({ status: "ok", data: null })),
  allTasks: vi.fn(async () => ({ status: "ok", data: [] as AgentTask[] })),
}));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage = () => {};
  },
}));
vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  commands: {
    agentSubscribeAll: backend.subscribe,
    agentUnsubscribeAll: backend.unsubscribe,
    agentAllTasks: backend.allTasks,
  },
}));

function Consumer({ enabled = true }: { enabled?: boolean }) {
  useCrossTasksSubscription(enabled);
  return null;
}

describe("cross-project mirror channel lifecycle", () => {
  it("subscribes once while any consumer is live, unsubscribes when the last one leaves", async () => {
    clearCrossTasksMirror();
    backend.subscribe.mockClear();
    backend.unsubscribe.mockClear();
    const first = render(<Consumer />);
    await act(async () => {});
    expect(backend.subscribe).toHaveBeenCalledTimes(1);
    // A second consumer shares the one channel.
    const second = render(<Consumer />);
    await act(async () => {});
    expect(backend.subscribe).toHaveBeenCalledTimes(1);
    expect(backend.unsubscribe).not.toHaveBeenCalled();
    first.unmount();
    await act(async () => {});
    expect(backend.unsubscribe).not.toHaveBeenCalled();
    second.unmount();
    await act(async () => {});
    expect(backend.unsubscribe).toHaveBeenCalledTimes(1);
    // A later consumer re-subscribes cleanly.
    render(<Consumer />);
    await act(async () => {});
    expect(backend.subscribe).toHaveBeenCalledTimes(2);
  });

  it("pays nothing while disabled and detaches a subscribe that resolved after the last unmount", async () => {
    clearCrossTasksMirror();
    backend.subscribe.mockClear();
    backend.unsubscribe.mockClear();
    const { unmount } = render(<Consumer enabled={false} />);
    await act(async () => {});
    expect(backend.subscribe).not.toHaveBeenCalled();
    unmount();
    expect(backend.unsubscribe).not.toHaveBeenCalled();

    // Subscribe resolves only after the consumer is gone: the channel is detached then.
    let resolveSubscribe!: (value: unknown) => void;
    backend.subscribe.mockImplementationOnce(() => new Promise((r) => (resolveSubscribe = r)) as never);
    const mounted = render(<Consumer />);
    await act(async () => {});
    // Unmount while the subscribe is still in flight: cleanup detaches immediately.
    mounted.unmount();
    expect(backend.unsubscribe).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSubscribe({ status: "ok", data: [] });
    });
    // The late resolution must not detach a second time.
    expect(backend.unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe("placement settings resolution", () => {
  it("defaults partial placement objects the same way registration and the watcher read them", () => {
    const resolved = resolveAgentSettings({ placement: { topMenu: undefined, panel: undefined } } as never).placement;
    expect(resolved).toEqual({ topMenu: "left-before-project", panel: "left" });
    expect(resolveAgentSettings(null).placement).toEqual(resolved);
  });
});
