/**
 * Confirmation prompts for external `/api/file` requests (built-in server),
 * shown in the target project window one at a time.
 */
import { create } from "zustand";
import { commands } from "@/platform/ipc";

export interface FileApiConfirmPrompt {
  id: number;
  source: string;
  path: string;
  line: number | null;
}

export const useFileApiConfirm = create<{ queue: FileApiConfirmPrompt[] }>(() => ({ queue: [] }));

export function enqueueFileApiConfirm(p: FileApiConfirmPrompt) {
  useFileApiConfirm.setState((s) => (s.queue.some((q) => q.id === p.id) ? s : { queue: [...s.queue, p] }));
}

/** Drops prompt `id` (answered or timed out). */
export function dropFileApiConfirm(id: number) {
  useFileApiConfirm.setState((s) =>
    s.queue.some((q) => q.id === id) ? { queue: s.queue.filter((q) => q.id !== id) } : s,
  );
}

export function answerFileApiConfirm(p: FileApiConfirmPrompt, allowed: boolean, send = commands.webFileApiConfirm) {
  dropFileApiConfirm(p.id);
  void send(p.id, allowed).catch(() => {});
}
