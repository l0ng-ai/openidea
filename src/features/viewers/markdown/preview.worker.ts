import { parseMarkdownBlocks, type MarkdownBlock } from "./render";

export interface PreviewParseRequest {
  id: number;
  source: string;
  fenceMarker: string;
}

export interface PreviewParseResult {
  id: number;
  blocks: MarkdownBlock[];
}

self.onmessage = (event: MessageEvent<PreviewParseRequest>) => {
  const { id, source, fenceMarker } = event.data;
  self.postMessage({ id, blocks: parseMarkdownBlocks(source, fenceMarker) } satisfies PreviewParseResult);
};
