import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reversedMoves, withEditorsFollowing } from "@/editor/fileMoves";
import { useProject } from "@/platform/project";
import type { Breakpoint, FileMove } from "@/platform/ipc";
import { useBookmarkGroups } from "@/workbench/contributions";
import { activate } from "../index";
import { breakpointsBookmarkGroup } from "../breakpoints/bookmarks";
import {
  addBreakpoint,
  breakpointsOf,
  consumeTemporary,
  flushBreakpoints,
  loadBreakpoints,
  setMuted,
  useBreakpoints,
} from "../breakpoints/store";
import {
  addFieldWatchpoint,
  addMethodBreakpoint,
  loadSpecialBreakpoints,
  specialAt,
  useSpecialBreakpoints,
} from "../breakpoints/special";
import { openBreakpointPopover, useOverlays } from "../ui/popoverStore";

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
  return {
    ...real,
    isTauri: () => true,
    onIdeEvent: () => () => {},
    commands: { ...real.commands, ...ipc },
  };
});

const root = "/p";
const from = `${root}/src/Order.java`;
const to = `${root}/src/Purchase.java`;

/** An explicit rename / move, as the project tree and refactorings run it. */
const move = (...moves: FileMove[]) =>
  withEditorsFollowing(
    () => Promise.resolve(),
    () => moves,
  );
const files = () => Object.keys(useBreakpoints.getState().byFile).sort();
const reloaded = () => {
  loadBreakpoints(root);
  loadSpecialBreakpoints(root);
};

describe("breakpoints follow renamed and moved files", () => {
  let dispose: () => void;

  beforeEach(() => {
    localStorage.clear();
    useProject.setState({ project: { root } as never });
    dispose = activate();
  });
  afterEach(() => {
    dispose();
    useProject.setState({ project: null });
    loadBreakpoints(null);
    loadSpecialBreakpoints(null);
    vi.clearAllMocks();
  });

  it("keeps a breakpoint's properties, its status and the stored list", async () => {
    const bp = addBreakpoint(from, 12, { condition: "total > 10", enabled: false });
    addBreakpoint(from, 20, { temporary: true, suspend: false, logHit: true });
    useBreakpoints.setState({ status: { [bp.id]: { verified: true, message: null, line: 13 } } });
    const before = breakpointsOf(from);
    await move({ from, to });
    expect(files()).toEqual([to]);
    expect(breakpointsOf(to)).toEqual(before);
    expect(useBreakpoints.getState().status[bp.id]).toEqual({ verified: true, message: null, line: 13 });
    expect(consumeTemporary(to, 20)).toBe(true);
    reloaded();
    expect(breakpointsOf(to)).toEqual([bp]);
  });

  it("follows a folder, and only it", async () => {
    addBreakpoint(`${root}/src/shop/a/Order.java`, 1);
    addBreakpoint(`${root}/src/shop-old/Order.java`, 2);
    await move({ from: `${root}/src/shop`, to: `${root}/src/store` });
    expect(files()).toEqual([`${root}/src/shop-old/Order.java`, `${root}/src/store/a/Order.java`]);
  });

  it("follows a file through several moves of one refactoring, and back on Undo", async () => {
    const bp = addBreakpoint(from, 3);
    const moves = [
      { from: `${root}/src`, to: `${root}/lib` },
      { from: `${root}/lib/Order.java`, to: `${root}/lib/Purchase.java` },
    ];
    await move(...moves);
    expect(files()).toEqual([`${root}/lib/Purchase.java`]);
    await move(...reversedMoves(moves));
    expect(breakpointsOf(from)).toEqual([bp]);
    expect(files()).toEqual([from]);
  });

  it("moves method breakpoints and field watchpoints, and leaves those without a source", async () => {
    addMethodBreakpoint("shop.Order#pay", { path: from, line: 4 });
    addFieldWatchpoint({ dataId: "shop.Order#total", label: "Order.total" }, { path: from, line: 2 });
    addFieldWatchpoint({ dataId: "0x10", label: "value" });
    await move({ from, to });
    expect(specialAt(from)).toEqual([]);
    expect(specialAt(to).map((b) => [b.kind, b.line])).toEqual([
      ["method", 4],
      ["field", 2],
    ]);
    reloaded();
    expect(specialAt(to)).toHaveLength(2);
    expect(useSpecialBreakpoints.getState().fields.map((f) => f.path)).toEqual([to, null]);
  });

  it("keeps one breakpoint per line of a path that had some: the moved file's", async () => {
    const moved = [addBreakpoint(from, 5, { condition: "moved" }), addBreakpoint(from, 9)];
    addBreakpoint(to, 5, { condition: "stale" });
    const other = addBreakpoint(to, 7);
    await move({ from, to });
    expect(breakpointsOf(to)).toEqual([moved[0], other, moved[1]]);
    expect(files()).toEqual([to]);
  });

  it("a method breakpoint on the same line of the new path keeps working without a source line", async () => {
    addMethodBreakpoint("shop.Order#pay", { path: from, line: 4 });
    addMethodBreakpoint("shop.Purchase#pay", { path: to, line: 4 });
    await move({ from, to });
    expect(useSpecialBreakpoints.getState().methods.map((m) => [m.name, m.path, m.line])).toEqual([
      ["shop.Order#pay", to, 4],
      ["shop.Purchase#pay", null, null],
    ]);
  });

  it("clears the old path in running sessions and sets the new one, muted or not", async () => {
    const bp = addBreakpoint(from, 12, { suspend: false, logHit: true });
    setMuted(true);
    await flushBreakpoints();
    vi.clearAllMocks();
    useBreakpoints.setState({ status: {} });
    await move({ from, to });
    await vi.waitFor(() => expect(useBreakpoints.getState().status[bp.id]?.verified).toBe(true));
    const sent = { condition: null, hitCondition: null, logMessage: "Breakpoint reached at Purchase.java:13" };
    expect(ipc.debugSetBreakpoints.mock.calls).toEqual([
      [from, []],
      [to, [{ line: 12, enabled: false, ...sent }]],
    ]);
    expect(useBreakpoints.getState().muted).toBe(true);
    // A session that starts later gets no trace of the old path.
    await flushBreakpoints();
    expect(Object.keys(ipc.debugReplaceBreakpoints.mock.calls.at(-1)![0])).toEqual([to]);
  });

  it("keeps the open properties popover on its breakpoint", async () => {
    const bp = addBreakpoint(from, 1);
    openBreakpointPopover(from, bp.id, { x: 1, y: 2 });
    await move({ from, to });
    expect(useOverlays.getState().popover).toMatchObject({ path: to, id: bp.id, x: 1, y: 2 });
    useOverlays.setState({ popover: null });
  });

  it("registers the Breakpoints group in the Bookmarks tool window", () => {
    expect(useBookmarkGroups.getState().groups.get("debugger.breakpoints")).toBe(breakpointsBookmarkGroup);
  });

  it("does nothing for files without breakpoints", async () => {
    addBreakpoint(from, 1);
    await flushBreakpoints();
    vi.clearAllMocks();
    const state = useBreakpoints.getState().byFile;
    await move({ from: `${root}/README.md`, to: `${root}/docs.md` });
    expect(useBreakpoints.getState().byFile).toBe(state);
  });
});
