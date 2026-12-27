import { create } from "zustand";

interface Request {
  path: string;
  /** Snapshot of the editor buffer, including edits that have not been saved to disk. */
  body: string;
}

export const useSaveFileTemplate = create<{ request: Request | null; seq: number }>(() => ({ request: null, seq: 0 }));

export function openSaveFileTemplateDialog(request: Request) {
  useSaveFileTemplate.setState((s) => ({ request, seq: s.seq + 1 }));
}
