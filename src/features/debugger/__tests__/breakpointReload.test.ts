import { redo, undo } from "@codemirror/commands";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerEditorContribution } from "@/editor/api";
import { createMemoryBackend, type MemoryBackend } from "@/editor/core/backend";
import { DocumentManager, type DocModel } from "@/editor/core/model/document";
import { EditorSlot, releaseKeptViews, type SlotHost } from "@/editor/core/model/slot";
import { useProject } from "@/platform/project";
import type { Breakpoint } from "@/platform/ipc";
import { changedRegion, lineRegions } from "@/test/reload";
import { breakpointsBookmarkGroup } from "../breakpoints/bookmarks";
import { addFieldWatchpoint, addMethodBreakpoint, loadSpecialBreakpoints, specialAt } from "../breakpoints/special";
import {
  addBreakpoint,
  breakpointsOf,
  flushBreakpoints,
  loadBreakpoints,
  moveBreakpoints,
  removeAllBreakpoints,
  removeBreakpoint,
  toggleBreakpoint,
  updateBreakpoint,
  useBreakpoints,
} from "../breakpoints/store";
import { breakpointGutter } from "../editor/breakpointGutter";
import styles from "../editor/editor.module.css";

const ipc = vi.hoisted(() => ({
  debugSetBreakpoints: vi.fn(async (_path: string, list: Breakpoint[]) => ({
    status: "ok",
    data: list.map((b) => ({ line: b.line, verified: true, message: null })),
  })),
  debugReplaceBreakpoints: vi.fn(async (_files: Record<string, Breakpoint[]>) => ({ status: "ok", data: null })),
  debugSetFunctionBreakpoints: vi.fn(async () => ({ status: "ok", data: [] })),
  debugSetDataBreakpoints: vi.fn(async () => ({ status: "ok", data: [] })),
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, onIdeEvent: () => () => {}, commands: { ...real.commands, ...ipc } };
});

const path = "/project/main.py";
const host: SlotHost = {
  onFocus: () => {},
  onBlur: () => {},
  onSelection: () => {},
  onUserEdit: () => {},
  onContextMenu: () => {},
};
const settle = () => new Promise((r) => setTimeout(r, 0));

let backend: MemoryBackend;
let manager: DocumentManager;
let model: DocModel;
let unregister: () => void;
const slots: EditorSlot[] = [];

beforeEach(() => {
  localStorage.clear();
  useProject.setState({ project: { root: "/project" } as never });
  loadBreakpoints("/project");
  loadSpecialBreakpoints("/project");
  unregister = registerEditorContribution({ id: "test.breakpoints", extensions: (ctx) => breakpointGutter(ctx) });
});
afterEach(() => {
  slots.splice(0).forEach((slot) => slot.dispose());
  manager.stop();
  unregister();
  loadBreakpoints(null);
  loadSpecialBreakpoints(null);
  useProject.setState({ project: null });
  vi.clearAllMocks();
});

async function open(text: string) {
  backend = createMemoryBackend({ [path]: text });
  manager = new DocumentManager(backend, { settings: () => ({}), notify: vi.fn() }, (fn) => fn());
  manager.start();
  model = await manager.acquire(path);
  return show("t1");
}

function show(tab: string) {
  const slot = new EditorSlot(model, tab, host);
  slots.push(slot);
  slot.mount(document.body);
  return slot;
}

/** Another program wrote the file: the backend reloads the open document. */
async function reload(text: string, changes = lineRegions(model.sync.localText.toString(), text)) {
  backend.patch(model.doc, changes);
  await settle();
  expect(model.sync.localText.toString()).toBe(text);
}

const lines = () => breakpointsOf(path).map((b) => b.line);
/** Tolerates a store without `lost`, to run these tests on code from before it. */
const allLost = () => ({ ...useBreakpoints.getState().lost });
const lostLines = () => (allLost()[path] ?? []).map((b) => b.line);
const gutter = (slot: EditorSlot) =>
  [...slot.view!.dom.querySelectorAll(`.cm-lineNumbers .${styles.bp}`)].map((el) => Number(el.textContent) - 1);
/** The lines the debugger has for the file. */
async function sent() {
  await flushBreakpoints();
  return ipc.debugSetBreakpoints.mock.calls.findLast(([file]) => file === path)![1].map((b) => b.line);
}

const FULL = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
const SHORT = "one\ntwo\nseven\n";

describe("breakpoints of an open file that is reloaded from disk", () => {
  it("come back on their lines with their settings when the text is back", async () => {
    const slot = await open(FULL);
    addBreakpoint(path, 2, { condition: "n > 1", description: "Why" });
    addBreakpoint(path, 3, { suspend: false, logHit: true, logExpression: "n" });
    addBreakpoint(path, 4, { enabled: false, hitCondition: "3", temporary: true });
    const before = breakpointsOf(path);
    await reload(SHORT);
    await reload(FULL);
    expect(breakpointsOf(path)).toMatchObject(before);
    expect(gutter(slot)).toEqual([2, 3, 4]);
    expect(await sent()).toEqual([2, 3, 4]);
  });

  it("never reach the debugger while their line is gone", async () => {
    const slot = await open(FULL);
    for (const line of [0, 2, 3, 4, 6]) addBreakpoint(path, line);
    await reload(SHORT);
    expect(lines()).toEqual([0, 2]);
    expect(lostLines()).toEqual([2, 3, 4]);
    expect(gutter(slot)).toEqual([0, 2]);
    expect(await sent()).toEqual([0, 2]);
    expect(ipc.debugReplaceBreakpoints.mock.lastCall![0][path]!.map((b) => b.line)).toEqual([0, 2]);
    // The debugger's answer is for the ones it got.
    const { status } = useBreakpoints.getState();
    expect(breakpointsOf(path).map((b) => status[b.id]!.line)).toEqual([0, 2]);
    await reload(FULL);
    expect(await sent()).toEqual([0, 2, 3, 4, 6]);
  });

  it("aren't sent again when a reload leaves their lines alone", async () => {
    await open(FULL);
    addBreakpoint(path, 1);
    await sent();
    ipc.debugSetBreakpoints.mockClear();
    vi.useFakeTimers();
    try {
      backend.patch(model.doc, [{ from: FULL.length, to: FULL.length, insert: "eight\n" }]);
      await vi.advanceTimersByTimeAsync(500);
    } finally {
      vi.useRealTimers();
    }
    expect(ipc.debugSetBreakpoints).not.toHaveBeenCalled();
  });

  it("come back after edits of the shorter file and reopening the project", async () => {
    const slot = await open(FULL);
    for (const line of [0, 3, 4]) addBreakpoint(path, line);
    await reload(SHORT);
    slot.view!.dispatch({ changes: { from: 0, insert: "zero\n" }, userEvent: "input" });
    expect(lines()).toEqual([1]);
    loadBreakpoints("/other");
    loadBreakpoints("/project");
    await settle();
    expect(lines()).toEqual([1]);
    await reload(FULL);
    expect(lines()).toEqual([0, 3, 4]);
  });

  it("come back when the file is opened after it was restored", async () => {
    const slot = await open(FULL);
    for (const line of [2, 3]) addBreakpoint(path, line);
    await reload(SHORT);
    slot.dispose();
    slots.splice(0);
    manager.stop();
    loadBreakpoints("/project");
    const again = await open(FULL);
    await settle();
    expect(lines()).toEqual([2, 3]);
    expect(gutter(again)).toEqual([2, 3]);
  });

  it("come back when the breakpoints load after the editor", async () => {
    const slot = await open(FULL);
    for (const line of [2, 3]) addBreakpoint(path, line);
    await reload(SHORT);
    loadBreakpoints(null);
    await reload(FULL);
    loadBreakpoints("/project");
    await settle();
    expect(lines()).toEqual([2, 3]);
    expect(gutter(slot)).toEqual([2, 3]);
  });

  it("follow a reload once in splits, visible or hidden", async () => {
    const left = await open(FULL);
    const right = show("t2");
    for (const line of [2, 3, 6]) addBreakpoint(path, line);
    left.unmount();
    await reload("zero\n" + FULL);
    expect(lines()).toEqual([3, 4, 7]);
    right.unmount();
    await reload("zero\n" + SHORT);
    expect(lines()).toEqual([3]);
    await reload(FULL);
    left.mount(document.body);
    right.mount(document.body);
    await settle();
    expect(lines()).toEqual([2, 3, 6]);
    expect(gutter(left)).toEqual([2, 3, 6]);
    expect(gutter(right)).toEqual([2, 3, 6]);
  });

  it("follow reloads in a hidden tab without a view", async () => {
    const slot = await open(FULL);
    for (const line of [2, 3, 6]) addBreakpoint(path, line);
    slot.unmount();
    releaseKeptViews();
    await reload(SHORT);
    slot.mount(document.body);
    await settle();
    expect(lines()).toEqual([2]);
    expect(gutter(slot)).toEqual([2]);
    slot.unmount();
    releaseKeptViews();
    await reload(FULL);
    slot.mount(document.body);
    await settle();
    expect(lines()).toEqual([2, 3, 6]);
  });

  it("have their icons in a split whose view was released while they were gone", async () => {
    const left = await open(FULL);
    show("t2");
    for (const line of [2, 3]) addBreakpoint(path, line);
    addMethodBreakpoint("run", { path, line: 4 });
    await reload(SHORT);
    left.unmount();
    releaseKeptViews();
    await reload(FULL);
    left.mount(document.body);
    await settle();
    expect(gutter(left)).toEqual([2, 3, 4]);
  });

  it("follow Undo and Redo of the reload, also in a split", async () => {
    const slot = await open(FULL);
    const right = show("t2");
    for (const line of [2, 3]) addBreakpoint(path, line);
    await reload(SHORT);
    for (const [step, want] of [
      [undo, [2, 3]],
      [redo, []],
      [undo, [2, 3]],
    ] as const) {
      step(slot.view!);
      expect(lines()).toEqual(want);
      // oxlint-disable-next-line no-await-in-loop -- the steps follow each other
      await settle();
      expect(lines()).toEqual(want);
      expect(gutter(right)).toEqual(want);
    }
  });

  it("merge onto the next line when the user deletes their lines, as before", async () => {
    const slot = await open(FULL);
    for (const line of [2, 3, 4]) addBreakpoint(path, line);
    const from = FULL.indexOf("three");
    slot.view!.dispatch({ changes: { from, to: FULL.indexOf("six") }, userEvent: "delete" });
    expect(lines()).toEqual([2]);
    expect(lostLines()).toEqual([]);
    undo(slot.view!);
    expect(lines()).toEqual([5]);
  });

  it("never stop on a line that took the place of theirs", async () => {
    await open("one\nconst a = 1;\nconst b = 2;\n");
    addBreakpoint(path, 1, { condition: "a > 0" });
    addBreakpoint(path, 2, { condition: "b > 0" });
    await reload("one\nconst b = 2;\n");
    expect(breakpointsOf(path)).toMatchObject([{ line: 1, condition: "b > 0" }]);
    await reload("one\nconst a = 1;\nconst b = 2;\n");
    expect(breakpointsOf(path)).toMatchObject([
      { line: 1, condition: "a > 0" },
      { line: 2, condition: "b > 0" },
    ]);
  });

  it.each([
    ["the last line, which has no line break", "a()\nb()", "a()\n", [[1, "b"]], []],
    [
      "a line that differs in its indentation",
      "x\n  log()\n    log()\n",
      "x\n    log()\n",
      [
        [1, "a"],
        [2, "b"],
      ],
      [[1, "b"]],
    ],
    [
      "a long line that differs at its end",
      `x\n${"p".repeat(200)}A\n${"p".repeat(200)}B\n`,
      `x\n${"p".repeat(200)}B\n`,
      [
        [1, "a"],
        [2, "b"],
      ],
      [[1, "b"]],
    ],
  ] as const)("don't mistake another line for theirs: %s", async (_, full, short, marks, want) => {
    await open(full);
    for (const [line, condition] of marks) addBreakpoint(path, line, { condition });
    await reload(short);
    expect(breakpointsOf(path).map((b) => [b.line, b.condition])).toEqual(want);
    await reload(full);
    expect(breakpointsOf(path).map((b) => [b.line, b.condition])).toEqual(marks);
  });

  it("are back after everything was replaced and restored", async () => {
    await open(FULL);
    for (const line of [1, 3, 5]) addBreakpoint(path, line);
    await reload("nothing\nin common");
    expect(lines()).toEqual([]);
    expect(await sent()).toEqual([]);
    await reload(FULL);
    expect(lines()).toEqual([1, 3, 5]);
  });

  it("stay on the one line left between two that a reload removes in one change", async () => {
    const [full, short] = ["A\nB\nC\nD\nE\n", "A\nC\nE\n"];
    await open(full);
    addBreakpoint(path, 2);
    await reload(short, changedRegion(full, short));
    expect(lines()).toEqual([1]);
  });

  it("stay on a line between two that a reload removes", async () => {
    await open("A\nB\nC\nD\nE\n");
    for (const line of [1, 2, 3]) addBreakpoint(path, line);
    await reload("A\nC\nE\n");
    expect(lines()).toEqual([1]);
    expect(lostLines()).toEqual([1, 3]);
  });

  it("stay on their lines when another program rewrites these", async () => {
    await open(FULL);
    for (const line of [1, 2, 3]) addBreakpoint(path, line);
    await reload("one\n2\n3\n4\nfive\nsix\nseven\n");
    expect(lines()).toEqual([1, 2, 3]);
    await reload("one\nfive\nsix\nseven\n");
    expect(lines()).toEqual([]);
    await reload("one\n2\n3\n4\nfive\nsix\nseven\n");
    expect(lines()).toEqual([1, 2, 3]);
    await reload(FULL);
    expect(lines()).toEqual([1, 2, 3]);
  });

  it("follow the user's edits, also into a text that a reload replaced", async () => {
    const slot = await open("a\nb\nc\nd\n");
    addBreakpoint(path, 3);
    await reload("a\nb\nc\nd\nc\nd\n");
    slot.view!.dispatch({ changes: { from: 4, to: 8 }, userEvent: "delete" });
    expect(model.sync.localText.toString()).toBe("a\nb\nc\nd\n");
    expect(lines()).toEqual([2]);
    toggleBreakpoint(path, 0);
    expect(lines()).toEqual([0, 2]);
  });

  it("wait while another breakpoint is on their line", async () => {
    await open(FULL);
    addBreakpoint(path, 3, { condition: "old" });
    await reload("one\n");
    await reload("one\ntwo\nthree\nother\n");
    toggleBreakpoint(path, 3);
    await reload("one\ntwo\nthree\nother\nfive\n");
    const mine = breakpointsOf(path)[0]!;
    slots[0]!.view!.dispatch({
      changes: { from: 14, to: model.sync.localText.length, insert: FULL.slice(14) },
      userEvent: "input",
    });
    expect(breakpointsOf(path).map((b) => [b.id, b.line])).toEqual([[mine.id, 3]]);
    expect(lostLines()).toEqual([3]);
  });

  it("stay in the Bookmarks tool window while their line is gone", async () => {
    await open(FULL);
    addBreakpoint(path, 0);
    const gone = addBreakpoint(path, 3);
    const { result } = renderHook(() => breakpointsBookmarkGroup.useNodes());
    const rows = () => (result.current.nodes[0]?.children ?? []).map((n) => [n.line, !!n.gone]);
    await act(() => reload(SHORT));
    expect(rows()).toEqual([
      [0, false],
      [3, true],
    ]);
    expect(result.current.detail).toBe("2 breakpoints");
    await act(() => reload(FULL));
    expect(rows()).toEqual([
      [0, false],
      [3, false],
    ]);
    await act(() => reload(SHORT));
    const row = result.current.nodes[0]!.children![1]!;
    act(() => breakpointsBookmarkGroup.toggle!([row])!.run());
    expect(allLost()[path]).toMatchObject([{ id: gone.id, enabled: false }]);
    act(() => breakpointsBookmarkGroup.remove!([row])!.run());
    expect(result.current.detail).toBe("1 breakpoint");
    await act(() => reload(FULL));
    expect(rows()).toEqual([[0, false]]);
  });

  it("can be edited, removed and moved with their file while their line is gone", async () => {
    await open(FULL);
    const [a, b] = [addBreakpoint(path, 2), addBreakpoint(path, 3)];
    await reload(SHORT);
    // Adding and removing others keeps them.
    toggleBreakpoint(path, 0);
    toggleBreakpoint(path, 0);
    updateBreakpoint(path, a.id, { condition: "x" });
    removeBreakpoint(path, b.id);
    expect(allLost()[path]).toMatchObject([{ id: a.id, condition: "x" }]);
    const to = "/project/other.py";
    moveBreakpoints([{ from: path, to }]);
    expect(Object.keys(allLost())).toEqual([to]);
    moveBreakpoints([{ from: to, to: path }]);
    await reload(FULL);
    expect(breakpointsOf(path)).toMatchObject([{ id: a.id, line: 2, condition: "x" }]);
    await reload(SHORT);
    removeAllBreakpoints();
    expect(allLost()).toEqual({});
  });

  it.each([
    ["two far apart", 60_000, (i: number) => i === 10 || i === 59_990, () => false, [5, 100, 30_000, 59_995]],
    ["many", 20_000, (i: number) => i % 100 === 1, (i: number) => i % 10 === 3, [5, 10_005, 19_995]],
  ] as const)("stay on untouched lines of a large file: %s changes", async (_, count, gone, edited, marks) => {
    const old = Array.from({ length: count }, (_, i) => `line ${i}`);
    await open(old.join("\n"));
    for (const line of marks) addBreakpoint(path, line);
    const text = old.map((line, i) => (edited(i) ? `other ${i}` : line)).filter((_, i) => !gone(i));
    await reload(text.join("\n"));
    expect(lines().map((line) => text[line])).toEqual(marks.map((line) => old[line]));
  });

  it("keep a gutter icon for methods and fields, which work without the line", async () => {
    await open("a()\ndef run():\n  b()\nc()\n");
    const method = addMethodBreakpoint("run", { path, line: 1 });
    await reload("a()\nc()\n");
    expect(specialAt(path)).toMatchObject([{ id: method.id, name: "run" }]);
    await reload("a()\ndef run():\n  b()\nc()\nd()\n");
    expect(specialAt(path)).toMatchObject([{ id: method.id, name: "run" }]);
  });

  it("get their gutter icons back for methods and fields that a reload put on one line", async () => {
    await open(FULL);
    const method = addMethodBreakpoint("run", { path, line: 2 });
    const field = addFieldWatchpoint({ dataId: "a.A#n", label: "A.n" }, { path, line: 3 });
    await reload(SHORT);
    expect(specialAt(path)).toHaveLength(1);
    loadSpecialBreakpoints("/project");
    await settle();
    await reload(FULL);
    expect(specialAt(path).map((b) => [b.id, b.line])).toEqual([
      [method.id, 2],
      [field.id, 3],
    ]);
  });
});
