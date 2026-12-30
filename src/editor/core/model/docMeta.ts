/** Reactive per-path document metadata and outlines (kept free of CodeMirror imports). */
import { create } from "zustand";
import type { DocId, LineEnding, OutlineItem } from "@/platform/ipc";

export type Banner = "binary" | "tooLarge" | "codeInsightDisabled" | "readOnly" | null;

export interface DocMeta {
  doc: DocId;
  path: string;
  language: string;
  uiMode: string | null;
  encoding: string;
  hasBom: boolean;
  lineEnding: LineEnding;
  readOnly: boolean;
  dirty: boolean;
  /** "Reload with Encoding" can re-decode this document's source bytes. */
  canReloadEncoding: boolean;
  banner: Banner;
  indent: { tabSize: number; insertSpaces: boolean; indentSize?: number };
}

/** Reactive per-path document metadata (tabs, status bar, banners). */
export const useDocMeta = create<Record<string, DocMeta>>(() => ({}));
/** Outline per path for breadcrumbs (refreshed after edits settle). */
export const useOutline = create<Record<string, OutlineItem[]>>(() => ({}));
