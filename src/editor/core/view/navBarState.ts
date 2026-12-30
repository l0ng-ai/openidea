/** What opens the navigation bar's popups, apart from `NavBarPopup.tsx`, which loads on first use. */
import { create } from "zustand";
import { executeAction } from "@/platform/actions";

export const useNavBarPopup = create<{ open: boolean; seq: number }>(() => ({ open: false, seq: 0 }));

export function openNavBarPopup() {
  useNavBarPopup.setState((s) => ({ open: true, seq: s.seq + 1 }));
}

export function revealNavFolder(path: string, closePopup: () => void) {
  closePopup();
  // Let the popup restore focus before the Project view takes it.
  setTimeout(() => void executeAction("navigate.selectInProjectView", path), 0);
}
