import { create } from "zustand";
import type { FileTemplate } from "./model";

interface Request {
  directory: string;
  templateId?: string;
  /** Prefilled name (e.g. Go to Test › Create New Test…). */
  name?: string;
  /** Preselected kind id. */
  kindId?: string;
  /** An ad-hoc template contributed by another feature (New › HTTP Request). */
  template?: FileTemplate;
}

export const useNewFile = create<{ request: Request | null; seq: number }>(() => ({ request: null, seq: 0 }));

export function openNewFileDialog(r: Request) {
  useNewFile.setState((s) => ({ request: r, seq: s.seq + 1 }));
}
