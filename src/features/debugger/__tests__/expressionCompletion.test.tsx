import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const { completions } = vi.hoisted(() => ({ completions: vi.fn() }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return { ...real, commands: { ...real.commands, debugCompletions: completions } };
});

import { registerAction } from "@/platform/actions";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { useDebug, type DebugSession } from "../state";
import { DebuggerOverlays } from "../ui/Overlays";
import { applyCompletion, completionPrefix, matchingCompletions } from "../ui/ExpressionCompletion";
import { expressionItem, spliceExpression } from "../conditionCompletion";
import { openEvaluateDialog, useOverlays } from "../ui/popoverStore";
import { fieldValue, setFieldText } from "@/test/editorField";

const session: DebugSession = {
  id: 1,
  name: "main",
  adapter: "java",
  parent: null,
  launch: null,
  process: null,
  status: "paused",
  stoppedThread: 1,
  stopReason: "breakpoint",
  stopDescription: null,
  threads: [{ id: 1, name: "main" }],
  selectedThread: 1,
  frames: [{ id: 7, name: "run", path: "/p/App.java", line: 11, column: 0, presentationHint: null }],
  selectedFrame: 7,
  hits: 1,
  stops: 0,
  exitCode: null,
  caps: null,
};

afterEach(() => {
  act(() => useOverlays.setState({ evaluate: null }));
  completions.mockReset();
  vi.useRealTimers();
});

describe("expression completion", () => {
  it("replaces the identifier before the caret and keeps matching as more is typed", () => {
    expect(completionPrefix("request.getHe", 13)).toBe("getHe");
    expect(completionPrefix("request.", 8)).toBe("");
    const items = [
      { label: "getHeader(String)", text: "getHeader(", kind: "method", detail: null, sortText: null },
      { label: "getMethod()", text: null, kind: "method", detail: null, sortText: null },
    ];
    expect(matchingCompletions(items, "getHe").map((i) => i.label)).toEqual(["getHeader(String)"]);
    expect(applyCompletion("request.getHe + 1", 13, items[0]!)).toEqual({ text: "request.getHeader( + 1", caret: 18 });
    const members = ["__init__", "name", "_cache", "age", "name"].map((label) => ({
      label,
      text: null,
      kind: null,
      detail: null,
      sortText: null,
    }));
    expect(matchingCompletions(members, "").map((i) => i.label)).toEqual(["age", "name", "__init__", "_cache"]);
    expect(matchingCompletions(members, "_").map((i) => i.label)).toEqual(["__init__", "_cache"]);
    const named = ["Request", "request"].map((label) => ({
      label,
      text: null,
      kind: null,
      detail: null,
      sortText: null,
    }));
    expect(matchingCompletions(named, "requ").map((i) => i.label)).toEqual(["request", "Request"]);
  });

  it("offers the adapter's completions in Evaluate for the selected frame and inserts the chosen one", async () => {
    vi.useFakeTimers();
    completions.mockResolvedValue({
      status: "ok",
      data: [
        { label: "clientId", text: null, kind: "variable", detail: "String", sortText: null },
        { label: "clone()", text: "clone()", kind: "method", detail: null, sortText: null },
      ],
    });
    useDebug.setState({ sessions: { 1: session }, active: 1 });
    render(<DebuggerOverlays />);
    act(() => openEvaluateDialog());
    const field = screen.getByRole("textbox", { name: "Expression" });
    setFieldText(field, "cl");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(completions).toHaveBeenCalledWith(1, 7, "cl", 0, 2);
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["clientIdString", "clone()"]);
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(fieldValue(field)).toBe("clone()");
    expect(screen.queryByRole("option")).toBeNull();
    // The dialog stays open: Enter went to the completion, not to Evaluate.
    expect(useOverlays.getState().evaluate).not.toBeNull();
  });

  it("narrows the current completions locally while more of the same identifier is typed", async () => {
    vi.useFakeTimers();
    completions.mockResolvedValue({
      status: "ok",
      data: [
        { label: "clientId", text: null, kind: "variable", detail: "String", sortText: null },
        { label: "clone()", text: "clone()", kind: "method", detail: null, sortText: null },
        { label: "count", text: null, kind: "variable", detail: "int", sortText: null },
      ],
    });
    useDebug.setState({ sessions: { 1: session }, active: 1 });
    render(<DebuggerOverlays />);
    act(() => openEvaluateDialog());
    const field = screen.getByRole("textbox", { name: "Expression" });
    setFieldText(field, "c");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(completions).toHaveBeenCalledTimes(1);
    expect(completions).toHaveBeenLastCalledWith(1, 7, "c", 0, 1);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["clientIdString", "clone()", "countint"]);
    setFieldText(field, "cl");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(completions).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["clientIdString", "clone()"]);
  });

  it("requests again when the current completions may have been cut short", async () => {
    vi.useFakeTimers();
    completions.mockResolvedValue({
      status: "ok",
      data: Array.from({ length: 50 }, (_, i) => ({
        label: `client${i}`,
        text: null,
        kind: "variable",
        detail: null,
        sortText: null,
      })),
    });
    useDebug.setState({ sessions: { 1: session }, active: 1 });
    render(<DebuggerOverlays />);
    act(() => openEvaluateDialog());
    const field = screen.getByRole("textbox", { name: "Expression" });
    setFieldText(field, "c");
    await act(() => vi.advanceTimersByTimeAsync(200));
    setFieldText(field, "cl");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(completions).toHaveBeenCalledTimes(2);
    expect(completions).toHaveBeenLastCalledWith(1, 7, "cl", 0, 2);
  });

  it("requests again after backspace, a dot, an empty result, or an explicit request", async () => {
    vi.useFakeTimers();
    completions.mockResolvedValueOnce({ status: "ok", data: [] });
    completions.mockResolvedValue({
      status: "ok",
      data: [
        { label: "clientId", text: null, kind: "variable", detail: "String", sortText: null },
        { label: "clone()", text: "clone()", kind: "method", detail: null, sortText: null },
      ],
    });
    useDebug.setState({ sessions: { 1: session }, active: 1 });
    render(<DebuggerOverlays />);
    act(() => openEvaluateDialog());
    const field = screen.getByRole("textbox", { name: "Expression" });

    // An empty result is never reused.
    setFieldText(field, "c");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(completions).toHaveBeenCalledTimes(1);
    expect(screen.queryAllByRole("option")).toEqual([]);

    setFieldText(field, "cl");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(completions).toHaveBeenCalledTimes(2);
    expect(completions).toHaveBeenLastCalledWith(1, 7, "cl", 0, 2);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["clientIdString", "clone()"]);

    // Backspace shrinks the prefix: ask again.
    setFieldText(field, "c");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(completions).toHaveBeenCalledTimes(3);
    expect(completions).toHaveBeenLastCalledWith(1, 7, "c", 0, 1);

    // Growing it again narrows the current items locally.
    setFieldText(field, "cl");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(completions).toHaveBeenCalledTimes(3);

    // An explicit request always goes to the adapter.
    await act(async () => {
      fireEvent.keyDown(field, { key: " ", code: "Space", ctrlKey: true });
    });
    expect(completions).toHaveBeenCalledTimes(4);
    expect(completions).toHaveBeenLastCalledWith(1, 7, "cl", 0, 2);

    // A `.` changes the head: ask again.
    setFieldText(field, "cl.");
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(completions).toHaveBeenCalledTimes(5);
    expect(completions).toHaveBeenLastCalledWith(1, 7, "cl.", 0, 3);
  });

  it("keeps ⌃Space in the field instead of running the keymap's completion for an editor", async () => {
    completions.mockResolvedValue({ status: "ok", data: [] });
    useDebug.setState({ sessions: { 1: session }, active: 1 });
    const editorCompletion = vi.fn();
    useKeymap.setState({ preset: "intellij-macos", overrides: { "test.completion": ["Ctrl+Space"] } });
    const dispose = [
      registerAction({ id: "test.completion", title: "Completion", run: editorCompletion }),
      installKeyboardDispatcher(),
    ];
    try {
      render(<DebuggerOverlays />);
      act(() => openEvaluateDialog());
      const field = screen.getByRole("textbox", { name: "Expression" });
      field.focus();
      await act(async () => {
        fireEvent.keyDown(field, { key: " ", code: "Space", ctrlKey: true });
      });
      expect(editorCompletion).not.toHaveBeenCalled();
      expect(completions).toHaveBeenCalled();
    } finally {
      dispose.forEach((d) => d());
      useKeymap.setState({ overrides: {} });
    }
  });

  it("splices a breakpoint's expression before its line, indented like it, for the language server", () => {
    const text = "class A {\n  void run(int count) {\n    go(count);\n  }\n}";
    expect(spliceExpression(text, 2, "order.")).toEqual({
      text: "class A {\n  void run(int count) {\n    order.\n    go(count);\n  }\n}",
      pos: { line: 2, col: 10 },
    });
    expect(spliceExpression("a\r\n\tb\r\n", 1, "x").text).toBe("a\r\n\tx\n\tb\r\n");
  });

  it("inserts a language server item as plain text with the caret at its first argument", () => {
    const item = (insertText: string, isSnippet: boolean) =>
      expressionItem({
        label: "equals",
        labelDetail: "(Object obj)",
        labelDescription: "boolean",
        detail: null,
        kind: "method",
        sortText: "1",
        insertText,
        isSnippet,
      } as never);
    expect(item("equals(${1:obj})", true)).toEqual({
      label: "equals(Object obj)",
      text: "equals()",
      caret: 7,
      kind: "method",
      detail: "boolean",
      sortText: "1",
    });
    expect(item("equals($0)", true)).toMatchObject({ text: "equals()", caret: 7 });
    expect(item("total", false)).toMatchObject({ text: "total", caret: 5 });
    expect(applyCompletion("o.eq", 4, item("equals(${1:obj})", true))).toEqual({ text: "o.equals()", caret: 9 });
  });
});
