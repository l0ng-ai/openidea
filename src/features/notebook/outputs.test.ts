import { describe, expect, it } from "vitest";
import type { NotebookOutputEvent, NotebookSnapshot } from "@/bindings";
import { cellOutputText, errorOutputText, isErrorOutput, outputCopyText, OutputReducer } from "./outputs";

function notebook(): NotebookSnapshot {
  return {
    id: "document-a",
    path: "/p/example.ipynb",
    version: 1,
    dirty: false,
    nbformat: 4,
    nbformatMinor: 5,
    metadata: {},
    canUndo: false,
    canRedo: false,
    cells: [
      {
        id: "cell-a",
        cellType: "code",
        source: "print('old')",
        metadata: {},
        attachments: {},
        executionCount: 1,
        outputs: [{ output_type: "stream", name: "stdout", text: "old\n" }],
      },
    ],
  };
}
function event(
  kind: string,
  version: number,
  content: NotebookOutputEvent["content"],
  patch: Partial<NotebookOutputEvent> = {},
): NotebookOutputEvent {
  return {
    id: "document-a",
    path: "/p/example.ipynb",
    cell: "cell-a",
    msgId: "request-a",
    kind,
    version,
    dirty: true,
    changedCells: ["cell-a"],
    content,
    ...patch,
  };
}

describe("notebook output transitions", () => {
  it("defers wait-clear without changing bytes and reconciles its consuming output exactly once", () => {
    const reducer = new OutputReducer();
    const original = notebook();
    const waiting = reducer.reduce(original, event("clear_output", 1, { wait: true })).snapshot;
    expect(waiting.cells[0]!.outputs).toEqual(original.cells[0]!.outputs);
    const consumed = reducer.reduce(waiting, event("stream", 2, { name: "stdout", text: "new" }));
    expect(consumed.refresh).toBe(true);
    expect(consumed.snapshot.cells[0]!.outputs).toEqual(original.cells[0]!.outputs);
    const recovered = {
      ...original,
      version: 2,
      dirty: true,
      cells: [
        {
          ...original.cells[0]!,
          outputs: [{ output_type: "stream", name: "stdout", text: "new" }],
        },
      ],
    };
    const second = reducer.reduce(recovered, event("stream", 3, { name: "stdout", text: " output\n" })).snapshot;
    expect(second.cells[0]!.outputs).toEqual([{ output_type: "stream", name: "stdout", text: "new output\n" }]);
    expect(second.dirty).toBe(true);
  });

  it("coalesces only adjacent streams of the same name, preserving stderr order", () => {
    const reducer = new OutputReducer();
    let state = notebook();
    state = reducer.reduce(state, event("clear_output", 2, { wait: false })).snapshot;
    state = reducer.reduce(state, event("stream", 3, { name: "stderr", text: "warning\n" })).snapshot;
    state = reducer.reduce(state, event("stream", 4, { name: "stdout", text: "result\n" })).snapshot;
    expect(state.cells[0]!.outputs).toEqual([
      { output_type: "stream", name: "stderr", text: "warning\n" },
      { output_type: "stream", name: "stdout", text: "result\n" },
    ]);
  });

  it("requires authoritative reconciliation for cross-cell displays without duplicating an output", () => {
    const reducer = new OutputReducer();
    const state = notebook();
    const result = reducer.reduce(
      state,
      event(
        "update_display_data",
        2,
        { data: { "text/plain": "updated" }, transient: { display_id: "display-a" } },
        { changedCells: ["cell-a", "earlier-cell"] },
      ),
    );
    expect(result.refresh).toBe(true);
    expect(result.snapshot.cells[0]!.outputs).toEqual(state.cells[0]!.outputs);
    expect(result.snapshot.version).toBe(1);
  });

  it("does not clear twice after recovering a stream revision gap", () => {
    const reducer = new OutputReducer();
    let state = notebook();
    reducer.reduce(state, event("clear_output", 1, { wait: true }));
    expect(reducer.reduce(state, event("stream", 4, { name: "stdout", text: "recovered" })).refresh).toBe(true);
    state = {
      ...state,
      version: 4,
      cells: [{ ...state.cells[0]!, outputs: [{ output_type: "stream", name: "stdout", text: "recovered" }] }],
    };
    state = reducer.reduce(state, event("stream", 5, { name: "stdout", text: "+next" })).snapshot;
    expect(state.cells[0]!.outputs).toEqual([{ output_type: "stream", name: "stdout", text: "recovered+next" }]);
  });

  it("does not erase already-reconciled output when a snapshot overtakes a deferred clear", () => {
    const reducer = new OutputReducer();
    const original = notebook();
    reducer.reduce(original, event("clear_output", 1, { wait: true }));
    const recovered = {
      ...original,
      version: 2,
      cells: [
        {
          ...original.cells[0]!,
          outputs: [{ output_type: "stream", name: "stdout", text: "new" }],
        },
      ],
    };
    const next = reducer.reduce(recovered, event("stream", 3, { name: "stdout", text: "+next" }));
    expect(next.refresh).toBe(true);
    expect(next.snapshot.cells[0]!.outputs).toEqual([{ output_type: "stream", name: "stdout", text: "new" }]);
  });

  it("repairs an overtaken clear and a lost transient clear rather than appending to old output", () => {
    const reducer = new OutputReducer();
    const acknowledged = { ...notebook(), version: 2 };
    reducer.reduce(acknowledged, event("clear_output", 1, { wait: true }));
    expect(reducer.reduce(acknowledged, event("stream", 3, { name: "stdout", text: "replacement" })).refresh).toBe(
      true,
    );
    reducer.reset();
    reducer.recover();
    expect(reducer.reduce(acknowledged, event("stream", 3, { name: "stdout", text: "replacement" })).refresh).toBe(
      true,
    );
  });

  it("changes only the execution count on execute_input, matching the backend commit", () => {
    const original = notebook();
    const next = new OutputReducer().reduce(original, event("execute_input", 2, { execution_count: 2 })).snapshot;
    expect(next.cells[0]!.executionCount).toBe(2);
    expect(next.cells[0]!.outputs).toEqual(original.cells[0]!.outputs);
  });

  it("drops old incarnations and duplicate revisions, and removes transient display ids", () => {
    const reducer = new OutputReducer();
    const state = notebook();
    const wrong = reducer.reduce(state, event("stream", 2, { text: "stale" }, { id: "old-document" }));
    expect(wrong.snapshot).toBe(state);
    const display = event("display_data", 2, {
      data: { "text/plain": "hello" },
      metadata: {},
      transient: { display_id: "temporary" },
    });
    const result = reducer.reduce(state, display).snapshot;
    expect(result.cells[0]!.outputs.at(-1)).toEqual({
      output_type: "display_data",
      data: { "text/plain": "hello" },
      metadata: {},
    });
    expect(reducer.reduce(result, display).snapshot).toBe(result);
  });
});

describe("notebook run times", () => {
  it("adds each time to metadata.execution, keeping other metadata", () => {
    const original = notebook();
    original.cells[0]!.metadata = { tags: ["keep"] };
    const reducer = new OutputReducer();
    const started = reducer.reduce(original, event("execution_timing", 2, { key: "iopub.status.busy", date: "a" }));
    const ended = reducer.reduce(
      started.snapshot,
      event("execution_timing", 3, { key: "shell.execute_reply", date: "b" }),
    );
    expect(ended.snapshot.cells[0]!.metadata).toEqual({
      tags: ["keep"],
      execution: { "iopub.status.busy": "a", "shell.execute_reply": "b" },
    });
    expect(ended.snapshot.cells[0]!.outputs).toEqual(original.cells[0]!.outputs);
  });
});

describe("notebook output copy helpers", () => {
  it("extracts copyable text across stream, display_data, execute_result, and error outputs", () => {
    expect(outputCopyText({ output_type: "stream", name: "stdout", text: "line 1\nline 2\n" })).toBe(
      "line 1\nline 2\n",
    );
    expect(outputCopyText({ output_type: "stream", name: "stderr", text: "\x1b[33mwarn\x1b[0m\n" })).toBe("warn\n");
    expect(outputCopyText({ output_type: "display_data", data: { "text/plain": "plain text" } })).toBe("plain text");
    expect(
      outputCopyText({
        output_type: "execute_result",
        data: { "text/html": "<b>42</b>", "text/plain": "42" },
      }),
    ).toBe("42");
    expect(outputCopyText({ output_type: "display_data", data: { "text/html": "<p>only html</p>" } })).toBe(
      "<p>only html</p>",
    );
    expect(
      outputCopyText({
        output_type: "error",
        ename: "ValueError",
        evalue: "bad",
        traceback: ["\x1b[31mTraceback (most recent call last):\x1b[0m", "ValueError: bad"],
      }),
    ).toBe("Traceback (most recent call last):\nValueError: bad");
    expect(outputCopyText({ output_type: "error", ename: "ZeroDivisionError", evalue: "division by zero" })).toBe(
      "ZeroDivisionError: division by zero",
    );
    expect(errorOutputText({ output_type: "error", ename: "RuntimeError" })).toBe("RuntimeError");
    expect(outputCopyText({ output_type: "display_data", data: { "image/png": "iVBORw0KGgo=" } })).toBeNull();
    expect(outputCopyText({ output_type: "custom_unknown", data: {} })).toBeNull();
  });

  it("keeps normal and error outputs separate and preserves text beyond the preview limit", () => {
    const longTrace = `${"frame\n".repeat(40_000)}ValueError: boom`;
    expect(longTrace.length).toBeGreaterThan(200_000);
    const outputs = [
      { output_type: "stream", name: "stdout", text: "step 1\n" },
      { output_type: "stream", name: "stderr", text: "warning\n" },
      { output_type: "execute_result", data: { "text/plain": "99" } },
      { output_type: "error", traceback: [longTrace] },
    ];
    expect(outputs.map(isErrorOutput)).toEqual([false, true, false, true]);
    expect(cellOutputText(outputs, "normal")).toBe("step 1\n99");
    expect(cellOutputText(outputs, "error")).toBe(`warning\n${longTrace}`);
    expect(cellOutputText([{ output_type: "stream", name: "stdout", text: "ok" }], "error")).toBeNull();
    expect(cellOutputText([{ output_type: "error", ename: "E", evalue: "x" }], "normal")).toBeNull();
  });
});
