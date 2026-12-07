import type { Text } from "@codemirror/state";
import { markdownFenceMarker, sanitizeMarkdownBlock, type createMarkdownMarkupRenderer } from "./render";
import { changedPreviewBlock, MERMAID_BLOCK, type MarkdownEdit, type RenderedMarkdown } from "./previewEdits";
import type { PreviewParseRequest, PreviewParseResult } from "./preview.worker";

type HoldMermaid = (source: Text, block: { line: number; endLine: number }) => boolean;
type PreviewJob = { source: Text; edit: MarkdownEdit | null; holdMermaid?: HoldMermaid; force?: boolean };

export function createPreviewWorker(
  render: ReturnType<typeof createMarkdownMarkupRenderer>,
  publish: (preview: RenderedMarkdown) => void,
  initial: RenderedMarkdown,
  breaks = false,
) {
  let parser: Worker | null = null;
  let active: {
    id: number;
    source: Text;
    replacement: ReturnType<typeof changedPreviewBlock>;
  } | null = null;
  let pending: PreviewJob | null = null;
  let displayed = initial;
  let id = 0;

  const commit = (preview: RenderedMarkdown) => {
    displayed = preview;
    publish(preview);
  };
  const failed = () => {
    const source = pending?.source ?? active?.source;
    parser?.terminate();
    parser = null;
    active = pending = null;
    if (source) commit({ source, markup: render(source.toString()) });
  };
  const send = () => {
    if (active || !pending) return;
    const { source, edit, holdMermaid, force } = pending;
    if (!force && source === displayed.source) {
      pending = null;
      return;
    }
    const replacement = edit ? changedPreviewBlock(displayed, edit) : null;
    if (replacement?.prefix === MERMAID_BLOCK && holdMermaid?.(source, replacement)) return;

    pending = null;
    if (!parser) {
      commit({ source, markup: render(source.toString()) });
      return;
    }
    active = { id: ++id, source, replacement };
    try {
      parser.postMessage({
        id,
        source: replacement?.text ?? source.toString(),
        fenceMarker: markdownFenceMarker,
        ...(breaks ? { breaks: true } : {}),
      } satisfies PreviewParseRequest);
    } catch {
      failed();
    }
  };

  try {
    parser = new Worker(new URL("./preview.worker.ts", import.meta.url), { type: "module" });
    parser.onmessage = ({ data }: MessageEvent<PreviewParseResult>) => {
      if (!active || active.id !== data.id) return;
      const { source, replacement } = active;
      active = null;
      if (!pending || pending.source !== displayed.source) {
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
            commit({ source, markup });
          } else {
            pending ??= { source, edit: null };
          }
        } else {
          commit({ source, markup: render(data.blocks) });
        }
      }
      send();
    };
    parser.onerror = failed;
    parser.onmessageerror = failed;
  } catch {
    parser = null;
  }
  return {
    queue(source: Text, edit: MarkdownEdit | null = null, holdMermaid?: HoldMermaid, force = false) {
      if (!force && source === active?.source) {
        pending = null;
      } else if (force || source !== pending?.source) {
        const previous = force ? null : pending?.edit;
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
      send();
    },
    flush: send,
    dispose() {
      parser?.terminate();
      parser = null;
      active = pending = null;
    },
  };
}
