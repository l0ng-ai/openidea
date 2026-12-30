import { create } from "zustand";
import type { LanguageInfo_Serialize as LanguageInfo } from "@/platform/ipc";

/** What Associate with File Type… asks about; null while its dialog is closed. */
export interface AssociateFileTypeRequest {
  /** The file's name, without folders. */
  name: string;
  /** Selected at first: the file's own override. */
  language: string | null;
  languages: readonly LanguageInfo[];
}

export const useAssociateFileType = create<{ request: AssociateFileTypeRequest | null }>(() => ({ request: null }));
