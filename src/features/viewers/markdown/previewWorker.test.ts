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

afterEach(() => vi.unstubAllGlobals());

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
  expect(render.mock.calls).toEqual([[firstBlocks], [latestBlocks]]);
  expect(publish.mock.calls).toEqual([
    [{ source: first, markup: firstBlocks }],
    [{ source: latest, markup: latestBlocks }],
  ]);
});

it("falls back to rendering the latest waiting edit when the worker fails", () => {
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
  expect(publish.mock.calls.map(([result]) => result.source)).toEqual([first, latest]);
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
