import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerEditorContribution } from "@/editor/api";
import { createMemoryBackend } from "@/editor/core/backend";
import { followClosedFiles } from "@/editor/core/markedFiles";
import { DocumentManager } from "@/editor/core/model/document";
import { EditorSlot } from "@/editor/core/model/slot";
import { notifyFilesMoved, onFilesMoved, trackFileMove } from "@/platform/fileOps";
import { useProject } from "@/platform/project";
import type { Breakpoint } from "@/platform/ipc";
import { addMethodBreakpoint, loadSpecialBreakpoints, specialMarks } from "../breakpoints/special";
import {
  addBreakpoint,
  breakpointsOf,
  flushBreakpoints,
  loadBreakpoints,
  moveBreakpoints,
  removeAllBreakpoints,
  useBreakpoints,
} from "../breakpoints/store";
import { RELOADS } from "@/test/closedFiles";
import { lineRegions } from "@/test/reload";
import { breakpointGutter, followClosedBreakpoints } from "../editor/breakpointGutter";

const { disk, ipc } = await vi.hoisted(async () => ({
  disk: (await import("@/test/closedFiles")).fakeDisk(),
  ipc: {
    debugSetBreakpoints: vi.fn(async (_path: string, list: Breakpoint[]) => ({
      status: "ok",
      data: list.map((b) => ({ line: b.line, verified: true, message: null })),
    })),
    debugReplaceBreakpoints: vi.fn(async (_files: Record<string, Breakpoint[]>) => ({ status: "ok", data: null })),
    debugSetFunctionBreakpoints: vi.fn(async () => ({ status: "ok", data: [] })),
    debugSetDataBreakpoints: vi.fn(async () => ({ status: "ok", data: [] })),
  },
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    ...disk.ipc,
    commands: { ...real.commands, ...ipc, fsDiffTexts: disk.read, fsStamps: disk.stamps },
  };
});

const path = "/project/main.py";
const settle = () => new Promise((r) => setTimeout(r, 0));
const lines = () => breakpointsOf(path).map((b) => b.line);
const lostLines = () => (useBreakpoints.getState().lost[path] ?? []).map((b) => b.line);
/** The lines a debugger that starts now gets for the file. */
async function sent() {
  await flushBreakpoints();
  return ipc.debugReplaceBreakpoints.mock.lastCall![0][path]?.map((b) => b.line);
}

const FULL = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
const SHORT = "one\ntwo\nseven\n";
let stop: () => void;

/** Another kind of marks, on the same file. */
function followOthers() {
  let changed = () => {};
  const dispose = followClosedFiles({
    paths: () => [path],
    marks: () => ({
      key: "others",
      read: () => [],
      write: () => {},
      subscribe: () => () => {},
      same: () => true,
      update: (mark) => mark,
    }),
    subscribe: (c) => {
      changed = c;
      return () => {};
    },
  });
  return { dispose, changed: () => changed() };
}

/** Holds the next read back until `answer` is called. */
function holdRead() {
  let answer = () => {};
  const read = disk.read.getMockImplementation()!;
  disk.read.mockImplementationOnce(async (files) => {
    const data = await read(files);
    await new Promise<void>((resolve) => (answer = resolve));
    return data;
  });
  return () => answer();
}

beforeEach(async () => {
  localStorage.clear();
  disk.files.clear();
  disk.files.set(path, FULL);
  useProject.setState({ project: { root: "/project" } as never });
  loadBreakpoints("/project");
  loadSpecialBreakpoints("/project");
  stop = followClosedBreakpoints();
  await settle();
});
afterEach(() => {
  stop();
  loadBreakpoints(null);
  loadSpecialBreakpoints(null);
  useProject.setState({ project: null });
  vi.clearAllMocks();
});

let close = () => {};
afterEach(() => close());
async function openTab(text: string) {
  const backend = createMemoryBackend({ [path]: text });
  const manager = new DocumentManager(backend, { settings: () => ({}), notify: vi.fn() }, (fn) => fn());
  manager.start();
  const unregister = registerEditorContribution({ id: "test.breakpoints", extensions: breakpointGutter });
  const model = await manager.acquire(path);
  const slot = new EditorSlot(model, "t1", {
    onFocus: () => {},
    onBlur: () => {},
    onSelection: () => {},
    onUserEdit: () => {},
    onContextMenu: () => {},
  });
  slot.mount(document.body);
  close = () => {
    slot.dispose();
    manager.releaseProjectDocuments();
    manager.stop();
    unregister();
    close = () => {};
  };
  return { backend, model };
}

describe("breakpoints are where they are in an open file", () => {
  it.each(RELOADS)("%s", async (_, before, after) => {
    const all = before.split("\n").map((_, line) => line);
    disk.files.set(path, before);
    for (const line of all) addBreakpoint(path, line);
    await settle();
    await disk.change({ [path]: after });
    const got = [lines(), lostLines()];

    removeAllBreakpoints();
    await settle();
    const { backend, model } = await openTab(before);
    for (const line of all) addBreakpoint(path, line);
    await settle();
    backend.patch(model.doc, lineRegions(before, after));
    await settle();
    expect(got).toEqual([lines(), lostLines()]);
  });

  it("but don't take the line of one that was set before the change was read", async () => {
    disk.files.set(path, FULL);
    addBreakpoint(path, 3);
    await settle();
    const answer = holdRead();
    disk.files.set(path, `zero\n${FULL}`);
    await openTab(`zero\n${FULL}`);
    addBreakpoint(path, 4);
    await settle();
    const set = breakpointsOf(path).find((b) => b.line === 4)!;
    answer();
    await settle();
    expect(breakpointsOf(path)).toMatchObject([{ id: set.id, line: 4 }]);
    expect(lostLines()).toHaveLength(1);
  });
});

describe("breakpoints of a file that is not open", () => {
  it("reach the debugger on the lines they are on now", async () => {
    addBreakpoint(path, 1);
    addBreakpoint(path, 5, { condition: "n > 1" });
    await settle();
    await disk.change({ [path]: `import os\n${FULL}` });
    expect(lines()).toEqual([2, 6]);
    expect(breakpointsOf(path)[1]!.condition).toBe("n > 1");
    expect(await sent()).toEqual([2, 6]);
  });

  it("are not sent while their line is gone, and are back with it", async () => {
    for (const line of [0, 3, 4, 6]) addBreakpoint(path, line);
    await settle();
    await disk.change({ [path]: SHORT });
    expect(lines()).toEqual([0, 2]);
    expect(lostLines()).toEqual([3, 4]);
    expect(await sent()).toEqual([0, 2]);
    await disk.change({ [path]: FULL });
    expect(await sent()).toEqual([0, 3, 4, 6]);
  });

  it("are on their lines when a branch without the file was checked out in between", async () => {
    addBreakpoint(path, 3);
    await settle();
    await disk.change({ [path]: null });
    expect(await sent()).toEqual([3]);
    await disk.change({ [path]: `import os\n${FULL}` });
    expect(await sent()).toEqual([4]);
  });

  it("make a debugger that starts wait for a change being read", async () => {
    addBreakpoint(path, 3);
    await settle();
    void disk.change({ [path]: `import os\n${FULL}` });
    expect(await sent()).toEqual([4]);
  });

  it("make a debugger that starts wait for the latest change", async () => {
    addBreakpoint(path, 3);
    await settle();
    ipc.debugReplaceBreakpoints.mockClear();
    const [first, second] = [holdRead(), holdRead()];
    await disk.change({ [path]: `import os\n${FULL}` });
    const got = sent();
    await disk.change({ [path]: SHORT });
    first();
    await settle();
    expect(ipc.debugReplaceBreakpoints).not.toHaveBeenCalled();
    second();
    expect(await got).toBeUndefined();
    expect(lostLines()).toEqual([3]);
  });

  it("don't make a debugger that starts wait for files without breakpoints", async () => {
    const others = followOthers();
    await settle();
    const answer = holdRead();
    await disk.change({ [path]: `import os\n${FULL}` });
    expect(await sent()).toBeUndefined();
    answer();
    others.dispose();
  });

  it("don't move by a change that was read for breakpoints removed since", async () => {
    addBreakpoint(path, 3);
    await settle();
    const answer = holdRead();
    await disk.change({ [path]: `import os\n${FULL}` });
    removeAllBreakpoints();
    await settle();
    answer();
    await settle();
    await disk.change({ [path]: `a\nb\nc\n${FULL}` });
    addBreakpoint(path, 4);
    await settle();
    expect(lines()).toEqual([4]);
  });

  it("follow their lines in a renamed file, after other marks followed it", async () => {
    addBreakpoint(path, 3);
    await settle();
    const others = followOthers();
    await settle();
    const to = "/project/renamed.py";
    const listeners = [
      onFilesMoved(async () => {
        others.changed();
        await settle();
      }),
      onFilesMoved((moves) => moveBreakpoints(moves)),
    ];
    await trackFileMove("/project", async () => {
      disk.files.delete(path);
      disk.files.set(to, `import os\n${FULL}`);
      await notifyFilesMoved([{ from: path, to }]);
    });
    await settle();
    expect(breakpointsOf(to).map((b) => b.line)).toEqual([4]);
    for (const dispose of [...listeners, others.dispose]) dispose();
  });

  it("remember the text they were saved in when other marks are loaded first", async () => {
    addBreakpoint(path, 3);
    await settle();
    stop();
    loadBreakpoints(null);
    useProject.setState({ project: null });
    disk.files.set(path, `a\nb\n${FULL}`);

    useProject.setState({ project: { root: "/project" } as never });
    const others = followOthers();
    await settle();
    await new Promise((r) => setTimeout(r, 600));
    loadBreakpoints("/project");
    stop = followClosedBreakpoints();
    await settle();
    expect(lines()).toEqual([3]);
    await disk.change({ [path]: FULL });
    await disk.change({ [path]: `import os\n${FULL}` });
    expect(lines()).toEqual([4]);
    others.dispose();
  });

  it("follow their lines on method breakpoints too", async () => {
    const { id } = addMethodBreakpoint("run", { path, line: 3 });
    await settle();
    await disk.change({ [path]: `import os\n${FULL}` });
    expect(specialMarks(path)).toMatchObject([{ id, line: 4 }]);
    stop();
    await new Promise((r) => setTimeout(r, 600));
    loadSpecialBreakpoints(null);
    useProject.setState({ project: null });
    disk.files.set(path, `a\nb\n${FULL}`);
    useProject.setState({ project: { root: "/project" } as never });
    loadSpecialBreakpoints("/project");
    stop = followClosedBreakpoints();
    await settle();
    await disk.change({ [path]: FULL });
    await disk.change({ [path]: `a\nb\n${FULL}` });
    expect(specialMarks(path)).toMatchObject([{ id, line: 5 }]);
  });
});
