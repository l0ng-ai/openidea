import type { ChangeSet, Text } from "@codemirror/state";
import { resolveTokenColor, toHex } from "@/platform/cssColor";
import { isTauri } from "@/platform/ipc";
import { guessOs } from "@/platform/platformInfo";
import { invokeLocal } from "@/platform/tauriCore";
import { isWebMode } from "@/platform/webBridge";
import type { MarkdownPreviewRequest, Settings } from "@/bindings";
import type { LiveMarkdown } from "./live";
import type { MdxOperation, MdxReply } from "./isolatedMdx";
import type { LinkTarget } from "./render";

export type PreviewPosition = Pick<
  LiveMarkdown,
  | "topLine"
  | "scrollSeq"
  | "sourceAtEnd"
  | "caretLine"
  | "caretSeq"
  | "find"
  | "editorSelection"
  | "fontZoom"
  | "previewTop"
>;

export type PreviewUpdate =
  | {
      type: "document";
      revision: number;
      path: string;
      sync: boolean;
      mdx?: boolean;
      mdxTrusted?: boolean;
      liveMdx?: boolean;
      position: PreviewPosition;
      text?: string;
      changes?: ReturnType<ChangeSet["toJSON"]>;
    }
  | { type: "position"; sync: boolean; position: PreviewPosition }
  | { type: "find" }
  | { type: "dropHighlight"; rect: { top: number; left: number; width: number; height: number } | null }
  | { type: "mdxResult"; request: number; reply: MdxReply }
  | { type: "mdxRefresh" }
  | { type: "image"; request: number; data: string | null }
  | { type: "theme"; dataset: Record<string, string | undefined>; style: string; settings: Settings | null };

export type PreviewReport =
  | { type: "ready" }
  | { type: "contentReady"; revision: number }
  | { type: "inlineMedia" }
  | { type: "mdxMode"; live: boolean }
  | { type: "mdxRequest"; request: number; operation: MdxOperation }
  | { type: "settled"; revision: number; fences: Array<{ from: number; to: number }> }
  | { type: "navigate"; target: Extract<LinkTarget, { kind: "file" | "external" }>; docsHref?: string }
  | { type: "scroll"; top: number }
  | { type: "shownLine"; line: number | null }
  | { type: "zoom"; delta: number }
  | { type: "image"; request: number; path: string; docsSrc?: string }
  | { type: "copy"; text: string }
  | { type: "saveDiagram"; png: string };

declare global {
  var openideaMarkdownPreviewId: string | undefined;
  var openideaReceiveMarkdownPreview: ((update: PreviewUpdate) => void) | undefined;
  var openideaMarkdownPreviewReport: ((id: string, message: PreviewReport) => void) | undefined;
}

export function previewRequest(id: string, request: MarkdownPreviewRequest): Promise<void> {
  return invokeLocal("markdown_preview", { id, request });
}

export function supportsIsolatedMarkdownPreview(): boolean {
  return isTauri() && !isWebMode() && guessOs() === "macos";
}

export function reportPreview(message: PreviewReport): Promise<void> {
  const id = globalThis.openideaMarkdownPreviewId;
  return id
    ? previewRequest(id, {
        type: "report",
        payload: JSON.stringify(message),
      })
    : Promise.resolve();
}

interface PreviewSurface {
  id: string;
  nextRevision: number;
  ready: boolean;
  opened: Promise<void>;
  presented: boolean;
  latest?: PreviewRevision;
  sent?: PreviewRevision & { revision: number; liveMdx?: boolean };
  waiting: boolean;
  fences: Array<{ from: number; to: number }>;
  lastEdit: number;
  previousPosition: string;
  receive?: (message: PreviewReport) => void;
  release?: ReturnType<typeof setTimeout>;
}

const surfaces = new Map<string, PreviewSurface>();
const surfacesById = new Map<string, PreviewSurface>();

export function hasPreview(key: string): boolean {
  return surfaces.has(key);
}

export function openPreview(key: string, { width, height }: DOMRect): PreviewSurface {
  const retained = surfaces.get(key);
  if (retained) {
    clearTimeout(retained.release);
    retained.release = undefined;
    return retained;
  }
  globalThis.openideaMarkdownPreviewReport ??= (id, message) => {
    const surface = surfacesById.get(id);
    if (!surface) return;
    if (message.type === "ready") surface.ready = true;
    surface.receive?.(message);
  };
  const id = crypto.randomUUID().replaceAll("-", "");
  const color = resolveTokenColor("--bg-editor") ?? resolveTokenColor("--bg-app");
  const surface: PreviewSurface = {
    id,
    nextRevision: 0,
    ready: false,
    opened: previewRequest(id, {
      type: "open",
      width: Math.max(1, width),
      height: Math.max(1, height),
      background: color ? toHex(color) : null,
    }),
    presented: false,
    waiting: false,
    fences: [],
    lastEdit: 0,
    previousPosition: "",
  };
  surfaces.set(key, surface);
  surfacesById.set(id, surface);
  return surface;
}

export function releasePreview(key: string, surface: PreviewSurface): void {
  surface.receive = undefined;
  const { id } = surface;
  if (surface.presented) void previewRequest(id, { type: "hide" }).catch(() => {});
  // A split unmounts the old pane before mounting the same tab in the new layout.
  surface.release = setTimeout(() => {
    surfaces.delete(key);
    surfacesById.delete(id);
    void surface.opened.then(() => previewRequest(id, { type: "close" })).catch(() => {});
  }, 0);
}

export function previewPosition(state: LiveMarkdown): PreviewPosition {
  const { topLine, scrollSeq, sourceAtEnd, caretLine, caretSeq, find, editorSelection, fontZoom, previewTop } = state;
  return { topLine, scrollSeq, sourceAtEnd, caretLine, caretSeq, find, editorSelection, fontZoom, previewTop };
}

export interface PreviewRevision {
  text: Text;
  changes: ChangeSet | null;
}

let nextImage = 0;
const previewImages = new Map<number, (data: string | null) => void>();

export function requestPreviewImage(path: string, docsSrc?: string): Promise<string> {
  const request = ++nextImage;
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("Could not load the Markdown image"));
    const timeout = setTimeout(() => {
      previewImages.delete(request);
      fail();
    }, 5000);
    const finish = (data: string | null) => {
      clearTimeout(timeout);
      previewImages.delete(request);
      if (data) resolve(data);
      else fail();
    };
    previewImages.set(request, finish);
    void reportPreview({ type: "image", request, path, docsSrc }).catch(() => finish(null));
  });
}

export function finishPreviewImage(request: number, data: string | null): void {
  previewImages.get(request)?.(data);
}
