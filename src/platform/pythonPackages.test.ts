import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  sdkPythonPackages: vi.fn(),
  cancelRequest: vi.fn(),
}));
vi.mock("./ipc", async (original) => {
  const real = await original<typeof import("./ipc")>();
  return { ...real, commands: { ...real.commands, ...ipc } };
});

const { usePythonPackages } = await import("./pythonPackages");

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const PACKAGES = [{ name: "requests", version: "2.31.0" }];
const pending = () => new Promise(() => {});

describe("usePythonPackages", () => {
  beforeEach(() => {
    ipc.sdkPythonPackages.mockReset();
    ipc.cancelRequest.mockReset();
    ipc.cancelRequest.mockResolvedValue(undefined);
  });
  afterEach(() => cleanup());

  it("cancels the pending package list when the interpreter changes", () => {
    ipc.sdkPythonPackages.mockImplementation(pending);
    const { rerender, unmount } = renderHook(({ python }) => usePythonPackages(python), {
      initialProps: { python: "/venv/a/python" },
    });
    expect(ipc.sdkPythonPackages).toHaveBeenCalledTimes(1);
    const firstId = ipc.sdkPythonPackages.mock.calls[0]![2];
    expect(ipc.sdkPythonPackages.mock.calls[0]!.slice(0, 2)).toEqual(["/venv/a/python", false]);
    rerender({ python: "/venv/b/python" });
    expect(ipc.cancelRequest).toHaveBeenCalledTimes(1);
    expect(ipc.cancelRequest).toHaveBeenCalledWith(firstId);
    expect(ipc.sdkPythonPackages).toHaveBeenCalledTimes(2);
    const secondId = ipc.sdkPythonPackages.mock.calls[1]![2];
    expect(secondId).not.toBe(firstId);
    expect(ipc.cancelRequest).not.toHaveBeenCalledWith(secondId);
    unmount();
    expect(ipc.cancelRequest.mock.calls.map(([id]) => id)).toEqual([firstId, secondId]);
  });

  it("cancels the pending package list on unmount", () => {
    ipc.sdkPythonPackages.mockImplementation(pending);
    const { unmount } = renderHook(() => usePythonPackages("/venv/a/python"));
    const id = ipc.sdkPythonPackages.mock.calls[0]![2];
    expect(ipc.cancelRequest).not.toHaveBeenCalled();
    unmount();
    expect(ipc.cancelRequest).toHaveBeenCalledWith(id);
  });

  it("gives the outdated check its own request and cancels only that one", async () => {
    ipc.sdkPythonPackages.mockImplementation((_python: string, outdated: boolean) =>
      outdated ? pending() : Promise.resolve(ok(PACKAGES)),
    );
    const { result, unmount } = renderHook(() => usePythonPackages("/venv/a/python"));
    await waitFor(() => expect(ipc.sdkPythonPackages).toHaveBeenCalledTimes(2));
    const listId = ipc.sdkPythonPackages.mock.calls[0]![2];
    const checkId = ipc.sdkPythonPackages.mock.calls[1]![2];
    expect(ipc.sdkPythonPackages.mock.calls[1]!.slice(0, 2)).toEqual(["/venv/a/python", true]);
    expect(checkId).not.toBe(listId);
    expect(result.current.packages).toEqual(PACKAGES);
    expect(ipc.cancelRequest).not.toHaveBeenCalled();
    unmount();
    expect(ipc.cancelRequest).toHaveBeenCalledTimes(1);
    expect(ipc.cancelRequest).toHaveBeenCalledWith(checkId);
    expect(ipc.cancelRequest).not.toHaveBeenCalledWith(listId);
  });

  it("does not cancel requests that already finished", async () => {
    ipc.sdkPythonPackages.mockImplementation((_python: string, outdated: boolean) =>
      Promise.resolve(ok(outdated ? [] : PACKAGES)),
    );
    const { result, unmount } = renderHook(() => usePythonPackages("/venv/a/python"));
    await waitFor(() => expect(result.current.newer).toEqual(new Map()));
    unmount();
    expect(ipc.cancelRequest).not.toHaveBeenCalled();
  });
});
