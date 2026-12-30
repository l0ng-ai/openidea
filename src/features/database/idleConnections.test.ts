import { afterEach, expect, it, vi } from "vitest";
import type { DataSource } from "@/platform/ipc";
import { connect, useDatabase, watchIdleConnections } from "./store";

const backend = vi.hoisted(() => ({ connect: vi.fn(), disconnect: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    commands: { ...actual.commands, dbConnect: backend.connect, dbDisconnect: backend.disconnect },
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("disconnects an idle connection in a hidden window, and has no timer without a connection", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const ok = { status: "ok", data: null };
  backend.connect.mockResolvedValue(ok);
  backend.disconnect.mockResolvedValue(ok);
  useDatabase.setState({
    sources: [{ id: "a", name: "a", options: { autoDisconnectSecs: 60 } } as unknown as DataSource],
    connected: new Set(),
  });
  const stop = watchIdleConnections();
  expect(vi.getTimerCount()).toBe(0);

  await connect("a");
  expect([...useDatabase.getState().connected]).toEqual(["a"]);
  await vi.advanceTimersByTimeAsync(50_000);
  expect(backend.disconnect).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(backend.disconnect).toHaveBeenCalledOnce();
  expect(useDatabase.getState().connected.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  stop();
});
