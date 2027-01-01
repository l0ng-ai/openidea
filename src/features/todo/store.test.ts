import { afterEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { Channel } from "@tauri-apps/api/core";
import type { FileMatches, SearchEvent } from "@/platform/ipc";
import type { TodoItem } from "@/platform/todo";

const backend = vi.hoisted(() => ({
  searchStart: vi.fn(),
  cancelRequest: vi.fn(async () => ({ status: "ok", data: null })),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, ...backend }, isTauri: () => true, onIdeEvent: () => () => {} };
});

import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";
import { setMobilePage } from "@/workbench/mobile/store";
import { installTodoIndex, queueRefresh, rescanFiles, scanProject, scanScope, setLiveTodos, useTodos } from "./store";

const todo = (path: string): FileMatches => ({
  path,
  relPath: path.split("/").at(-1)!,
  matches: [{ line: 0, text: "// TODO one", textOffset: 0, ranges: [[3, 7]] }],
});
const done = { type: "done", summary: { cancelled: false, limitHit: false } } as SearchEvent;
const liveItem = (over: Partial<TodoItem> = {}): TodoItem => ({
  path: "/p/a.ts",
  line: 0,
  col: 3,
  keyword: "TODO",
  text: "TODO one",
  ...over,
});
const project = (root: string | null) => useProject.setState({ project: root ? ({ root } as never) : null });
const channels: Channel<SearchEvent>[] = [];
const dispose: (() => void)[] = [];

function setup(root: string) {
  mockIPC(() => null);
  backend.searchStart.mockImplementation((_id, _q, stream: Channel<SearchEvent>) => {
    channels.push(stream);
    return new Promise(() => {});
  });
  project(root);
  dispose.push(installTodoIndex(), clearMocks);
}

afterEach(async () => {
  // End scans left running, so the next test starts with a free slot.
  channels.splice(0).forEach((c) => c.onmessage(done));
  await Promise.resolve();
  dispose.splice(0).forEach((f) => f());
  project(null);
  vi.clearAllMocks();
  vi.useRealTimers();
  useTodos.setState({ scanned: new Map(), live: new Map(), scanning: false, scoped: new Map(), scopedScanning: false });
});

it("scans on a phone once the TODO page is shown", async () => {
  vi.useFakeTimers();
  useFormFactor.setState({ formFactor: "phone", touch: true });
  setMobilePage("more");
  try {
    setup("/p");
    await vi.advanceTimersByTimeAsync(3000);
    expect(backend.searchStart).not.toHaveBeenCalled();
    setMobilePage("tool:todo");
    await vi.advanceTimersByTimeAsync(3000);
    expect(backend.searchStart).toHaveBeenCalledOnce();
  } finally {
    useFormFactor.setState({ formFactor: "desktop", touch: false });
  }
});

it("drops the previous project's scan after the project changes", async () => {
  setup("/old");
  const old = scanProject();
  expect(useTodos.getState().scanning).toBe(true);
  project("/new");
  channels[0]!.onmessage({ type: "file", file: todo("/old/a.ts") });
  channels[0]!.onmessage(done);
  await old;
  expect([...useTodos.getState().scanned.keys()]).toEqual([]);
  expect(useTodos.getState().scanning).toBe(false);
});

it("drops the previous project's file rescan after the project changes", async () => {
  setup("/old");
  const old = rescanFiles(["/old/a.ts"]);
  project("/new");
  channels[0]!.onmessage({ type: "file", file: todo("/old/a.ts") });
  channels[0]!.onmessage(done);
  await old;
  expect([...useTodos.getState().scanned.keys()]).toEqual([]);
});

it("an old file rescan doesn't touch the index after switching away and back", async () => {
  vi.useFakeTimers();
  setup("/a");
  backend.searchStart.mockImplementation(async (_id, _q, stream: Channel<SearchEvent>) => {
    channels.push(stream);
    return { status: "ok", data: null };
  });
  const old = rescanFiles(["/a/x.ts"]);
  project("/b");
  project("/a");
  const scan = scanProject();
  channels[1]!.onmessage({ type: "file", file: todo("/a/x.ts") });
  channels[1]!.onmessage(done);
  await scan;
  // The cancelled rescan settles last, through its fallback timeout.
  await vi.advanceTimersByTimeAsync(2000);
  await old;
  expect([...useTodos.getState().scanned.keys()]).toEqual(["/a/x.ts"]);
});

it("a save in the new project still waits for the running scan", async () => {
  setup("/a");
  void scanProject();
  project("/b");
  void rescanFiles(["/b/x.ts"]);
  expect(backend.searchStart).toHaveBeenCalledOnce();
});

it("drops the previous project's Scope Based scan after the project changes", async () => {
  setup("/a");
  const old = scanScope("project", { kind: "project" });
  project("/b");
  expect(useTodos.getState().scopedScanning).toBe(false);
  channels[0]!.onmessage({ type: "file", file: todo("/a/x.ts") });
  channels[0]!.onmessage(done);
  await old;
  expect([...useTodos.getState().scoped.keys()]).toEqual([]);
  expect(useTodos.getState().scopedScanning).toBe(false);
});

it("forgets refreshes queued for the previous project", async () => {
  vi.useFakeTimers();
  setup("/old");
  queueRefresh(["/old/a.ts"]);
  project("/new");
  await vi.advanceTimersByTimeAsync(1000);
  expect(backend.searchStart).not.toHaveBeenCalled();
});

it("still keeps a scan of the same project", async () => {
  setup("/p");
  const scan = scanProject();
  channels[0]!.onmessage({ type: "file", file: todo("/p/a.ts") });
  channels[0]!.onmessage(done);
  await scan;
  expect([...useTodos.getState().scanned.keys()]).toEqual(["/p/a.ts"]);
});

it("a moved folder brings its files and takes the old ones along", async () => {
  setup("/p");
  backend.searchStart.mockImplementation(async (_id, _q, stream: Channel<SearchEvent>) => {
    channels.push(stream);
    return { status: "ok", data: null };
  });
  useTodos.setState({ scanned: new Map(["/p/a/x.ts", "/p/ab/y.ts"].map((path) => [path, [] as never])) });
  const rescan = rescanFiles(["/p/b", "/p/b/x.ts"], ["/p/a", "/p/a/x.ts"]);
  channels.at(-1)!.onmessage({ type: "file", file: todo("/p/b/x.ts") });
  channels.at(-1)!.onmessage(done);
  await rescan;
  expect([...useTodos.getState().scanned.keys()]).toEqual(["/p/ab/y.ts", "/p/b/x.ts"]);
});

it("a file rescan cancelled by a project scan doesn't bring back its old results", async () => {
  vi.useFakeTimers();
  setup("/p");
  backend.searchStart.mockImplementation(async (_id, _q, stream: Channel<SearchEvent>) => {
    channels.push(stream);
    return { status: "ok", data: null };
  });
  const old = rescanFiles(["/p/a/x.ts"]);
  channels[0]!.onmessage({ type: "file", file: todo("/p/a/x.ts") });
  // The folder is renamed: more files than are rescanned one by one.
  const scan = scanProject();
  channels[1]!.onmessage({ type: "file", file: todo("/p/b/x.ts") });
  channels[1]!.onmessage(done);
  await scan;
  await vi.advanceTimersByTimeAsync(2000);
  await old;
  expect([...useTodos.getState().scanned.keys()]).toEqual(["/p/b/x.ts"]);
});

it("a refresh drops the removals queued before it", async () => {
  vi.useFakeTimers();
  setup("/p");
  backend.searchStart.mockImplementation(async (_id, _q, stream: Channel<SearchEvent>) => {
    channels.push(stream);
    return { status: "ok", data: null };
  });
  // The folder went and came back before the queued refresh ran.
  queueRefresh([], ["/p/a", "/p/a/x.ts"]);
  const scan = scanProject();
  channels.at(-1)!.onmessage({ type: "file", file: todo("/p/a/x.ts") });
  channels.at(-1)!.onmessage(done);
  await scan;
  await vi.advanceTimersByTimeAsync(2000);
  expect([...useTodos.getState().scanned.keys()]).toEqual(["/p/a/x.ts"]);
});

it("keeps the live state when the items did not change", () => {
  setLiveTodos("/p/a.ts", [liveItem()]);
  const before = useTodos.getState();
  const listener = vi.fn();
  const unsub = useTodos.subscribe(listener);
  setLiveTodos("/p/a.ts", [liveItem()]);
  unsub();
  expect(useTodos.getState()).toBe(before);
  expect(listener).not.toHaveBeenCalled();
});

it("stores the first empty live list for a new path", () => {
  setLiveTodos("/p/a.ts", []);
  const before = useTodos.getState();
  expect(before.live.has("/p/a.ts")).toBe(true);
  setLiveTodos("/p/a.ts", []);
  expect(useTodos.getState()).toBe(before);
});

it("updates the live list when an item field or the length changes", () => {
  setLiveTodos("/p/a.ts", [liveItem()]);
  const changes = [
    liveItem({ path: "/p/b.ts" }),
    liveItem({ line: 1 }),
    liveItem({ col: 4 }),
    liveItem({ keyword: "FIXME" }),
    liveItem({ text: "TODO two" }),
  ];
  for (const item of changes) {
    const before = useTodos.getState();
    setLiveTodos("/p/a.ts", [item]);
    expect(useTodos.getState()).not.toBe(before);
    expect(useTodos.getState().live.get("/p/a.ts")).toEqual([item]);
  }
  const before = useTodos.getState();
  setLiveTodos("/p/a.ts", [liveItem(), liveItem({ line: 1 })]);
  expect(useTodos.getState()).not.toBe(before);
  expect(useTodos.getState().live.get("/p/a.ts")).toHaveLength(2);
});

it("removes the live list on null and ignores a repeated removal", () => {
  setLiveTodos("/p/a.ts", [liveItem()]);
  setLiveTodos("/p/a.ts", null);
  expect(useTodos.getState().live.has("/p/a.ts")).toBe(false);
  const before = useTodos.getState();
  setLiveTodos("/p/a.ts", null);
  expect(useTodos.getState()).toBe(before);
});
