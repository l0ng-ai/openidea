import type { MermaidConfig } from "mermaid";
import { finishSplash } from "@/platform/splash";
import { previewRequest } from "./isolatedPreview";
import type { MermaidDrawing } from "./mermaid";

interface MermaidRequest {
  request: number;
  source: string;
  config: MermaidConfig;
}

interface MermaidResult {
  request: number;
  drawing: MermaidDrawing;
}

declare global {
  var openideaMarkdownRendererId: string | undefined;
  var openideaFirstMermaid: MermaidRequest | undefined;
  var openideaDrawMermaid: ((request: MermaidRequest) => void) | undefined;
  var openideaMermaidDrawing: ((result: MermaidResult) => void) | undefined;
}

let sequence = 0;
let pending: { request: number; finish: (drawing: MermaidDrawing | null) => void } | undefined;

export function drawMermaidInPreview(source: string, config: MermaidConfig): Promise<MermaidDrawing | null> {
  const id = globalThis.openideaMarkdownPreviewId;
  if (!id) return Promise.resolve(null);
  const request = ++sequence;
  globalThis.openideaMermaidDrawing ??= ({ request, drawing }) => {
    if (request === pending?.request) pending.finish(drawing);
  };

  return new Promise((resolve) => {
    const finish = (drawing: MermaidDrawing | null) => {
      if (pending?.request !== request) return;
      clearTimeout(timeout);
      pending = undefined;
      resolve(drawing);
    };
    const timeout = setTimeout(() => finish(null), 6000);
    pending = { request, finish };
    const payload: MermaidRequest = { request, source, config };
    void previewRequest(id, { type: "draw", payload: JSON.stringify(payload) }).catch(() => finish(null));
  });
}

export function bootMermaidRenderer(id: string): void {
  const draw = async ({ request, source, config }: MermaidRequest) => {
    const { drawMermaid } = await import("./mermaid");
    const drawing = await drawMermaid(source, JSON.stringify(config), config).catch((error: unknown) => ({
      error: error instanceof Error ? error.message : String(error),
    }));
    const result: MermaidResult = { request, drawing };
    await previewRequest(id, { type: "drawing", payload: JSON.stringify(result) });
  };
  globalThis.openideaDrawMermaid = (request) => {
    void draw(request).catch(() => {});
  };
  const first = globalThis.openideaFirstMermaid;
  delete (globalThis as { openideaFirstMermaid?: MermaidRequest }).openideaFirstMermaid;
  finishSplash();
  if (first) globalThis.openideaDrawMermaid(first);
}
