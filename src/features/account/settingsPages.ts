import { commands, isTauri } from "@/platform/ipc";
import { useFormFactor } from "@/platform/formFactor";
import { isWebMode } from "@/platform/webBridge";
import { lazyComponent } from "@/ui";
import { registerSettingsPage } from "@/workbench/contributions";

/** Settings › Account, in builds with an account service. The account belongs to the desktop app. */
export function activateSettingsPages(): () => void {
  if (!isTauri() || isWebMode() || useFormFactor.getState().formFactor === "phone") return () => {};
  let dispose: (() => void) | undefined;
  let live = true;
  void commands
    .accountAvailable()
    .then((available) => {
      if (!available || !live) return;
      dispose = registerSettingsPage({
        id: "general.account",
        title: "Account",
        order: 5,
        keywords: ["sign in", "login", "log in", "sign out", "github", "openidea account", "devices"],
        component: lazyComponent(() => import("./AccountPage").then((m) => m.AccountPage)),
      });
    })
    .catch(() => {});
  return () => {
    live = false;
    dispose?.();
  };
}
