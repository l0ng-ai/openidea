/** The open dialogs of the Services view; their code loads with the first. */
import type { ReactNode } from "react";
import { create } from "zustand";

interface Entry {
  id: number;
  node: ReactNode;
}

export const useDialogs = create<{ stack: Entry[] }>(() => ({ stack: [] }));
let seq = 0;

export function openServicesDialog(render: (close: () => void) => ReactNode): void {
  const id = ++seq;
  const close = () => useDialogs.setState((s) => ({ stack: s.stack.filter((e) => e.id !== id) }));
  useDialogs.setState((s) => ({ stack: [...s.stack, { id, node: render(close) }] }));
}
