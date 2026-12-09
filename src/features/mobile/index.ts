/**
 * Mobile companion pairing: Tools › Pair Mobile Device… dialog for zero-account
 * QR SSH public key deployment and paired device revocation.
 */
import { registerActions } from "@/platform/actions";
import { registerOverlay } from "@/workbench/contributions";
import { openMobilePairDialog, PairMobileDialogHost, useMobilePairDialog } from "./PairMobileDialog";

export function activate(): () => void {
  const disposers = [
    registerOverlay({ id: "mobile.pairDialog", component: PairMobileDialogHost }),
    registerActions([
      {
        id: "mobile.pairSshDevice",
        title: "Pair Mobile over SSH…",
        description: "Show a single-use QR code to deploy your phone's SSH public key to this machine.",
        category: "Tools",
        icon: "mobile",
        keywords: ["mobile", "phone", "qr", "ssh", "pair", "companion"],
        run: () => openMobilePairDialog(),
      },
    ]),
  ];
  return () => {
    disposers.reverse().forEach((d) => d());
    useMobilePairDialog.setState({ open: false });
  };
}
