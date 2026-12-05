import { parseMarkdownBlocks, type MarkdownBlock } from "./render";

export interface PreviewParseRequest {
  id: number;
  source: string;
  fenceMarker: string;
  breaks?: boolean;
}

export interface PreviewParseResult {
  id: number;
  blocks: MarkdownBlock[];
}

self.onmessage = (event: MessageEvent<PreviewParseRequest>) => {
  const { id, source, fenceMarker, breaks } = event.data;
  self.postMessage({ id, blocks: parseMarkdownBlocks(source, fenceMarker, !!breaks) } satisfies PreviewParseResult);
};
