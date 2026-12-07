import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Profile } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({ collect: vi.fn(), notify: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  call: async <T,>(p: Promise<{ status: "ok"; data: T } | { status: "error"; error: unknown }>) => {
    const r = await p;
    if (r.status === "error") throw new Error(String(r.error));
    return r.data;
  },
  commands: { profilerCollect: ipc.collect },
}));

vi.mock("@/workbench/contributions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify: ipc.notify }),
}));

import { ProfilerView } from "./ProfilerView";
import { addSnapshot, resetProfiler, useProfiler } from "./store";

const threads = [
  { id: 0, name: "MainThread", total: 0.1 },
  { id: 1, name: "worker", total: 0.05 },
  { id: 2, name: "pool", total: 0.02 },
];

function profile(method: string): Profile {
  return {
    profiler: "yappi",
    unit: "ms",
    mode: "cpu",
    total: 10,
    frames: [
      { name: "all", file: null, line: null, kind: "code" },
      { name: method, file: null, line: null, kind: "code" },
    ],
    nodes: [
      { frame: 0, total: 10, selfWeight: 0, children: [1] },
      { frame: 1, total: 10, selfWeight: 10, children: [] },
    ],
    methods: [{ frame: 1, selfWeight: 10, total: 10, calls: 1, primitiveCalls: 1 }],
    calls: [],
    threads,
  };
}

const spec = { kind: "pythonRun" as const, profiler: "yappi", dir: "/o", root: "/p", thread: null };
const ok = (data: Profile) => ({ status: "ok", data });

function pick(label: string) {
  fireEvent.click(screen.getByRole("button", { name: "Thread" }));
  fireEvent.click(screen.getByRole("option", { name: label }));
}

describe("thread selector", () => {
  beforeEach(() => {
    resetProfiler();
    useProfiler.setState({ tab: "methods" });
    ipc.collect.mockReset();
    ipc.notify.mockReset();
    addSnapshot("run", profile("merged_fn"), null, undefined, spec);
  });
  afterEach(() => resetProfiler());

  it("reads the picked thread's profile and goes back to all threads", async () => {
    ipc.collect.mockImplementation(async (s: { thread: number | null }) =>
      ok(profile(s.thread === 1 ? "worker_fn" : "merged_fn")),
    );
    render(<ProfilerView />);
    pick("worker (50.0 ms)");
    await waitFor(() => expect(screen.getByText("worker_fn")).toBeInTheDocument());
    expect(ipc.collect).toHaveBeenLastCalledWith({ ...spec, thread: 1 });
    pick("All threads merged");
    await waitFor(() => expect(screen.getByText("merged_fn")).toBeInTheDocument());
    expect(ipc.collect).toHaveBeenLastCalledWith({ ...spec, thread: null });
  });

  it("says so when a thread's profile cannot be read, and keeps the one shown", async () => {
    ipc.collect.mockResolvedValue({ status: "error", error: "thread-1.pstats is missing" });
    render(<ProfilerView />);
    pick("worker (50.0 ms)");
    await waitFor(() => expect(ipc.notify).toHaveBeenCalled());
    expect(ipc.notify.mock.calls[0]![0]).toMatchObject({ level: "error", body: "thread-1.pstats is missing" });
    expect(screen.getByText("merged_fn")).toBeInTheDocument();
  });

  it("shows the last pick when the reads finish out of order", async () => {
    const slow: Array<() => void> = [];
    ipc.collect.mockImplementation(
      (s: { thread: number | null }) =>
        new Promise((resolve) => {
          const done = () => resolve(ok(profile(s.thread === 1 ? "worker_fn" : "pool_fn")));
          if (s.thread === 1) slow.push(done);
          else done();
        }),
    );
    render(<ProfilerView />);
    pick("worker (50.0 ms)");
    pick("pool (20.0 ms)");
    await waitFor(() => expect(screen.getByText("pool_fn")).toBeInTheDocument());
    slow.forEach((f) => f());
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.getByText("pool_fn")).toBeInTheDocument();
    expect(screen.queryByText("worker_fn")).toBeNull();
  });
});
