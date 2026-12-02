import { Text } from "@codemirror/state";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeClipboardText } from "@/platform/clipboard";
import { invokeLocal } from "@/platform/tauriCore";
import type { MarkdownPreviewRequest } from "@/bindings";
import { IsolatedMarkdownPreview } from "./IsolatedMarkdownPreview";
import { publishPreviewTop, useLiveMarkdown } from "./live";
import type { PreviewUpdate } from "./isolatedPreview";

vi.mock("@/platform/clipboard", () => ({ writeClipboardText: vi.fn(async () => {}) }));
vi.mock("@/platform/tauriCore", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  invokeLocal: vi.fn(async () => {}),
}));
vi.mock("./MarkdownEditor", () => ({ navigatePreviewLink: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(async () => {
  cleanup();
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  useLiveMarkdown.setState({}, true);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("accepts interactions during an update and advances the queue only for its matching acknowledgment", () => {
  const path = "/project/README.md";
  publishPreviewTop(path, 0);
  const change = (text: string) =>
    useLiveMarkdown.setState((state) => ({ [path]: { ...state[path]!, text: Text.of([text]) } }));
  const updates = () =>
    vi.mocked(invokeLocal).mock.calls.flatMap(([, args]) => {
      const request = (args as { request?: MarkdownPreviewRequest } | undefined)?.request;
      if (request?.type !== "update") return [];
      const payload = JSON.parse(request.payload) as PreviewUpdate;
      return payload.type === "document" ? [payload.revision] : [];
    });
  change("first");
  render(<IsolatedMarkdownPreview tabId="readme" path={path} sync shown onFailure={vi.fn()} />);
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => {
    report(id, { type: "ready" });
    change("second");
    report(id, { type: "copy", text: "Visible selection" });
    report(id, { type: "settled", revision: 0, fences: [] });
  });
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("Visible selection");
  expect(updates()).toEqual([1]);

  act(() => report(id, { type: "settled", revision: 1, fences: [] }));
  expect(updates()).toEqual([1, 2]);
});

it("retains both WebViews and their in-flight renders across a split and closes them with the tabs", async () => {
  const paths = ["/project/README.md", "/project/notes.md"];
  for (const path of paths) publishPreviewTop(path, 0);
  const onFailure = vi.fn();
  const layout = (key: string) => (
    <div key={key}>
      {paths.map((path) => (
        <IsolatedMarkdownPreview key={path} tabId={path} path={path} sync={false} shown onFailure={onFailure} />
      ))}
    </div>
  );
  const requests = () =>
    vi.mocked(invokeLocal).mock.calls.map(([, args]) => args as { id: string; request: MarkdownPreviewRequest });
  const view = render(layout("original"));
  const ids = requests()
    .filter(({ request }) => request.type === "open")
    .map(({ id }) => id);
  expect(ids).toHaveLength(2);
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => {
    for (const id of ids) report(id, { type: "ready" });
    report(ids[0]!, { type: "settled", revision: 1, fences: [] });
  });
  const before = requests().length;
  view.rerender(layout("split"));
  act(() => report(ids[1]!, { type: "settled", revision: 1, fences: [] }));
  await act(() => vi.advanceTimersByTimeAsync(50));

  const after = requests().slice(before);
  expect(after.filter(({ request }) => ["open", "close"].includes(request.type))).toEqual([]);
  expect(
    after.flatMap(({ request }) =>
      request.type === "update" && (JSON.parse(request.payload) as PreviewUpdate).type === "document" ? [request] : [],
    ),
  ).toEqual([]);

  act(() => {
    useLiveMarkdown.setState((state) => ({ [paths[1]!]: { ...state[paths[1]!]!, text: Text.of(["After the move"]) } }));
  });
  const last = requests().at(-1)!;
  expect(last.id).toBe(ids[1]);
  expect(last.request.type).toBe("update");
  if (last.request.type !== "update") throw new Error("Expected a document update");
  expect(JSON.parse(last.request.payload)).toMatchObject({ type: "document", revision: 2, text: "After the move" });

  view.unmount();
  await act(() => vi.runOnlyPendingTimersAsync());
  expect(
    requests()
      .filter(({ request }) => request.type === "close")
      .map(({ id }) => id),
  ).toEqual(ids);
  expect(onFailure).not.toHaveBeenCalled();
});

it("updates scroll sync without reopening the WebView or resending the document", () => {
  const path = "/project/paper.md";
  publishPreviewTop(path, 42);
  const onFailure = vi.fn();
  const preview = (sync: boolean) => (
    <IsolatedMarkdownPreview tabId="paper" path={path} sync={sync} shown onFailure={onFailure} />
  );
  const view = render(preview(true));
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => report(id, { type: "ready" }));

  vi.mocked(invokeLocal).mockClear();
  view.rerender(preview(false));
  expect(invokeLocal).not.toHaveBeenCalled();
  act(() => report(id, { type: "settled", revision: 1, fences: [] }));
  view.rerender(preview(true));

  expect(
    vi.mocked(invokeLocal).mock.calls.map(([command, args]) => {
      const { id, request } = args as { id: string; request: MarkdownPreviewRequest };
      return { command, id, type: request.type, payload: request.type === "update" && JSON.parse(request.payload) };
    }),
  ).toEqual(
    [false, true].map((sync) => ({
      command: "markdown_preview",
      id,
      type: "update",
      payload: {
        type: "position",
        sync,
        position: {
          topLine: 0,
          sourceAtEnd: false,
          scrollSeq: 0,
          fontZoom: 0,
          caretLine: 0,
          caretSeq: 0,
          previewTop: 42,
        },
      },
    })),
  );
});
