import { ChangeSet, Text } from "@codemirror/state";
import { afterEach, expect, it, vi } from "vitest";
import { createPreviewWorker } from "./previewWorker";
import {
  createMarkdownMarkupRenderer,
  markdownFenceMarker,
  renderMarkdown,
  markdownMarkupHtml,
  parseMarkdownBlocks,
  type MarkdownBlock,
  type MarkdownMarkup,
} from "./render";
import type { PreviewParseRequest, PreviewParseResult } from "./preview.worker";

class TestWorker {
  onmessage?: (event: MessageEvent<PreviewParseResult>) => void;
  onerror?: () => void;
  onmessageerror?: () => void;
  postMessage = vi.fn<(request: PreviewParseRequest) => void>();
  terminate = vi.fn();

  reply(id: number, blocks: MarkdownBlock[]) {
    this.onmessage?.(new MessageEvent("message", { data: { id, blocks } }));
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps only the latest edit waiting for the active preview parse", () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const publish = vi.fn();
  const render = vi.fn((input: string | readonly MarkdownBlock[]) => input);
  const preview = createPreviewWorker(render, publish, { source: Text.empty, markup: [] });
  const first = Text.of(["first"]);
  const skipped = Text.of(["skipped"]);
  const latest = Text.of(["latest"]);
  const firstBlocks = [{ line: 2, endLine: 4, html: "<p>first</p>" }];
  const latestBlocks = [{ line: 5, endLine: 6, html: "<p>latest</p>" }];

  preview.queue(first);
  preview.queue(skipped);
  preview.queue(latest);

  expect(worker.postMessage.mock.calls).toEqual([[{ id: 1, source: "first", fenceMarker: markdownFenceMarker }]]);
  worker.reply(1, firstBlocks);
  worker.reply(1, firstBlocks);
  worker.reply(2, latestBlocks);
  preview.queue(latest);

  expect(worker.postMessage.mock.calls).toEqual([
    [{ id: 1, source: "first", fenceMarker: markdownFenceMarker }],
    [{ id: 2, source: "latest", fenceMarker: markdownFenceMarker }],
  ]);
  expect(render.mock.calls).toEqual([[latestBlocks]]);
  expect(publish.mock.calls).toEqual([[{ source: latest, markup: latestBlocks }]]);
});

it("defers rendering the latest small edit when the worker fails", () => {
  vi.useFakeTimers();
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const publish = vi.fn();
  const render = vi.fn((input: string | readonly MarkdownBlock[]) => input);
  const preview = createPreviewWorker(render, publish, { source: Text.empty, markup: [] });
  const latest = Text.of(["latest"]);
  preview.queue(Text.of(["old"]));
  preview.queue(latest);

  worker.onerror?.();

  expect(worker.terminate.mock.calls).toEqual([[]]);
  expect(render).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(render.mock.calls).toEqual([["latest"]]);
  expect(publish.mock.calls).toEqual([[{ source: latest, markup: "latest" }]]);
});

it("sends only the changed paragraph and keeps the other sanitized blocks", () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const publish = vi.fn();
  const render = createMarkdownMarkupRenderer();
  const original = Text.of(["A first paragraph.", "", "The second paragraph.", "", "A last paragraph."]);
  const markup = render(original.toString());
  if (typeof markup === "string") throw new Error("Expected separate Markdown blocks");
  const preview = createPreviewWorker(render, publish, { source: original, markup });
  const changes = ChangeSet.of({ from: original.line(3).from + 4, insert: "edited " }, original.length);
  const after = changes.apply(original);

  preview.queue(after, { before: original, after, changes });
  expect(worker.postMessage.mock.calls).toEqual([
    [{ id: 1, source: "The edited second paragraph.\n\n", fenceMarker: markdownFenceMarker }],
  ]);
  worker.reply(1, [{ line: 0, endLine: 1, html: "<p>The edited second paragraph.</p>\n" }]);

  const [result] = publish.mock.calls[0]!;
  expect(result.source).toBe(after);
  expect(result.markup[0]).toBe(markup[0]);
  expect(result.markup[2]).toBe(markup[2]);
  expect(markdownMarkupHtml(result.markup)).toBe(renderMarkdown(after.toString()));
});

it("composes skipped edits when another paragraph update is pending", () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const render = createMarkdownMarkupRenderer();
  const publish = vi.fn();
  const original = Text.of(["A paragraph.", "", "Another paragraph."]);
  const preview = createPreviewWorker(render, publish, { source: original, markup: render(original.toString()) });

  const insert = (before: Text, position: number, text: string) => {
    const changes = ChangeSet.of({ from: position, insert: text }, before.length);
    const after = changes.apply(before);
    preview.queue(after, { before, after, changes });
    return after;
  };
  const first = insert(original, 2, "new ");
  const second = insert(first, 6, "plain ");
  const latest = insert(second, 12, "text ");
  worker.reply(1, [{ line: 0, endLine: 1, html: "<p>A new paragraph.</p>\n" }]);
  worker.reply(2, [{ line: 0, endLine: 1, html: "<p>A new plain text paragraph.</p>\n" }]);

  expect(worker.postMessage.mock.calls).toEqual([
    [{ id: 1, source: "A new paragraph.\n\n", fenceMarker: markdownFenceMarker }],
    [{ id: 2, source: "A new plain text paragraph.\n\n", fenceMarker: markdownFenceMarker }],
  ]);
  expect(publish.mock.calls.map(([result]) => result.source)).toEqual([latest]);
});

it("uses the whole document when an edited paragraph can resolve a reference", () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const render = createMarkdownMarkupRenderer();
  const original = Text.of(["A link to [example].", "", "[example]: https://example.org"]);
  const preview = createPreviewWorker(render, vi.fn(), { source: original, markup: render(original.toString()) });
  const from = original.line(1).text.indexOf("example");
  const changes = ChangeSet.of({ from, to: from + 7, insert: "other" }, original.length);
  const after = changes.apply(original);

  preview.queue(after, { before: original, after, changes });

  expect(worker.postMessage.mock.calls).toEqual([
    [{ id: 1, source: "A link to [other].\n\n[example]: https://example.org", fenceMarker: markdownFenceMarker }],
  ]);
});

it.each([
  ["a title", "# A plain title", "plain", "different"],
  ["a paragraph with more source lines", "Plain text\ncontinues here.", "continues", "continues\nslowly"],
  ["inline math", "Plain text with $x$.", "$x$", "$x_i^{2}$"],
  ["one-line display math", "$$x+1$$", "x+1", "x_i+2"],
  ["display math", "$$\nx+1\n$$", "x+1", "\\frac{1}{2}"],
  ["bracket display math", "\\[\nx+1\n\\]", "x+1", "x_{2}+3"],
  ["fenced math", "~~~math\nx+1\n~~~", "x+1", "x_i^2"],
  ["Mermaid", "~~~mermaid\nflowchart TD\nA --> B\n~~~", "A --> B", "A --> C[label]"],
])("reparses only %s and matches a full render", (_, block, originalText, replacement) => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const render = createMarkdownMarkupRenderer();
  const publish = vi.fn();
  const original = Text.of((block + "\n\nOther content.").split("\n"));
  const preview = createPreviewWorker(render, publish, { source: original, markup: render(original.toString()) });
  const from = block.indexOf(originalText);
  const changes = ChangeSet.of({ from, to: from + originalText.length, insert: replacement }, original.length);
  const after = changes.apply(original);

  preview.queue(after, { before: original, after, changes });

  const expected = block.replace(originalText, replacement) + "\n\n";
  expect(worker.postMessage.mock.calls).toEqual([[{ id: 1, source: expected, fenceMarker: markdownFenceMarker }]]);
  worker.reply(1, parseMarkdownBlocks(expected));

  const [result] = publish.mock.calls[0]!;
  expect(result.source).toBe(after);
  expect(markdownMarkupHtml(result.markup)).toBe(renderMarkdown(after.toString()));
});

it.each([
  ["a duplicate title", "# Same title\n\n# Same title", "Same", "New"],
  ["a numbered title that frees an anchor", "# Setup-1\n\n# Setup\n\n# Setup", "Setup-1", "Other"],
  ["a title that would duplicate another", "# My title\n\n# New title", "My", "New"],
  [
    "a title that would duplicate a heading in an HTML container",
    "<details>\n\n# Other\n\n# Setup\n\n</details>\n\n# Intro",
    "Intro",
    "Setup",
  ],
  ["a removed diagram fence", "~~~mermaid\nflowchart TD\nA --> B\n~~~", "B\n~~~", "B"],
])("falls back to the whole document for %s", (_, source, originalText, replacement) => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const render = createMarkdownMarkupRenderer();
  const original = Text.of((source + "\n\nOther content.").split("\n"));
  const preview = createPreviewWorker(render, vi.fn(), { source: original, markup: render(original.toString()) });
  const from = source.indexOf(originalText);
  const changes = ChangeSet.of({ from, to: from + originalText.length, insert: replacement }, original.length);
  const after = changes.apply(original);

  preview.queue(after, { before: original, after, changes });

  expect(worker.postMessage.mock.calls).toEqual([
    [{ id: 1, source: after.toString(), fenceMarker: markdownFenceMarker }],
  ]);
});

it("holds the Mermaid preview block and sends only the latest source when editing ends", () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const render = createMarkdownMarkupRenderer();
  const publish = vi.fn();
  const original = Text.of(["~~~mermaid", "flowchart TD", "A --> B", "~~~", "", "Other content."]);
  const preview = createPreviewWorker(render, publish, { source: original, markup: render(original.toString()) });
  let editing = true;
  const hold = () => editing;
  const replace = (before: Text, next: string) => {
    const row = before.line(3);
    const changes = ChangeSet.of({ from: row.from, to: row.to, insert: next }, before.length);
    const after = changes.apply(before);
    preview.queue(after, { before, after, changes }, hold);
    return after;
  };

  const first = replace(original, "A --> C");
  const latest = replace(first, "A --> D[label]");
  expect(worker.postMessage.mock.calls).toEqual([]);
  expect(publish.mock.calls).toEqual([]);

  editing = false;
  preview.flush();
  const editedBlock = "~~~mermaid\nflowchart TD\nA --> D[label]\n~~~\n\n";
  expect(worker.postMessage.mock.calls).toEqual([[{ id: 1, source: editedBlock, fenceMarker: markdownFenceMarker }]]);
  worker.reply(1, parseMarkdownBlocks(editedBlock));
  expect(publish.mock.calls.map(([result]) => result.source)).toEqual([latest]);
});

it("forwards breaks to the worker and re-parses unchanged source when forced", () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const render = createMarkdownMarkupRenderer({ breaks: true });
  const publish = vi.fn();
  const source = Text.of(["First line", "Second line"]);
  const standardMarkup = createMarkdownMarkupRenderer()(source.toString());
  const preview = createPreviewWorker(render, publish, { source, markup: standardMarkup }, true);

  preview.queue(source, null, undefined, true);
  expect(worker.postMessage.mock.calls).toEqual([
    [{ id: 1, source: source.toString(), fenceMarker: markdownFenceMarker, breaks: true }],
  ]);

  worker.reply(1, parseMarkdownBlocks(source.toString(), markdownFenceMarker, true));
  const [result] = publish.mock.calls[0]!;
  expect(markdownMarkupHtml(result.markup)).toBe(renderMarkdown(source.toString(), { breaks: true }));
});

it("parses an uncached initial document in the Worker before rendering any markup", () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const publish = vi.fn();
  const render = vi.fn((input: string | readonly MarkdownBlock[]) => input);
  const preview = createPreviewWorker(render, publish, null);
  const source = Text.of(["First preview"]);
  const blocks = [{ line: 0, endLine: 1, html: "<p>First preview</p>" }];

  preview.queue(source);
  expect(render).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(worker.postMessage).toHaveBeenCalledWith({
    id: 1,
    source: source.toString(),
    fenceMarker: markdownFenceMarker,
  });
  worker.reply(1, blocks);
  expect(render).toHaveBeenCalledWith(blocks);
  expect(publish).toHaveBeenCalledWith({ source, markup: blocks });
});

it("does not synchronously parse a large document after Worker failure and can retry", () => {
  const workers = [new TestWorker(), new TestWorker()];
  let created = 0;
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return workers[created++];
    }),
  );
  const render = vi.fn((input: string | readonly MarkdownBlock[]) => input);
  const publish = vi.fn();
  const onError = vi.fn();
  const preview = createPreviewWorker(render, publish, null, false, { onError });
  const source = Text.of(["x".repeat(65 * 1024)]);
  preview.queue(source);
  workers[0]!.onerror?.();

  expect(render).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledOnce();
  preview.retry();
  expect(created).toBe(2);
  const request = workers[1]!.postMessage.mock.calls[0]![0];
  expect(request.source).toBe(source.toString());
  const blocks = [{ line: 0, endLine: 1, html: "<p>Recovered</p>" }];
  workers[1]!.reply(request.id, blocks);
  expect(publish).toHaveBeenCalledWith({ source, markup: blocks });
  preview.dispose();
});

it("reports construction failure for a large first document without an empty success", () => {
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      throw new Error("Worker blocked");
    }),
  );
  const render = vi.fn((input: string | readonly MarkdownBlock[]) => input);
  const publish = vi.fn();
  const onError = vi.fn();
  const preview = createPreviewWorker(render, publish, null, false, { onError });
  preview.queue(Text.of(["x".repeat(65 * 1024)]));

  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Worker blocked" }));
  expect(render).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  preview.dispose();
});

it("cancels a scheduled small-document fallback on disposal", () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      throw new Error("Worker blocked");
    }),
  );
  const render = vi.fn((input: string | readonly MarkdownBlock[]) => input);
  const publish = vi.fn();
  const preview = createPreviewWorker(render, publish, null);
  preview.queue(Text.of(["Small document"]));
  preview.dispose();
  preview.queue(Text.of(["Must not restart"]));
  preview.flush();
  preview.retry();
  vi.runAllTimers();

  expect(render).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

it("does not publish an in-flight edit after the source returns to the displayed document", () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const render = vi.fn((input: string | readonly MarkdownBlock[]) => input);
  const publish = vi.fn();
  const original = Text.of(["Original"]);
  const preview = createPreviewWorker(render, publish, { source: original, markup: [] });
  preview.queue(Text.of(["Edited"]));
  preview.queue(original);
  worker.reply(1, [{ line: 0, endLine: 1, html: "<p>Edited</p>" }]);

  expect(render).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(worker.postMessage).toHaveBeenCalledOnce();
  preview.dispose();
});

it("aborts progressive rendering when a newer document arrives and ignores its late result", async () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const pending: Array<{ signal: AbortSignal; resolve: (markup: MarkdownMarkup) => void }> = [];
  const renderBlocks = vi.fn(
    (_blocks: readonly MarkdownBlock[], signal: AbortSignal) =>
      new Promise<MarkdownMarkup>((resolve) => pending.push({ signal, resolve })),
  );
  const render = vi.fn((input: string | readonly MarkdownBlock[]) => input);
  const publish = vi.fn();
  const onError = vi.fn();
  const preview = createPreviewWorker(render, publish, null, false, { renderBlocks, onError });
  const first = Text.of(["First"]);
  const latest = Text.of(["Latest"]);
  const firstBlocks = [{ line: 0, endLine: 1, html: "<p>First</p>" }];
  const latestBlocks = [{ line: 0, endLine: 1, html: "<p>Latest</p>" }];

  preview.queue(first);
  worker.reply(1, firstBlocks);
  preview.queue(latest);
  expect(pending[0]!.signal.aborted).toBe(true);
  worker.reply(2, latestBlocks);
  pending[0]!.resolve(firstBlocks);
  pending[1]!.resolve(latestBlocks);
  await Promise.resolve();

  expect(publish.mock.calls).toEqual([[{ source: latest, markup: latestBlocks }]]);
  expect(render).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  preview.dispose();
});

it("terminates the Worker and rejects late callbacks after disposal", () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const render = vi.fn((input: string | readonly MarkdownBlock[]) => input);
  const publish = vi.fn();
  const onError = vi.fn();
  const preview = createPreviewWorker(render, publish, null, false, { onError });
  preview.queue(Text.of(["In flight"]));
  const message = worker.onmessage;
  const error = worker.onerror;
  preview.dispose();
  message?.(new MessageEvent("message", { data: { id: 1, blocks: [] } }));
  error?.();

  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(worker.onmessage).toBeNull();
  expect(render).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

it("aborts progressive rendering on disposal without reporting cancellation as an error", async () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  let renderingSignal: AbortSignal | undefined;
  const renderBlocks = (_blocks: readonly MarkdownBlock[], signal: AbortSignal) => {
    renderingSignal = signal;
    return new Promise<MarkdownMarkup>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  };
  const render = vi.fn((input: string | readonly MarkdownBlock[]) => input);
  const publish = vi.fn();
  const onError = vi.fn();
  const preview = createPreviewWorker(render, publish, null, false, { renderBlocks, onError });
  preview.queue(Text.of(["In flight"]));
  worker.reply(1, []);
  preview.dispose();
  await Promise.resolve();

  expect(renderingSignal?.aborted).toBe(true);
  expect(publish).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
});

it("keeps Mermaid editing held when it cancels an asynchronous full refresh", async () => {
  const worker = new TestWorker();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const render = createMarkdownMarkupRenderer();
  const original = Text.of(["~~~mermaid", "flowchart TD", "A --> B", "~~~", "", "Other content."]);
  const originalMarkup = render(original.toString());
  let complete: ((markup: MarkdownMarkup) => void) | undefined;
  let renderingSignal: AbortSignal | undefined;
  const renderBlocks = (_blocks: readonly MarkdownBlock[], signal: AbortSignal) => {
    renderingSignal = signal;
    return new Promise<MarkdownMarkup>((resolve) => {
      complete = resolve;
    });
  };
  const publish = vi.fn();
  const preview = createPreviewWorker(render, publish, { source: original, markup: originalMarkup }, false, {
    renderBlocks,
  });
  preview.queue(original, null, undefined, true);
  worker.reply(1, parseMarkdownBlocks(original.toString()));

  const row = original.line(3);
  const changes = ChangeSet.of({ from: row.from, to: row.to, insert: "A --> C" }, original.length);
  const after = changes.apply(original);
  let editing = true;
  preview.queue(after, { before: original, after, changes }, () => editing);
  expect(renderingSignal?.aborted).toBe(true);
  expect(worker.postMessage).toHaveBeenCalledOnce();
  complete?.(originalMarkup);
  await Promise.resolve();
  expect(publish).not.toHaveBeenCalled();

  editing = false;
  preview.flush();
  expect(worker.postMessage.mock.calls[1]![0].source).toBe("~~~mermaid\nflowchart TD\nA --> C\n~~~\n\n");
  worker.reply(2, parseMarkdownBlocks(worker.postMessage.mock.calls[1]![0].source));
  expect(publish.mock.calls.map(([preview]) => preview.source)).toEqual([after]);
  expect(markdownMarkupHtml(publish.mock.calls[0]![0].markup)).toBe(renderMarkdown(after.toString()));
  preview.dispose();
});
