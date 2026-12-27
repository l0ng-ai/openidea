import { create } from "zustand";

export const useResourceBundle = create<{ directory: string | null; seq: number }>(() => ({ directory: null, seq: 0 }));

export function openResourceBundleDialog(directory: string) {
  useResourceBundle.setState((s) => ({ directory, seq: s.seq + 1 }));
}
