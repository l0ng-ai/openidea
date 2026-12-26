import { beforeEach, describe, expect, it } from "vitest";
import { ChangeSet, Text } from "@codemirror/state";
import { mapLines } from "../breakpoints/model";
import {
  addFieldWatchpoint,
  addMethodBreakpoint,
  loadSpecialBreakpoints,
  removeAllSpecial,
  sanitizeSpecial,
  setSpecialLines,
  specialAt,
  toDataBreakpoints,
  toFunctionBreakpoints,
  toggleMethodAt,
  updateSpecial,
  useSpecialBreakpoints,
} from "../breakpoints/special";
import { consumeTemporary, breakpointsOf, loadBreakpoints, toggleTemporaryBreakpoint } from "../breakpoints/store";
import { toggleBreakpointSmart } from "../breakpoints/toggle";
import { handleDebugEvent, useDebug, type DebugSession } from "../state";

beforeEach(() => {
  localStorage.clear();
  loadBreakpoints("/p");
  loadSpecialBreakpoints("/p");
  removeAllSpecial();
});

describe("method breakpoints and field watchpoints", () => {
  it("toggles a method breakpoint on its declaration line and persists it", () => {
    const bp = toggleMethodAt("/p/A.java", 4, "a.A#run");
    expect(bp?.name).toBe("a.A#run");
    expect(specialAt("/p/A.java").map((b) => b.line)).toEqual([4]);
    loadSpecialBreakpoints("/p");
    expect(useSpecialBreakpoints.getState().methods.map((m) => m.name)).toEqual(["a.A#run"]);
    expect(toggleMethodAt("/p/A.java", 4, "a.A#run")).toBeNull();
    expect(specialAt("/p/A.java")).toEqual([]);
  });

  it("sends enabled state, conditions and muting to the backend lists", () => {
    const m = addMethodBreakpoint("main.run", { path: "/p/main.go", line: 2 });
    updateSpecial(m.id, { condition: " n > 1 ", enabled: false });
    const f = addFieldWatchpoint({ dataId: "a.A#count", label: "A.count", accessType: "write" });
    expect(addFieldWatchpoint({ dataId: "a.A#count", label: "dup" }).id).toBe(f.id);
    const { methods, fields } = useSpecialBreakpoints.getState();
    expect(toFunctionBreakpoints(methods, false)).toEqual([
      { name: "main.run", path: "/p/main.go", condition: "n > 1", hitCondition: null, enabled: false },
    ]);
    expect(toDataBreakpoints(fields, false)).toEqual([
      { dataId: "a.A#count", path: null, accessType: "write", condition: null, hitCondition: null, enabled: true },
    ]);
    expect(toDataBreakpoints(fields, true)[0]!.enabled).toBe(false);
  });

  it("takes over a breakpoint the debugger sets once its class loads", () => {
    const bp = toggleMethodAt("/p/A.java", 4, "a.A#total")!;
    const wp = addFieldWatchpoint({ dataId: "a.A#total", label: "A.total" }, { path: "/p/A.java", line: 2 });
    useSpecialBreakpoints.setState({
      status: Object.fromEntries([bp, wp].map((b) => [b.id, { verified: false, message: null, line: b.line! }])),
    });
    useDebug.setState({ sessions: { 42: { id: 42, status: "running" } as DebugSession } });
    const states = () => [bp, wp].map((b) => useSpecialBreakpoints.getState().status[b.id]!.verified);

    // An overload has the same name; a disabled one was not sent.
    const off = toggleMethodAt("/p/A.java", 9, "a.A#total")!;
    updateSpecial(off.id, { enabled: false });
    // Another the debugger refused keeps its reason.
    const refused = toggleMethodAt("/p/A.java", 14, "a.A#total")!;
    const reason = { verified: false, message: "Bad hit count", line: 14 };
    useSpecialBreakpoints.setState((s) => ({ status: { ...s.status, [refused.id]: reason } }));
    const set = { verified: true, message: null };
    handleDebugEvent(42, { kind: "functionBreakpointChanged", index: 0, name: "a.A#total", ...set });
    expect(useSpecialBreakpoints.getState().status[off.id]?.verified ?? false).toBe(false);
    expect(useSpecialBreakpoints.getState().status[refused.id]).toEqual(reason);
    expect(states()).toEqual([true, false]);
    handleDebugEvent(42, { kind: "dataBreakpointChanged", index: 0, dataId: "a.A#total", ...set });
    expect(states()).toEqual([true, true]);
    // The list was edited since it was sent.
    const { status } = useSpecialBreakpoints.getState();
    handleDebugEvent(42, { kind: "functionBreakpointChanged", index: 2, name: "a.A#other", ...set });
    expect(useSpecialBreakpoints.getState().status).toBe(status);
    useDebug.setState({ sessions: {} });
  });

  it("follows edits and drops sanitized junk", () => {
    const m = toggleMethodAt("/p/a.py", 3, "run")!;
    const doc = Text.of(["a", "b", "c", "def run():", "  pass"]);
    const changes = ChangeSet.of([{ from: 0, insert: "x\ny\n" }], doc.length);
    setSpecialLines("/p/a.py", mapLines([{ id: m.id, line: 3 }], doc, changes, changes.apply(doc)));
    expect(specialAt("/p/a.py")[0]!.line).toBe(5);
    expect(
      sanitizeSpecial({ methods: [{ name: "" }, { name: "ok", line: 2 }, 3], fields: [{ label: "no id" }] }),
    ).toEqual({
      methods: [expect.objectContaining({ name: "ok", line: 2, enabled: true, kind: "method" })],
      fields: [],
    });
  });

  it("toggles like IDEA: Java declarations get method / field breakpoints, other lines line breakpoints", () => {
    const src = "package a;\nclass A {\n  int count;\n  void run() {\n    count++;\n  }\n}";
    toggleBreakpointSmart("/p/A.java", 3, "java", src);
    toggleBreakpointSmart("/p/A.java", 2, "java", src);
    toggleBreakpointSmart("/p/A.java", 4, "java", src);
    expect(useSpecialBreakpoints.getState().methods.map((m) => m.name)).toEqual(["a.A#run"]);
    expect(useSpecialBreakpoints.getState().fields.map((f) => f.dataId)).toEqual(["a.A#count"]);
    expect(breakpointsOf("/p/A.java").map((b) => b.line)).toEqual([4]);
    // Again on the declaration: removed.
    toggleBreakpointSmart("/p/A.java", 3, "java", src);
    expect(useSpecialBreakpoints.getState().methods).toEqual([]);
    // A call after `throw` or `else` is a statement.
    const call = "package a;\nclass B {\n  void run() {\n    if (ok) return;\n    else throw failure(1);\n  }\n}";
    toggleBreakpointSmart("/p/B.java", 4, "java", call);
    expect(useSpecialBreakpoints.getState().methods).toEqual([]);
    expect(breakpointsOf("/p/B.java").map((b) => b.line)).toEqual([4]);
    // Python `def` lines stay line breakpoints.
    toggleBreakpointSmart("/p/a.py", 0, "python", "def run():\n  pass");
    expect(breakpointsOf("/p/a.py").map((b) => b.line)).toEqual([0]);
  });
});

describe("temporary line breakpoints", () => {
  it("are removed after the first hit", () => {
    toggleTemporaryBreakpoint("/p/a.py", 7);
    expect(breakpointsOf("/p/a.py")[0]).toMatchObject({ line: 7, temporary: true });
    expect(consumeTemporary("/p/a.py", 6)).toBe(false);
    expect(consumeTemporary("/p/a.py", 7)).toBe(true);
    expect(breakpointsOf("/p/a.py")).toEqual([]);
  });

  it("survive a reload and toggle off", () => {
    toggleTemporaryBreakpoint("/p/a.py", 2);
    loadBreakpoints("/p");
    expect(breakpointsOf("/p/a.py")[0]!.temporary).toBe(true);
    toggleTemporaryBreakpoint("/p/a.py", 2);
    expect(breakpointsOf("/p/a.py")).toEqual([]);
  });
});
