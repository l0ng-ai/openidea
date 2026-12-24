import { create } from "zustand";
import type { TextEditorHandle } from "@/editor/api";

/** The editor the Export to HTML dialog is open for. */
export const useExportHtml = create<{ editor: TextEditorHandle | null }>(() => ({ editor: null }));
