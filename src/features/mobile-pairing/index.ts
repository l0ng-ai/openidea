/**
 * Pairing phones with this desktop or directly with the active remote host.
 */
import { registerAction } from "@/platform/actions";
import { registerMenuSlotItem, registerOverlay } from "@/workbench/contributions";
import { PairHost } from "./PairDialog";
import { openPairDialog, pairingHost } from "./model";

export function activate(): () => void {
  const pair = {
    id: "mobile.pair",
    title: "Pair Mobile Device…",
    description: "Shows a QR code to scan with OpenIDEA on a phone, and the phones paired with this computer.",
    category: "Tools",
    icon: "mobile",
    keywords: ["phone", "mobile", "ios", "android", "pair", "qr", "remote"],
    run: () => openPairDialog(),
  };
  const disposers = [
    registerOverlay({ id: pair.id, component: PairHost }),
    registerAction(pair),
    registerAction({
      id: "mobile.pairRemote",
      title: "Pair Mobile Device with Remote Host…",
      category: pair.category,
      icon: pair.icon,
      keywords: pair.keywords,
      when: "projectRemote && !remoteConnectionLost",
      enabled: ({ arg }) => {
        const host = pairingHost();
        return !!host && (arg === undefined || arg === host);
      },
      run: () => {
        const host = pairingHost();
        if (host) openPairDialog(host);
      },
    }),
    registerMenuSlotItem("pluginTools", { action: pair.id, label: pair.title }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
