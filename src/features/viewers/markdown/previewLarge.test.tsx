import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorContributions, type EditorDocContext } from "@/editor/api";
import { useTabErrors } from "@/editor/core/controller";
import { MarkdownEditor } from "./MarkdownEditor";
import { registerMarkdownLiveSource, useLiveMarkdown } from "./live";
import { useMarkdownModes } from "./modes";
import { findPreviewMatches } from "./highlight";
import * as markdownRender from "./render";
import * as previewBlocks from "./previewBlocks";
import type { PreviewParseRequest, PreviewParseResult } from "./preview.worker";

class TestWorker {
  onmessage: ((event: MessageEvent<PreviewParseResult>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  postMessage = vi.fn<(request: PreviewParseRequest) => void>();
  terminate = vi.fn();

  request() {
    return this.postMessage.mock.calls.at(-1)![0];
  }

  reply() {
    const request = this.request();
    this.onmessage?.(parsedMessage(request));
  }
}

function parsedMessage(request: PreviewParseRequest) {
  return new MessageEvent("message", {
    data: {
      id: request.id,
      blocks: markdownRender.parseMarkdownBlocks(request.source, request.fenceMarker, request.breaks),
    },
  });
}

const path = "/p/LARGE.md";
const sections = 180;
const largeSource = (name: string) =>
  Array.from(
    { length: sections },
    (_, index) =>
      "# " +
      name +
      " section " +
      index +
      "\n\n" +
      "Additional documentation text. ".repeat(18) +
      "\n\n" +
      "| Name | Value |\n| --- | --- |\n| key-" +
      index +
      " | value-" +
      index +
      " |\n\n" +
      "~~~javascript\nconst section" +
      index +
      ' = "code-' +
      index +
      '";\n~~~',
  ).join("\n\n") +
  "\n\n" +
  name +
  "-END-OF-DOCUMENT\n";
const createRenderer = markdownRender.createMarkdownMarkupRenderer;

describe("large Markdown preview lifecycle", () => {
  const workers: TestWorker[] = [];
  const views: EditorView[] = [];
  const disposers: Array<() => void> = [];
  const syncRender = vi.fn();
  const asyncRender = vi.fn();

  const sourceView = (filePath: string, source: string) => {
    const live = editorContributions().find((entry) => entry.id === "viewers.markdownLive")!;
    const ctx: EditorDocContext = {
      doc: views.length + 1,
      path: filePath,
      language: "markdown",
      uiMode: null,
      readOnly: false,
    };
    const view = new EditorView({ state: EditorState.create({ doc: source, extensions: [live.extensions(ctx)] }) });
    views.push(view);
    return view;
  };

  beforeEach(() => {
    workers.length = 0;
    syncRender.mockClear();
    asyncRender.mockClear();
    vi.stubGlobal(
      "Worker",
      vi.fn(function () {
        const worker = new TestWorker();
        workers.push(worker);
        return worker;
      }),
    );
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    vi.spyOn(markdownRender, "createMarkdownMarkupRenderer").mockImplementation((options) => {
      const renderer = createRenderer(options);
      return Object.assign(
        (input: string | readonly markdownRender.MarkdownBlock[]) => {
          syncRender(input);
          return renderer(input);
        },
        {
          renderAsync: (blocks: readonly markdownRender.MarkdownBlock[], signal: AbortSignal) => {
            const result = renderer.renderAsync(blocks, signal);
            asyncRender(blocks, signal, result);
            return result;
          },
        },
      );
    });
    vi.spyOn(previewBlocks, "preparePreviewBlocks");
    disposers.push(registerMarkdownLiveSource());
    sourceView(path, largeSource("Initial"));
    act(() => useMarkdownModes.setState((state) => ({ byTab: { ...state.byTab, large: "preview" } })));
  });

  afterEach(() => {
    cleanup();
    for (const view of views.splice(0)) view.destroy();
    for (const dispose of disposers.splice(0).reverse()) dispose();
    useLiveMarkdown.setState({}, true);
    useTabErrors.setState({}, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const editor = (filePath = path) => (
    <MarkdownEditor path={filePath} tabId="large">
      <div />
    </MarkdownEditor>
  );
  const document = () => screen.getByRole("document", { name: "Markdown preview" });
  const expectNoLargeSyncRender = () =>
    expect(syncRender.mock.calls.filter(([input]) => typeof input === "string" && input.length > 64 * 1024)).toEqual(
      [],
    );

  it("shows loading before the first Worker result, then publishes the whole searchable document", async () => {
    const source = largeSource("Initial");
    expect(source.length).toBeGreaterThan(64 * 1024);
    render(editor());
    const preview = document();

    expect(preview).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    expect(preview.querySelector("[data-line]")).toBeNull();
    expect(workers).toHaveLength(1);
    expect(workers[0]!.request().source).toBe(source);
    expectNoLargeSyncRender();

    const publish = preview.replaceChildren.bind(preview);
    let copyButtonsAtPublish = 0;
    vi.spyOn(preview, "replaceChildren").mockImplementation((...nodes) => {
      publish(...nodes);
      copyButtonsAtPublish = preview.querySelectorAll('button[aria-label="Copy Code"]').length;
    });
    act(() => workers[0]!.reply());
    await waitFor(() => expect(preview).toHaveAttribute("aria-busy", "false"));
    expect(copyButtonsAtPublish).toBe(sections);
    expect(screen.queryByRole("status", { name: "Loading" })).not.toBeInTheDocument();
    expect(asyncRender).toHaveBeenCalledOnce();
    expect(previewBlocks.preparePreviewBlocks).toHaveBeenCalledOnce();
    expectNoLargeSyncRender();
    expect(preview.querySelectorAll("h1")).toHaveLength(sections);
    expect(preview.querySelectorAll("table")).toHaveLength(sections);
    expect(preview.querySelectorAll("pre > code")).toHaveLength(sections);
    expect(preview.querySelectorAll("[data-preview-contained]").length).toBeGreaterThan(512);
    expect(preview).toHaveTextContent("Initial-END-OF-DOCUMENT");
    expect(preview.querySelectorAll("pre > code").item(sections - 1)).toHaveTextContent(
      'const section179 = "code-179";',
    );

    const matches = findPreviewMatches(preview, {
      search: "Initial-END-OF-DOCUMENT",
      caseSensitive: true,
      wholeWord: false,
      regexp: false,
      matchLines: [],
      currentMatchIndex: -1,
    });
    expect(matches.ranges).toHaveLength(1);
    const matchRange = preview.ownerDocument.createRange();
    matchRange.setStart(matches.ranges[0]!.startContainer, matches.ranges[0]!.startOffset);
    matchRange.setEnd(matches.ranges[0]!.endContainer, matches.ranges[0]!.endOffset);
    expect(matchRange.toString()).toBe("Initial-END-OF-DOCUMENT");
    const copied = preview.ownerDocument.createRange();
    copied.selectNodeContents(preview);
    expect(copied.toString()).toContain("Initial section 0");
    expect(copied.toString()).toContain('const section179 = "code-179";');
    expect(copied.toString()).toContain("Initial-END-OF-DOCUMENT");
  });

  it("rebuilds a cached large preview asynchronously without another Worker parse", async () => {
    const sameSource = useLiveMarkdown.getState()[path]!.text;
    const firstMount = render(editor());
    act(() => workers[0]!.reply());
    await waitFor(() => expect(document()).toHaveAttribute("aria-busy", "false"));
    const previousHeading = document().querySelector("h1");
    expect(previewBlocks.preparePreviewBlocks).toHaveBeenCalledOnce();
    expect(asyncRender).toHaveBeenCalledOnce();
    firstMount.unmount();

    expect(useLiveMarkdown.getState()[path]!.text).toBe(sameSource);
    act(() => useMarkdownModes.setState((state) => ({ byTab: { ...state.byTab, large: "preview" } })));
    render(editor());
    const reopened = document();
    expect(reopened).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    expect(reopened.querySelector("[data-line]")).toBeNull();
    expect(workers).toHaveLength(1);
    expectNoLargeSyncRender();

    await waitFor(() => expect(reopened).toHaveAttribute("aria-busy", "false"));
    expect(previewBlocks.preparePreviewBlocks).toHaveBeenCalledTimes(2);
    expect(asyncRender).toHaveBeenCalledOnce();
    expect(workers).toHaveLength(1);
    expect(workers[0]!.postMessage).toHaveBeenCalledOnce();
    expect(reopened.querySelector("h1")).not.toBe(previousHeading);
    expect(reopened.querySelectorAll("h1")).toHaveLength(sections);
    expect(reopened.querySelectorAll("table")).toHaveLength(sections);
    expect(reopened.querySelectorAll("pre > code")).toHaveLength(sections);
    expect(reopened).toHaveTextContent("Initial-END-OF-DOCUMENT");
    const matches = findPreviewMatches(reopened, {
      search: "Initial-END-OF-DOCUMENT",
      caseSensitive: true,
      wholeWord: false,
      regexp: false,
      matchLines: [],
      currentMatchIndex: -1,
    });
    expect(matches.ranges).toHaveLength(1);
    const matchRange = reopened.ownerDocument.createRange();
    matchRange.setStart(matches.ranges[0]!.startContainer, matches.ranges[0]!.startOffset);
    matchRange.setEnd(matches.ranges[0]!.endContainer, matches.ranges[0]!.endOffset);
    expect(matchRange.toString()).toBe("Initial-END-OF-DOCUMENT");
    expectNoLargeSyncRender();
  });

  it("shows loading when a large live source arrives after the initially empty preview", async () => {
    const liveSource = useLiveMarkdown.getState()[path]!;
    act(() => useLiveMarkdown.setState({}, true));
    render(editor());
    const preview = document();
    expect(preview).toHaveAttribute("aria-busy", "false");
    expect(workers).toHaveLength(0);
    expect(preview.querySelector("[data-line]")).toBeNull();

    act(() => useLiveMarkdown.setState({ [path]: liveSource }));
    expect(preview).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    expect(workers).toHaveLength(1);
    expect(workers[0]!.request().source).toBe(liveSource.text.toString());
    expectNoLargeSyncRender();
    act(() => workers[0]!.reply());

    await waitFor(() => expect(preview).toHaveAttribute("aria-busy", "false"));
    expect(screen.queryByRole("status", { name: "Loading" })).not.toBeInTheDocument();
    expect(asyncRender).toHaveBeenCalledOnce();
    expect(previewBlocks.preparePreviewBlocks).toHaveBeenCalledOnce();
    expect(preview.querySelectorAll("h1")).toHaveLength(sections);
    expect(preview.querySelectorAll("table")).toHaveLength(sections);
    expect(preview.querySelectorAll("pre > code")).toHaveLength(sections);
    expect(preview).toHaveTextContent("Initial-END-OF-DOCUMENT");
    expectNoLargeSyncRender();
  });

  it("shows an actionable error for Worker failure and retries without a synchronous large parse", async () => {
    render(editor());
    const preview = document();
    const failed = workers[0]!;
    act(() => failed.onerror?.(new ErrorEvent("error", { message: "Worker failed" })));

    expect(screen.getByRole("alert")).toHaveTextContent("Markdown preview could not be loaded.");
    expect(preview).toHaveAttribute("aria-busy", "false");
    expect(failed.terminate).toHaveBeenCalledOnce();
    expect(preview.querySelector("[data-line]")).toBeNull();
    expectNoLargeSyncRender();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(workers).toHaveLength(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(preview).toHaveAttribute("aria-busy", "true");
    expect(workers[1]!.request().source).toBe(largeSource("Initial"));
    act(() => workers[1]!.reply());
    await waitFor(() => expect(preview).toHaveAttribute("aria-busy", "false"));
    expect(preview).toHaveTextContent("Initial-END-OF-DOCUMENT");
    expect(preview.querySelectorAll("table")).toHaveLength(sections);
    expectNoLargeSyncRender();
  });

  it("ignores a previous file's late result after switching documents", async () => {
    const mounted = render(editor());
    const first = workers[0]!;
    const lateMessage = first.onmessage!;
    const firstRequest = first.request();
    sourceView("/p/OTHER.md", largeSource("Other"));
    mounted.rerender(editor("/p/OTHER.md"));

    await waitFor(() => expect(workers).toHaveLength(2));
    const latest = workers[1]!;
    expect(first.terminate).toHaveBeenCalledOnce();
    expect(latest.request().source).toBe(largeSource("Other"));
    act(() => latest.reply());
    await waitFor(() => expect(document()).toHaveAttribute("aria-busy", "false"));
    act(() => lateMessage(parsedMessage(firstRequest)));

    expect(document()).toHaveTextContent("Other-END-OF-DOCUMENT");
    expect(document()).not.toHaveTextContent("Initial-END-OF-DOCUMENT");
    expect(document().querySelectorAll("h1")).toHaveLength(sections);
    expectNoLargeSyncRender();
  });

  it("aborts asynchronous rendering on unmount and cannot mount a late response", async () => {
    const mounted = render(editor());
    const worker = workers[0]!;
    const lateMessage = worker.onmessage!;
    const request = worker.request();
    act(() => worker.reply());
    expect(asyncRender).toHaveBeenCalledOnce();
    const [, signal, result] = asyncRender.mock.calls[0] as [
      readonly markdownRender.MarkdownBlock[],
      AbortSignal,
      Promise<markdownRender.MarkdownMarkup>,
    ];
    mounted.unmount();
    expect(signal.aborted).toBe(true);
    expect(worker.terminate).toHaveBeenCalledOnce();

    await act(async () => {
      lateMessage(parsedMessage(request));
      await result.catch(() => {});
    });
    expect(screen.queryByRole("document", { name: "Markdown preview" })).not.toBeInTheDocument();
    expect(screen.queryByText("Initial-END-OF-DOCUMENT")).not.toBeInTheDocument();
    expectNoLargeSyncRender();
  });
});
