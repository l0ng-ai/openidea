import { describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { copyAtCaret, httpEditorExtension, refreshRequests, requestAtCaret, requestsField, runAtCaret } from "./editor";
import { copyAsCurl, parseRequests, runRequest } from "./store";

vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  copyAsCurl: vi.fn(),
  parseRequests: vi.fn(),
  runRequest: vi.fn(),
}));

const getRequest = {
  index: 0,
  kind: "request" as const,
  name: null,
  method: "GET",
  url: "/",
  line: 0,
  startLine: 0,
  endLine: 0,
};

it("clears stale gutter markers when parsing fails", async () => {
  const view = new EditorView({
    state: EditorState.create({ doc: "GET /", extensions: [requestsField] }),
  });
  vi.mocked(parseRequests).mockResolvedValueOnce([getRequest]).mockRejectedValueOnce(new Error("unclosed"));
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

it.each([runAtCaret, copyAtCaret])("aborts %s when the document changes during parsing", async (action) => {
  vi.clearAllMocks();
  const view = new EditorView({
    state: EditorState.create({ doc: "GET /", extensions: [requestsField] }),
  });
  vi.mocked(parseRequests).mockResolvedValueOnce([getRequest]).mockResolvedValueOnce([]);
  try {
    await refreshRequests(view);
    expect(requestAtCaret(view)?.url).toBe("/");
    const refreshed = action(view, null);
    view.dispatch({ changes: { from: 0, insert: "GET /new\n###\n" } });
    expect(requestAtCaret(view)).toBeNull();
    await refreshed;
    expect(runRequest).not.toHaveBeenCalled();
    expect(copyAsCurl).not.toHaveBeenCalled();
  } finally {
    view.destroy();
  }
});

describe.each(["request", "run"] as const)("%s gutter", (kind) => {
  it.each(["mapped", "removed", "edited again"])(
    "handles a gutter click before the debounce (%s)",
    async (scenario) => {
      vi.useFakeTimers();
      vi.mocked(runRequest).mockClear();
      const directive = kind === "run";
      const original = {
        index: 0,
        kind,
        name: null,
        method: directive ? "RUN" : "GET",
        url: directive ? "#login" : "/",
        line: 0,
        startLine: 0,
        endLine: 0,
      };
      const mapped = {
        ...original,
        index: 1,
        line: 2,
        startLine: 2,
        endLine: 2,
      };
      const current: (typeof original)[] = [{ ...getRequest, url: "/new" }];
      if (scenario !== "removed") current.push(mapped);
      vi.mocked(parseRequests).mockResolvedValueOnce([original]).mockResolvedValueOnce(current);
      const view = new EditorView({
        doc: directive ? "run #login" : "GET /",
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
        if (scenario === "removed")
          view.dispatch({
            changes: { from: view.state.doc.line(3).from, insert: "# " },
          });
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
    },
  );
});
