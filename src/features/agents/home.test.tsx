import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/platform/ipc", async (original) => ({
  ...(await original<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
}));

vi.mock("@tauri-apps/api/path", () => ({ homeDir: () => Promise.resolve("/Users/dev/") }));

// `home.ts` caches the directory for the whole module: each test starts from a fresh one.
async function load() {
  vi.resetModules();
  const [home, remote] = await Promise.all([import("./home"), import("@/platform/remote")]);
  return { ...home, useRemote: remote.useRemote };
}

describe("useAgentsHomeDir", () => {
  it("starts with the directory once it has been resolved", async () => {
    const { useAgentsHomeDir } = await load();
    const first = renderHook(() => useAgentsHomeDir());
    expect(first.result.current).toBeNull();
    await waitFor(() => expect(first.result.current).toBe("/Users/dev"));

    const later = renderHook(() => useAgentsHomeDir());
    expect(later.result.current).toBe("/Users/dev");
  });

  it("returns the directory after a window leaves remote mode", async () => {
    const { useAgentsHomeDir, loadHomeDir, useRemote } = await load();
    useRemote.setState({ session: {} as never });
    const hook = renderHook(() => useAgentsHomeDir());
    expect(hook.result.current).toBeNull();
    await act(() => loadHomeDir());
    act(() => useRemote.setState({ session: null }));
    expect(hook.result.current).toBe("/Users/dev");
  });
});
