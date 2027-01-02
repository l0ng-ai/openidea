import { lazyComponent } from "@/ui";
import { accountAvailable } from "@/workbench/account";
import { registerSettingsPage } from "@/workbench/contributions";

/** Settings › Account, in builds with an account service. */
export function activateSettingsPages(): () => void {
  let dispose: (() => void) | undefined;
  let live = true;
  void accountAvailable().then((available) => {
    if (!available || !live) return;
    dispose = registerSettingsPage({
      id: "general.account",
      title: "Account",
      order: 5,
      keywords: ["sign in", "login", "log in", "sign out", "github", "openidea account", "devices"],
      component: lazyComponent(() => import("./AccountPage").then((m) => m.AccountPage)),
    });
  });
  return () => {
    live = false;
    dispose?.();
  };
}
