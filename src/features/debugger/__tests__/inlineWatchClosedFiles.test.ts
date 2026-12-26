import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryBackend } from "@/editor/core/backend";
import { DocumentManager } from "@/editor/core/model/document";
import { EditorSlot } from "@/editor/core/model/slot";
import { notifyFilesMoved, trackFileMove } from "@/platform/fileOps";
import { useProject } from "@/platform/project";
import { RELOADS } from "@/test/closedFiles";
import { lineRegions } from "@/test/reload";
import { addBreakpoint, breakpointsOf, loadBreakpoints } from "../breakpoints/store";
import { activate } from "../index";
import { addInlineWatch, inlineWatchesOf, loadInlineWatches, useInlineWatches } from "../inlineWatches";

const host = vi.hoisted(() => ({ current: "" }));
const disk = await vi.hoisted(async () => (await import("@/test/closedFiles")).fakeDisk());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  const ok = async () => ({ status: "ok", data: [] });
  return {
    ...real,
    ...disk.ipc,
    commands: {
      ...real.commands,
      debugSetBreakpoints: ok,
      debugReplaceBreakpoints: ok,
      debugSetFunctionBreakpoints: ok,
      debugSetDataBreakpoints: ok,
      debugSetExceptionBreakpoints: ok,
      debugSetExceptionClassBreakpoints: ok,
      fsDiffTexts: disk.read,
      fsStamps: disk.stamps,
    },
  };
});

vi.mock("@/platform/remote", async (original) => ({
  ...(await original<typeof import("@/platform/remote")>()),
  projectLocation: (root: string | null | undefined) => (root ? host.current + root : null),
}));

const path = "/project/main.py";
const FULL = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
const settle = () => new Promise((r) => setTimeout(r, 0));
const saved = () => new Promise((r) => setTimeout(r, 600));
const places = (file = path) => inlineWatchesOf(file).map((w) => [w.expression, w.line]);
let stop = () => {};
let close = () => {};

beforeEach(async () => {
  localStorage.clear();
  host.current = "";
  disk.files.clear();
  disk.files.set(path, FULL);
  useProject.setState({ project: { root: "/project" } as never });
  stop = activate();
  await settle();
  vi.clearAllMocks();
});
afterEach(() => {
  close();
  stop();
  loadBreakpoints(null);
  loadInlineWatches(null);
  useProject.setState({ project: null });
});

async function openTab(text: string) {
  const backend = createMemoryBackend({ [path]: text });
  const manager = new DocumentManager(backend, { settings: () => ({}), notify: vi.fn() }, (fn) => fn());
  manager.start();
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
    close = () => {};
  };
  return { backend, model };
}

/** Restarts the IDE; `change` happens while it is closed. */
async function restart(change: () => void) {
  await saved();
  stop();
  loadBreakpoints(null);
  loadInlineWatches(null);
  useProject.setState({ project: null });
  change();
  useProject.setState({ project: { root: "/project" } as never });
  stop = activate();
  await settle();
}

/** An earlier version didn't save which text the marks are in. */
function forget() {
  localStorage.removeItem("openidea.markedFiles.v1:/project");
  localStorage.removeItem("openidea.watchedFiles.v1:/project");
}

describe("inline watches are where they are in an open file, and on the lines of breakpoints", () => {
  it.each(RELOADS)("%s", async (_, before, after) => {
    const all = before.split("\n").map((_, line) => line);
    disk.files.set(path, before);
    for (const line of all) {
      addBreakpoint(path, line);
      addInlineWatch(path, line, `w${line}`);
    }
    const lineOf = new Map(breakpointsOf(path).map((b) => [b.id, b.line]));
    await settle();
    await disk.change({ [path]: after });
    const closed = places();
    // A breakpoint whose line is gone is hidden.
    for (const b of breakpointsOf(path)) expect(closed).toContainEqual([`w${lineOf.get(b.id)}`, b.line]);
    expect(closed).toHaveLength(all.length);

    loadInlineWatches(null);
    localStorage.clear();
    loadInlineWatches("/project");
    await settle();
    const { backend, model } = await openTab(before);
    for (const line of all) addInlineWatch(path, line, `w${line}`);
    await settle();
    backend.patch(model.doc, lineRegions(before, after));
    await settle();
    expect(places()).toEqual(closed);
  });
});

describe("inline watches of a file that is not open", () => {
  it("follow their lines, with every watch of a line and its expression", async () => {
    addInlineWatch(path, 3, "b");
    addInlineWatch(path, 3, "a");
    addInlineWatch(path, 1, "c");
    const before = inlineWatchesOf(path);
    await settle();
    await disk.change({ [path]: `import os\nimport sys\n${FULL}` });
    expect(inlineWatchesOf(path)).toMatchObject(
      before.map(({ id, expression, line }) => ({ id, expression, line: line + 2 })),
    );
    loadInlineWatches("/project");
    expect(places()).toEqual([
      ["b", 5],
      ["a", 5],
      ["c", 3],
    ]);
  });

  it("stay beside a deleted line and are back on it when it is back", async () => {
    for (const [line, expression] of [
      [2, "a"],
      [3, "b"],
      [4, "c"],
    ] as const)
      addInlineWatch(path, line, expression);
    await settle();
    await disk.change({ [path]: "zero\none\ntwo\nfive\nsix\nseven\n" });
    expect(places()).toEqual([
      ["a", 2],
      ["b", 2],
      ["c", 3],
    ]);
    await disk.change({ [path]: FULL });
    expect(places()).toEqual([
      ["a", 2],
      ["b", 3],
      ["c", 4],
    ]);
  });

  it("are on their lines when a branch without the file was checked out in between", async () => {
    addInlineWatch(path, 3, "a");
    await settle();
    await disk.change({ [path]: null });
    expect(places()).toEqual([["a", 3]]);
    await disk.change({ [path]: `import os\n${FULL}` });
    expect(places()).toEqual([["a", 4]]);
  });

  it("follow their lines in a renamed file", async () => {
    addInlineWatch(path, 3, "a");
    await settle();
    const to = "/project/renamed.py";
    await trackFileMove("/project", async () => {
      disk.files.delete(path);
      disk.files.set(to, `import os\n${FULL}`);
      await notifyFilesMoved([{ from: path, to }]);
    });
    await settle();
    expect(places(to)).toEqual([["a", 4]]);
  });

  it("are right again with the text they were set in, when the file changed while the IDE was closed", async () => {
    addInlineWatch(path, 3, "a");
    addBreakpoint(path, 3);
    await settle();
    await restart(() => disk.files.set(path, `a\nb\n${FULL}`));
    expect(places()).toEqual([["a", 3]]);
    await disk.change({ [path]: `a\n${FULL}` });
    await restart(() => {});
    await disk.change({ [path]: FULL });
    await disk.change({ [path]: `import os\n${FULL}` });
    expect(places()).toEqual([["a", 4]]);
    expect(breakpointsOf(path)).toMatchObject([{ line: 4 }]);
  });

  it("of an earlier version follow once one is set on another line", async () => {
    addInlineWatch(path, 3, "a");
    await restart(forget);
    disk.read.mockClear();
    await disk.change({ [path]: FULL });
    expect(disk.read).not.toHaveBeenCalled();
    await openTab(FULL);
    addInlineWatch(path, 1, "b");
    await settle();
    close();
    await disk.change({ [path]: `import os\n${FULL}` });
    expect(places()).toEqual([
      ["a", 4],
      ["b", 2],
    ]);
  });

  it("of an earlier version don't stop a new breakpoint on their line from following", async () => {
    addInlineWatch(path, 3, "a");
    await restart(forget);
    await openTab(FULL);
    addBreakpoint(path, 3);
    await settle();
    close();
    await disk.change({ [path]: `import os\n${FULL}` });
    expect(breakpointsOf(path).map((b) => b.line)).toEqual([4]);
  });

  it("load as an earlier version saved them", async () => {
    const watch = { id: "x", path, line: 3, expression: "a" };
    localStorage.setItem("openidea.debugger.inlineWatches:/project", JSON.stringify([watch]));
    loadInlineWatches("/project");
    expect(useInlineWatches.getState().watches).toEqual([watch]);
  });

  it("are the only reason to read a file", async () => {
    await disk.change({ [path]: `import os\n${FULL}`, "/project/other.py": "x\n" });
    expect(disk.read).not.toHaveBeenCalled();
    addInlineWatch(path, 3, "a");
    await settle();
    disk.read.mockClear();
    await disk.change({ [path]: FULL, "/project/other.py": "y\n" });
    expect(disk.read.mock.calls.map(([files]) => files.map((f) => f.path))).toEqual([[path]]);
  });
});

it("leave breakpoints of the same path on another host where they are", async () => {
  const connect = (to: string) => restart(() => void (host.current = to));
  addBreakpoint(path, 3);
  await settle();
  await connect("ssh://other");
  await openTab(FULL);
  addInlineWatch(path, 3, "a");
  await settle();
  close();
  await disk.change({ [path]: `import os\n${FULL}` });
  await connect("");
  expect(breakpointsOf(path).map((b) => b.line)).toEqual([3]);
});

it("leave a breakpoint alone that is set while the file of a watch is read", async () => {
  addInlineWatch(path, 3, "a");
  await settle();
  const read = disk.read.getMockImplementation()!;
  let answer = () => {};
  disk.read.mockImplementation(async (files) => {
    const data = await read(files);
    await new Promise<void>((resolve) => (answer = resolve));
    return data;
  });
  const text = `import os\n${FULL}`;
  disk.files.set(path, text);
  await openTab(text);
  addBreakpoint(path, 4);
  await settle();
  close();
  answer();
  disk.read.mockImplementation(read);
  await settle();
  expect(breakpointsOf(path).map((b) => b.line)).toEqual([4]);
});
