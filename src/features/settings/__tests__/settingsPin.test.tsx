import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({ pin: vi.fn(), native: true, notify: vi.fn() }));
vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => ipc.native, commands: { ...actual.commands, windowSettingsPin: ipc.pin } };
});
vi.mock("@/workbench/contributions", async (original) => {
  const actual = await original<typeof import("@/workbench/contributions")>();
  return { ...actual, notifications: () => ({ notify: ipc.notify }) };
});
import { useSettingsPin } from "../window/useSettingsPin";

const ok = (data: boolean) => ({ status: "ok", data });
function deferred() {
  let resolve!: (value: ReturnType<typeof ok>) => void;
  const promise = new Promise<ReturnType<typeof ok>>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  ipc.pin.mockReset();
  ipc.notify.mockReset();
  ipc.native = true;
});

describe("Settings window pin", () => {
  it("reads native state and ignores a stale read from before a toggle", async () => {
    ipc.pin.mockResolvedValueOnce(ok(true));
    const { result } = renderHook(useSettingsPin);
    await waitFor(() => expect(result.current.pinned).toBe(true));
    const stale = deferred();
    ipc.pin.mockReturnValueOnce(stale.promise);
    act(() => window.dispatchEvent(new Event("focus")));
    const change = deferred();
    ipc.pin.mockReturnValueOnce(change.promise);
    let changed!: Promise<void>;
    act(() => {
      changed = result.current.toggle();
      void result.current.toggle();
      window.dispatchEvent(new Event("focus"));
    });
    expect(result.current.busy).toBe(true);
    expect(result.current.pinned).toBe(true);
    expect(ipc.pin.mock.calls.map(([desired]) => desired)).toEqual([null, null, false]);
    await act(async () => {
      change.resolve(ok(false));
      await changed;
    });
    await act(async () => stale.resolve(ok(true)));
    expect(result.current.pinned).toBe(false);
    expect(result.current.busy).toBe(false);
  });

  it("refreshes a hidden-window initial read when it gets focus", async () => {
    ipc.pin.mockResolvedValueOnce(ok(false)).mockResolvedValueOnce(ok(true));
    const { result } = renderHook(useSettingsPin);
    await waitFor(() => expect(result.current.pinned).toBe(false));
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(result.current.pinned).toBe(true));
  });

  it("uses actual owner after a failed mutation and does not pretend success", async () => {
    ipc.pin
      .mockResolvedValueOnce(ok(true))
      .mockRejectedValueOnce(new Error("native error"))
      .mockResolvedValueOnce(ok(true));
    const { result } = renderHook(useSettingsPin);
    await waitFor(() => expect(result.current.pinned).toBe(true));
    await act(() => result.current.toggle());
    expect(result.current.pinned).toBe(true);
    expect(result.current.busy).toBe(false);
    expect(ipc.pin.mock.calls.map(([desired]) => desired)).toEqual([null, false, null]);
    expect(ipc.notify).toHaveBeenCalledOnce();
  });

  it("does not invoke native ownership outside the desktop", () => {
    ipc.native = false;
    const { result } = renderHook(useSettingsPin);
    expect(result.current.available).toBe(false);
    expect(ipc.pin).not.toHaveBeenCalled();
  });
});
