/** The analysis dialogs that are open; their host (`dialogs.tsx`) loads with the first one. */
import type { ReactNode } from "react";
import { create } from "zustand";

interface Entry {
  id: number;
  render: (close: () => void) => ReactNode;
}

export const useDialogs = create<{ stack: Entry[] }>(() => ({ stack: [] }));
let seq = 0;

/** Shows a dialog; `render` receives the function that closes it. */
export function openDialog(render: (close: () => void) => ReactNode): () => void {
  const id = ++seq;
  const close = () => useDialogs.setState((s) => ({ stack: s.stack.filter((e) => e.id !== id) }));
  useDialogs.setState((s) => ({ stack: [...s.stack, { id, render }] }));
  return close;
}
