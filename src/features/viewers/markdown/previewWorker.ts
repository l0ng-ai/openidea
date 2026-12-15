import type { Text } from "@codemirror/state";
import { markdownFenceMarker, sanitizeMarkdownBlock, type MarkdownBlock, type MarkdownMarkup } from "./render";
import { changedPreviewBlock, MERMAID_BLOCK, type MarkdownEdit, type RenderedMarkdown } from "./previewEdits";
import type { PreviewParseRequest, PreviewParseResult } from "./preview.worker";

type HoldMermaid = (source: Text, block: { line: number; endLine: number }) => boolean;
type PreviewJob = { source: Text; edit: MarkdownEdit | null; holdMermaid?: HoldMermaid; force?: boolean };
type PreviewWorkerOptions = {
  onError?: (error: unknown) => void;
  renderBlocks?: (blocks: readonly MarkdownBlock[], signal: AbortSignal) => Promise<MarkdownMarkup>;
};
type ActivePreview = {
  id: number;
  job: PreviewJob;
  replacement: ReturnType<typeof changedPreviewBlock>;
  phase: "parse" | "render" | "fallback";
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
};

// A failed Worker must not move a large document's parsing back onto the UI thread.
const FALLBACK_LIMIT = 64 * 1024;

export function createPreviewWorker(
  render: (input: string | readonly MarkdownBlock[]) => MarkdownMarkup,
  publish: (preview: RenderedMarkdown) => void,
  initial: RenderedMarkdown | null,
  breaks = false,
  options: PreviewWorkerOptions = {},
) {
  let parser: Worker | null = null;
  let workerError: unknown;
  let active: ActivePreview | null = null;
  let pending: PreviewJob | null = null;
  let failedJob: PreviewJob | null = null;
  let displayed = initial;
  let id = 0;
  let disposed = false;

  const current = (request: ActivePreview) => !disposed && active === request && !request.controller.signal.aborted;
  const cancelActive = () => {
    active?.controller.abort();
    if (active?.timer !== undefined) clearTimeout(active.timer);
    active = null;
  };
  const stopParser = () => {
    if (parser) {
      parser.onmessage = parser.onerror = parser.onmessageerror = null;
      parser.terminate();
      parser = null;
    }
  };
  const reject = (request: ActivePreview, error: unknown) => {
    if (!current(request)) return;
    failedJob = request.job;
    cancelActive();
    options.onError?.(error);
    send();
  };
  const commit = (request: ActivePreview, markup: MarkdownMarkup) => {
    if (!current(request)) return;
    if (pending) {
      cancelActive();
      send();
      return;
    }
    const preview = { source: request.job.source, markup };
    displayed = preview;
    failedJob = null;
    active = null;
    publish(preview);
    send();
  };
  const failed = (error: unknown) => {
    if (disposed) return;
    const job = pending ?? active?.job;
    workerError = error;
    stopParser();
    cancelActive();
    pending = job ?? null;
    send();
  };
  const send = () => {
    if (disposed || active || !pending) return;
    const job = pending;
    const { source, edit, holdMermaid, force } = job;
    if (!force && source === displayed?.source) {
      pending = null;
      return;
    }
    const replacement = displayed && edit ? changedPreviewBlock(displayed, edit) : null;
    if (replacement?.prefix === MERMAID_BLOCK && holdMermaid?.(source, replacement)) return;

    pending = null;
    const request: ActivePreview = {
      id: ++id,
      job,
      replacement,
      phase: parser ? "parse" : "fallback",
      controller: new AbortController(),
    };
    active = request;
    if (!parser) {
      if (source.length > FALLBACK_LIMIT) {
        reject(request, workerError ?? new Error("Markdown preview Worker is unavailable"));
        return;
      }
      request.timer = setTimeout(() => {
        if (!current(request)) return;
        try {
          commit(request, render(source.toString()));
        } catch (error) {
          reject(request, error);
        }
      }, 0);
      return;
    }
    try {
      parser.postMessage({
        id: request.id,
        source: replacement?.text ?? source.toString(),
        fenceMarker: markdownFenceMarker,
        ...(breaks ? { breaks: true } : {}),
      } satisfies PreviewParseRequest);
    } catch (error) {
      failed(error);
    }
  };

  const startParser = () => {
    try {
      const worker = new Worker(new URL("./preview.worker.ts", import.meta.url), { type: "module" });
      parser = worker;
      workerError = undefined;
      worker.onmessage = ({ data }: MessageEvent<PreviewParseResult>) => {
        const request = active;
        if (disposed || parser !== worker || !request || request.phase !== "parse" || request.id !== data.id) return;
        if (pending) {
          cancelActive();
          send();
          return;
        }
        request.phase = "render";
        const { replacement } = request;
        try {
          if (replacement) {
            const { blocks, index, line, endLine, lineDelta, prefix } = replacement;
            const block = sanitizeMarkdownBlock(data.blocks, line, endLine, prefix);
            if (block) {
              const markup = blocks.slice();
              markup[index] = block;
              if (lineDelta) {
                for (let i = index + 1; i < markup.length; i++) {
                  const next = markup[i]!;
                  markup[i] = { ...next, line: next.line + lineDelta, endLine: next.endLine + lineDelta };
                }
              }
              commit(request, markup);
            } else {
              pending = { ...request.job, edit: null, force: true };
              cancelActive();
              send();
            }
          } else if (options.renderBlocks) {
            void options.renderBlocks(data.blocks, request.controller.signal).then(
              (markup) => commit(request, markup),
              (error) => reject(request, error),
            );
          } else {
            commit(request, render(data.blocks));
          }
        } catch (error) {
          reject(request, error);
        }
      };
      worker.onerror = (error) => {
        if (parser === worker) failed(error);
      };
      worker.onmessageerror = (error) => {
        if (parser === worker) failed(error);
      };
    } catch (error) {
      workerError = error;
      parser = null;
    }
  };
  startParser();

  return {
    queue(source: Text, edit: MarkdownEdit | null = null, holdMermaid?: HoldMermaid, force = false) {
      if (disposed) return;
      failedJob = null;
      if (!force && source === active?.job.source) {
        pending = null;
      } else if (force || source !== pending?.source) {
        const previous = force ? null : (pending?.edit ?? active?.job.edit);
        const combined =
          previous && edit && previous.after === edit.before
            ? { before: previous.before, after: edit.after, changes: previous.changes.compose(edit.changes) }
            : force
              ? null
              : edit;
        pending = { source, edit: combined, holdMermaid, force };
      } else {
        pending.holdMermaid = holdMermaid;
      }
      if (pending && active && active.phase !== "parse") cancelActive();
      send();
    },
    flush: send,
    retry() {
      if (disposed || !failedJob) return;
      pending = { ...failedJob, edit: null, force: true };
      failedJob = null;
      if (!parser) startParser();
      send();
    },
    dispose() {
      disposed = true;
      stopParser();
      cancelActive();
      pending = failedJob = null;
    },
  };
}
