import { create } from "zustand";
import type { MobileDevice, MobilePairing, RemoteSession } from "@/platform/ipc";
import { remoteInvoke, useRemote } from "@/platform/remote";

export const usePairDialog = create<{ open: boolean; remote: RemoteSession | null }>(() => ({
  open: false,
  remote: null,
}));

export function openPairDialog(remote: RemoteSession | null = null) {
  usePairDialog.setState({ open: true, remote });
}

export function closePairDialog() {
  usePairDialog.setState({ open: false, remote: null });
}

export function pairingHost() {
  const { session, lost, reconnecting } = useRemote.getState();
  return !lost && !reconnecting && (session?.target.kind === "ssh" || session?.target.kind === "iroh") ? session : null;
}

export type Pairing = MobilePairing & { requestId?: number };

interface Peer {
  id: string;
  name: string;
  role: "mobile" | "desktop";
  pairedAt: number;
  online: boolean;
}

export async function remoteDevices(): Promise<MobileDevice[]> {
  const peers = await remoteInvoke<Peer[]>("pair_devices");
  return peers
    .filter((peer) => peer.role === "mobile")
    .map(({ id, name, pairedAt, online }) => ({ id, name, pairedAtMs: pairedAt * 1000, online }));
}

/** `m:ss` for a countdown of `seconds`. */
export function countdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
