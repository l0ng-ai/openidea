import { create } from "zustand";

export const useVimActionList = create<{ open: boolean; query: string; nonce: number }>(() => ({
  open: false,
  query: "",
  nonce: 0,
}));

export function showVimActionList(query = "") {
  useVimActionList.setState((s) => ({ open: true, query, nonce: s.nonce + 1 }));
}

export function closeVimActionList() {
  useVimActionList.setState({ open: false });
}
