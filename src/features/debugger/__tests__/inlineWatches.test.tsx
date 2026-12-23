import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

type Answer = { status: "ok"; data: unknown } | { status: "error"; error: { kind: string; message: string } };
const mocks = vi.hoisted(() => ({
  asked: [] as Array<[number, number | null, string, string | null]>,
  answer: (_expression: string): unknown => null,
  editor: null as unknown,
  promptInput: vi.fn(),
}));
vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  activeEditor: () => mocks.editor,
}));
vi.mock("@/workbench/inputDialogs", async (original) => ({
  ...(await original<typeof import("@/workbench/inputDialogs")>()),
  promptInput: mocks.promptInput,
}));
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      debugStop: () => Promise.resolve({ status: "ok", data: null }),
      debugEvaluateIn: (session: number, frame: number | null, expression: string, context: string | null) => {
        mocks.asked.push([session, frame, expression, context]);
        return mocks.answer(expression);
      },
    },
  };
});

import type { DebugSessionId, StackFrame } from "@/platform/ipc";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { hideContextMenu, useContextMenuStore } from "@/ui";
import { mirroredChange, useEditorRegistry, type TextEditorHandle } from "@/editor/api";
import { registerDebugActions } from "../actions";
import { breakpointGutter } from "../editor/breakpointGutter";
import { executionPoint } from "../editor/execution";
import { inlineWatches } from "../editor/inlineWatch";
import editorStyles from "../editor/editor.module.css";
import {
  addInlineWatch,
  editInlineWatch,
  installInlineWatchEvaluation,
  loadInlineWatches,
  moveInlineWatches,
  removeInlineWatch,
  useInlineWatches,
  type WatchPlace,
} from "../inlineWatches";
import { adoptSession, resetSessions, resumeExecution, selectFrame, updateExecutionPoint, useDebug } from "../state";
import { VariablesView, type VarRoot } from "../ui/VariablesView";

const FILE = "/p/src/Order.java";
const OTHER = "/p/src/Cart.java";
const KEY = "openidea.debugger.inlineWatches:/p";
const ID = 1 as DebugSessionId;

const value = (text: string): Answer => ({
  status: "ok",
  data: { name: "", value: text, typeName: null, variablesReference: 0, evaluateName: null },
});
const frame = (id: number, path: string, line: number) =>
  ({ id, name: `f${id}`, path, line, column: 0, presentationHint: null }) as StackFrame;
const pause = () => {
  adoptSession(ID, {
    name: "app",
    adapter: "debugpy",
    status: "paused",
    selectedFrame: 11,
    frames: [frame(11, FILE, 1), frame(12, OTHER, 0)],
  });
  updateExecutionPoint();
};
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const list = () => useInlineWatches.getState().watches.map((w) => [w.path, w.line, w.expression]);
const asked = () => mocks.asked.map((a) => a[2]);
const idOf = (expression: string) => useInlineWatches.getState().watches.find((w) => w.expression === expression)!.id;

let dispose = () => {};
const views: EditorView[] = [];
function open(doc: string, path = FILE) {
  const ctx = { doc: 1, path, language: "java", uiMode: null, readOnly: false };
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [breakpointGutter(ctx), executionPoint(ctx), inlineWatches(ctx)] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
/** The watches drawn on each line. */
const drawn = (view: EditorView) =>
  [...view.dom.querySelectorAll(".cm-line")].map((l) =>
    [...l.querySelectorAll(`.${editorStyles.inlineWatch}`)].map((w) => w.textContent),
  );

beforeEach(() => {
  localStorage.clear();
  mocks.asked.length = 0;
  mocks.answer = (expression) => Promise.resolve(value(`<${expression}>`));
  loadInlineWatches("/p");
  dispose = installInlineWatchEvaluation();
});
afterEach(() => {
  cleanup();
  views.splice(0).forEach((v) => v.destroy());
  dispose();
  resetSessions();
  loadInlineWatches(null);
});

describe("stored inline watches", () => {
  it("are kept per project, without blanks and duplicates", () => {
    addInlineWatch(FILE, 1, " total ");
    addInlineWatch(FILE, 1, "total");
    addInlineWatch(FILE, 1, "  ");
    addInlineWatch(FILE, 2, "total");
    const expected = [
      [FILE, 1, "total"],
      [FILE, 2, "total"],
    ];
    expect(list()).toEqual(expected);
    loadInlineWatches("/q");
    expect(list()).toEqual([]);
    loadInlineWatches("/p");
    expect(list()).toEqual(expected);
  });

  it("start empty from unreadable data and skip damaged entries", () => {
    localStorage.setItem(KEY, "{");
    loadInlineWatches("/p");
    expect(list()).toEqual([]);
    const good = { id: "a", path: FILE, line: 0, expression: "x" };
    localStorage.setItem(KEY, JSON.stringify([null, 1, { ...good, line: -1 }, { ...good, expression: "" }, good]));
    loadInlineWatches("/p");
    expect(list()).toEqual([[FILE, 0, "x"]]);
  });

  it("without a project nothing is stored", () => {
    loadInlineWatches(null);
    addInlineWatch(FILE, 0, "x");
    expect(localStorage.length).toBe(0);
  });

  it("follow a renamed file and folder", () => {
    addInlineWatch(FILE, 1, "a");
    addInlineWatch("/p/src-old/A.java", 1, "b");
    moveInlineWatches([{ from: "/p/src", to: "/p/lib" }]);
    expect(list()).toEqual([
      ["/p/lib/Order.java", 1, "a"],
      ["/p/src-old/A.java", 1, "b"],
    ]);
  });
});

describe("evaluation", () => {
  it("evaluates the watches of the selected frame's file, again at every stop", async () => {
    addInlineWatch(FILE, 1, "a");
    addInlineWatch(OTHER, 0, "b");
    expect(mocks.asked).toEqual([]);
    pause();
    await settle();
    expect(mocks.asked).toEqual([[ID, 11, "a", "watch"]]);
    selectFrame(ID, 12);
    await settle();
    expect(mocks.asked[1]).toEqual([ID, 12, "b", "watch"]);
    useDebug.setState((s) => ({ stopSeq: s.stopSeq + 1 }));
    await settle();
    expect(asked()).toEqual(["a", "b", "b"]);
  });

  it("evaluates only the added or edited watch between stops", async () => {
    addInlineWatch(FILE, 1, "a");
    pause();
    await settle();
    addInlineWatch(FILE, 2, "b");
    await settle();
    editInlineWatch(idOf("b"), "c");
    await settle();
    removeInlineWatch(idOf("a"));
    await settle();
    expect(asked()).toEqual(["a", "b", "c"]);
  });

  it("an edited watch doesn't show the previous expression's value while it is evaluated", async () => {
    addInlineWatch(FILE, 1, "a");
    pause();
    const view = open("one\ntwo");
    await settle();
    let answer: (a: Answer) => void = () => {};
    mocks.answer = () => new Promise<Answer>((resolve) => (answer = resolve));
    editInlineWatch(idOf("a"), "slow");
    await settle();
    expect(drawn(view)).toEqual([[], []]);
    answer(value("done"));
    await settle();
    expect(drawn(view)).toEqual([[], ["slow: done"]]);
  });

  it("drops an answer that arrives after the program resumed", async () => {
    let answer: (a: Answer) => void = () => {};
    mocks.answer = () => new Promise<Answer>((resolve) => (answer = resolve));
    addInlineWatch(FILE, 1, "slow");
    pause();
    await settle();
    await resumeExecution(ID, () => Promise.resolve());
    answer(value("late"));
    await settle();
    expect(useInlineWatches.getState()).toMatchObject({ stop: null, results: {} });
  });
});

describe("in the editor", () => {
  it("shows values and errors at the end of the line while the file's frame is selected", async () => {
    mocks.answer = (e) =>
      Promise.resolve(
        e === "bad" ? { status: "error", error: { kind: "internal", message: "not found" } } : value(`<${e}>`),
      );
    const view = open("one\ntwo\nthree");
    addInlineWatch(FILE, 1, "a");
    addInlineWatch(FILE, 1, "bad");
    addInlineWatch(FILE, 9, "past the end");
    await settle();
    expect(drawn(view)).toEqual([[], [], []]);
    pause();
    await settle();
    expect(drawn(view)).toEqual([[], ["a: <a>", "bad: not found"], []]);
    selectFrame(ID, 12);
    await settle();
    expect(drawn(view)).toEqual([[], [], []]);
    selectFrame(ID, 11);
    await settle();
    await resumeExecution(ID, () => Promise.resolve());
    await settle();
    expect(drawn(view)).toEqual([[], [], []]);
  });

  it("follows its line through edits, with every watch of the line", async () => {
    addInlineWatch(FILE, 1, "a");
    addInlineWatch(FILE, 1, "b");
    pause();
    const view = open("one\ntwo\nthree");
    await settle();
    view.dispatch({ changes: { from: 0, insert: "zero\n" } });
    expect(drawn(view)).toEqual([[], [], ["a: <a>", "b: <b>"], []]);
    // A new line after the watched one leaves the watches where they are.
    view.dispatch({ changes: { from: view.state.doc.line(3).to, insert: "\nnew" } });
    expect(drawn(view)).toEqual([[], [], ["a: <a>", "b: <b>"], [], []]);
    loadInlineWatches("/p");
    expect(list().map((w) => w[1])).toEqual([2, 2]);
    expect(asked()).toEqual(["a", "b"]);
  });

  it("an edit mirrored to a split pane moves the line once", async () => {
    addInlineWatch(FILE, 1, "a");
    pause();
    const [left, right] = [open("one\ntwo"), open("one\ntwo")];
    await settle();
    const changes = { from: 0, insert: "zero\n" };
    left!.dispatch({ changes });
    right!.dispatch({ changes, annotations: mirroredChange.of(true) });
    await settle();
    expect(list()).toEqual([[FILE, 2, "a"]]);
    expect(drawn(right!)).toEqual([[], [], ["a: <a>"]]);
  });

  it("the cross removes the watch", async () => {
    addInlineWatch(FILE, 0, "a");
    addInlineWatch(FILE, 0, "b");
    pause();
    const view = open("one");
    await settle();
    fireEvent.click(within(view.dom).getByRole("button", { name: "Remove Inline Watch: a" }));
    await settle();
    expect(drawn(view)).toEqual([["b: <b>"]]);
  });
});

describe("Add Inline Watch", () => {
  let unregister = () => {};
  beforeEach(() => {
    unregister = registerDebugActions();
    setContext("textEditorActive", true);
    setContext("debugSessionPaused", true);
    mocks.promptInput.mockReset();
  });
  afterEach(() => {
    unregister();
    setContext("textEditorActive", false);
    setContext("debugSessionPaused", false);
    mocks.editor = null;
  });
  const run = (doc: string, anchor: number, head = anchor) => {
    const view = open(doc);
    view.dispatch({ selection: { anchor, head } });
    mocks.editor = { view, ctx: { path: FILE } };
    return executeAction("debug.addInlineWatch");
  };

  it("takes the selection, or the expression at the caret", async () => {
    await run("x\ntotal + tax", 2, 13);
    await run("x\ntotal + tax", 3);
    expect(list()).toEqual([
      [FILE, 1, "total + tax"],
      [FILE, 1, "total"],
    ]);
    expect(mocks.promptInput).not.toHaveBeenCalled();
  });

  it("a line selected with its line break keeps the watch on that line", async () => {
    await run("x\ntotal + tax\ny", 2, 14);
    expect(list()).toEqual([[FILE, 1, "total + tax"]]);
  });

  it("asks for an expression on a line without one, and adds nothing when cancelled", async () => {
    mocks.promptInput.mockResolvedValueOnce(null).mockResolvedValueOnce("items.size()");
    await run("x\n\n", 2);
    expect(list()).toEqual([]);
    await run("x\n\n", 2);
    expect(list()).toEqual([[FILE, 1, "items.size()"]]);
  });
});

describe("in the Variables view", () => {
  const local: VarRoot = {
    key: "order",
    kind: "var",
    variable: {
      name: "order",
      value: "1",
      typeName: "Order",
      variablesReference: 0,
      evaluateName: "order",
      lazy: false,
    },
    container: 100,
  };
  const show = (roots: VarRoot[], watchPlace?: WatchPlace) =>
    render(<VariablesView roots={roots} session={ID} watchPlace={watchPlace} aria-label="Variables" />);
  const row = () => within(screen.getByRole("tree")).getAllByRole("treeitem")[0]!;
  const menu = () => {
    fireEvent.contextMenu(row());
    const items = useContextMenuStore.getState().menu?.items ?? [];
    act(() => hideContextMenu());
    return items.flatMap((i) => ("label" in i ? [i as { label: string; run: () => void }] : []));
  };
  const watchRow = (): VarRoot => {
    const inlineWatch = useInlineWatches.getState().watches[0]!;
    return { key: "inline", kind: "watch", name: "a", variable: null, error: null, inlineWatch };
  };

  it("Add as Inline Watch uses the execution line, or the line of the value the hint is for", () => {
    pause();
    show([local]);
    menu()
      .find((i) => i.label === "Add as Inline Watch")!
      .run();
    cleanup();
    show([local], { path: OTHER, line: 0 });
    menu()
      .find((i) => i.label === "Add as Inline Watch")!
      .run();
    expect(list()).toEqual([
      [FILE, 1, "order"],
      [OTHER, 0, "order"],
    ]);
  });

  it("Add as Inline Watch uses the execution line where an edit moved it", async () => {
    pause();
    const view = open("one\ntwo");
    await settle();
    useEditorRegistry.setState({ editors: new Set([{ view, ctx: { path: FILE } } as TextEditorHandle]) });
    view.dispatch({ changes: { from: 0, insert: "zero\n" } });
    show([local]);
    menu()
      .find((i) => i.label === "Add as Inline Watch")!
      .run();
    useEditorRegistry.setState({ editors: new Set() });
    expect(list()).toEqual([[FILE, 2, "order"]]);
  });

  it("isn't offered while the program runs", async () => {
    pause();
    await resumeExecution(ID, () => Promise.resolve());
    show([local]);
    expect(menu().map((i) => i.label)).not.toContain("Add as Inline Watch");
  });

  it("an inline watch names its line and is removed on its own, not the watch with the same expression", () => {
    addInlineWatch(FILE, 1, "a");
    useDebug.setState({ watches: ["a"] });
    pause();
    show([watchRow()]);
    expect(row().textContent).toContain("Order.java:2");
    const labels = menu().map((i) => i.label);
    expect(labels).toContain("Edit Inline Watch…");
    expect(labels).not.toContain("Remove Watch");
    expect(labels).not.toContain("Move Watch Up");
    fireEvent.mouseDown(row(), { button: 0 });
    fireEvent.keyDown(row(), { key: "Delete" });
    expect(list()).toEqual([]);
    expect(useDebug.getState().watches).toEqual(["a"]);
  });
});
