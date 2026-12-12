import { expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { refreshRequests, requestsField } from "./editor";
import { parseRequests } from "./store";

vi.mock("./store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store")>()),
  parseRequests: vi.fn(),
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
