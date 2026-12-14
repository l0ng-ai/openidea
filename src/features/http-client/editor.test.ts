import { expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { httpEditorExtension, refreshForAction, refreshRequests, requestAtCaret, requestsField } from "./editor";
import { parseRequests, runRequest } from "./store";

vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  parseRequests: vi.fn(),
  runRequest: vi.fn(),
}));

it("clears stale gutter markers when parsing fails", async () => {
  const view = new EditorView({
    state: EditorState.create({ doc: "GET /", extensions: [requestsField] }),
  });
  vi.mocked(parseRequests)
    .mockResolvedValueOnce([{ index: 0, name: null, method: "GET", url: "/", line: 0, startLine: 0, endLine: 0 }])
    .mockRejectedValueOnce(new Error("unclosed"));
  try {
    await refreshRequests(view);
    expect(view.state.field(requestsField)).toHaveLength(1);
    view.dispatch({ changes: { from: 0, insert: "< {%\n" } });
    await expect(refreshRequests(view)).rejects.toThrow("unclosed");
    expect(view.state.field(requestsField)).toEqual([]);
  } finally {
    view.destroy();
  }
});

it("aborts an action when the document changes during parsing", async () => {
  const view = new EditorView({
    state: EditorState.create({ doc: "GET /", extensions: [requestsField] }),
  });
  vi.mocked(parseRequests)
    .mockResolvedValueOnce([{ index: 0, name: null, method: "GET", url: "/", line: 0, startLine: 0, endLine: 0 }])
    .mockResolvedValueOnce([]);
  try {
    await refreshRequests(view);
    expect(requestAtCaret(view)?.url).toBe("/");
    const refreshed = refreshForAction(view);
    view.dispatch({ changes: { from: 0, insert: "GET /new\n###\n" } });
    expect(requestAtCaret(view)).toBeNull();
    await expect(refreshed).resolves.toBe(false);
  } finally {
    view.destroy();
  }
});

it.each(["mapped", "removed", "edited again"])("handles a gutter click before the debounce (%s)", async (scenario) => {
  vi.useFakeTimers();
  vi.mocked(runRequest).mockClear();
  const original = { index: 0, name: null, method: "GET", url: "/", line: 0, startLine: 0, endLine: 0 };
  const mapped = { ...original, index: 1, line: 2, startLine: 2, endLine: 2 };
  const current = [{ ...original, url: "/new" }];
  if (scenario !== "removed") current.push(mapped);
  vi.mocked(parseRequests).mockResolvedValueOnce([original]).mockResolvedValueOnce(current);
  const view = new EditorView({
    doc: "GET /",
    extensions: httpEditorExtension({
      doc: 1,
      path: "api.http",
      language: "http",
      uiMode: null,
      readOnly: false,
      virtual: true,
    }),
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    view.dispatch({ changes: { from: 0, insert: "GET /new\n###\n" } });
    if (scenario === "removed") view.dispatch({ changes: { from: view.state.doc.line(3).from, insert: "# " } });
    const doc = view.state.doc;
    vi.spyOn(view, "lineBlockAtHeight").mockReturnValue(view.lineBlockAt(doc.line(3).from));
    view.dom.querySelector(".cm-openidea-gutter-http")!.dispatchEvent(new MouseEvent("mousedown", { button: 0 }));
    if (scenario === "edited again") view.dispatch({ changes: { from: 0, insert: "\n" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(parseRequests).toHaveBeenLastCalledWith(doc.toString());
    if (scenario === "mapped") expect(runRequest).toHaveBeenCalledExactlyOnceWith(null, doc.toString(), 1);
    else expect(runRequest).not.toHaveBeenCalled();
  } finally {
    view.destroy();
    vi.useRealTimers();
  }
});
