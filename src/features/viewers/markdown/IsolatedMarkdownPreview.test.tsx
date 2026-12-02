import { Text } from "@codemirror/state";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeClipboardText } from "@/platform/clipboard";
import { invokeLocal } from "@/platform/tauriCore";
import { EditorDropHighlightProvider } from "@/workbench/contributions";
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
  vi.restoreAllMocks();
});

it("creates the native preview at pane size with the editor background before placing it", async () => {
  const path = "/project/README.md";
  let opened!: () => void;
  const nativeWindow = new Promise<void>((resolve) => {
    opened = resolve;
  });
  vi.mocked(invokeLocal).mockReturnValueOnce(nativeWindow);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 300, 500));
  document.documentElement.style.setProperty("--bg-editor", "#202936");
  try {
    publishPreviewTop(path, 0);
    render(<IsolatedMarkdownPreview tabId="readme" path={path} sync={false} shown onFailure={vi.fn()} />);
    const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
    const report = globalThis.openideaMarkdownPreviewReport!;
    const place = { id, request: { type: "place", x: 10, y: 20, width: 300, height: 500 } };
    act(() => {
      report(id, { type: "ready" });
      report(id, { type: "contentReady", revision: 1 });
    });
    await act(() => vi.advanceTimersByTimeAsync(50));

    expect(invokeLocal).toHaveBeenNthCalledWith(1, "markdown_preview", {
      id,
      request: { type: "open", width: 300, height: 500, background: "#202936" },
    });
    expect(invokeLocal).not.toHaveBeenCalledWith("markdown_preview", place);
    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();

    opened();
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(invokeLocal).toHaveBeenCalledWith("markdown_preview", place);
    await act(() => vi.advanceTimersByTimeAsync(750));
    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
  } finally {
    document.documentElement.style.removeProperty("--bg-editor");
  }
});

it("shows a loading indicator only when a visible preview takes longer to open", async () => {
  const preview = (shown: boolean) => (
    <IsolatedMarkdownPreview tabId="notes" path="/project/notes.md" sync={false} shown={shown} onFailure={vi.fn()} />
  );
  const view = render(preview(true));

  await act(() => vi.advanceTimersByTimeAsync(749));
  expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();

  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByRole("status", { name: "Loading" })).toBeVisible();

  view.rerender(preview(false));
  expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
});

it("mirrors pane drop shading without hiding or replacing the native preview", async () => {
  const path = "/project/drag.md";
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-editor-drop-highlight")
      ? new DOMRect(this.dataset.edge === "right" ? 125 : -50, 5, 175, 520)
      : new DOMRect(10, 20, 300, 500);
  });
  publishPreviewTop(path, 0);
  const onFailure = vi.fn();
  const pane = (edge: "left" | "right" | null) => (
    <div role="tabpanel">
      <EditorDropHighlightProvider value={edge}>
        <IsolatedMarkdownPreview tabId="drag" path={path} sync={false} shown onFailure={onFailure} />
      </EditorDropHighlightProvider>
      {edge && <div data-editor-drop-highlight data-edge={edge} />}
    </div>
  );
  const view = render(pane(null));
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => {
    report(id, { type: "ready" });
    report(id, { type: "contentReady", revision: 1 });
  });
  await act(() => vi.advanceTimersByTimeAsync(50));
  vi.mocked(invokeLocal).mockClear();

  view.rerender(pane("right"));
  await act(() => vi.advanceTimersByTimeAsync(50));
  view.rerender(pane("left"));
  await act(() => vi.advanceTimersByTimeAsync(50));
  view.rerender(pane(null));
  await act(() => vi.advanceTimersByTimeAsync(50));

  const shade = (rect: { top: number; left: number; width: number; height: number } | null) => [
    "markdown_preview",
    { id, request: { type: "update", payload: JSON.stringify({ type: "dropHighlight", rect }) } },
  ];
  expect(vi.mocked(invokeLocal).mock.calls).toEqual([
    shade({ top: -15, left: 115, width: 175, height: 520 }),
    shade({ top: -15, left: -60, width: 175, height: 520 }),
    shade(null),
  ]);
});

it("accepts interactions during an update and advances the queue only for its matching acknowledgment", () => {
  const path = "/project/README.md";
  const filePath = "/project/docs/README.md";
  publishPreviewTop(path, 0);
  const change = (text: string) =>
    useLiveMarkdown.setState((state) => ({ [path]: { ...state[path]!, text: Text.of([text]) } }));
  const updates = () =>
    vi.mocked(invokeLocal).mock.calls.flatMap(([, args]) => {
      const request = (args as { request?: MarkdownPreviewRequest } | undefined)?.request;
      if (request?.type !== "update") return [];
      const payload = JSON.parse(request.payload) as PreviewUpdate;
      return payload.type === "document"
        ? [{ revision: payload.revision, path: payload.path, text: payload.text }]
        : [];
    });
  change("first");
  render(<IsolatedMarkdownPreview tabId="readme" path={path} filePath={filePath} sync shown onFailure={vi.fn()} />);
  const id = (vi.mocked(invokeLocal).mock.calls[0]![1] as { id: string }).id;
  const report = globalThis.openideaMarkdownPreviewReport!;
  act(() => {
    report(id, { type: "ready" });
    change("second");
    report(id, { type: "copy", text: "Visible selection" });
    report(id, { type: "settled", revision: 0, fences: [] });
  });
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("Visible selection");
  expect(updates()).toEqual([{ revision: 1, path: filePath, text: "first" }]);

  act(() => report(id, { type: "settled", revision: 1, fences: [] }));
  expect(updates()).toEqual([
    { revision: 1, path: filePath, text: "first" },
    { revision: 2, path: filePath, text: "second" },
  ]);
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
