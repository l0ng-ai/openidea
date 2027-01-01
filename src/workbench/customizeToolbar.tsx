/** Opens the Customize Main Toolbar dialog, whose code loads then. */
import { create } from "zustand";
import { lazyComponent } from "@/ui/lazy";

export const CustomizeDialog = lazyComponent(() => import("./MainToolbarDialog").then((m) => m.CustomizeDialog));

const useCustomize = create<{ open: boolean }>(() => ({ open: false }));
export const showCustomizeToolbar = () => useCustomize.setState({ open: true });

export function MainToolbarDialogHost() {
  const open = useCustomize((s) => s.open);
  return open ? <CustomizeDialog onClose={() => useCustomize.setState({ open: false })} /> : null;
}
