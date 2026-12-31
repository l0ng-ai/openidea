import { create } from "zustand";
import type { TextEditorHandle } from "@/editor/api";

/** Project view items to export as HTML: file or folder paths; `dirs[i]` marks a folder. */
export interface ExportTargets {
  paths: string[];
  dirs: boolean[];
}

/** What the Export to HTML dialog is open for: the active editor, or Project view items. */
export const useExportHtml = create<{ editor: TextEditorHandle | null; targets: ExportTargets | null }>(() => ({
  editor: null,
  targets: null,
}));
