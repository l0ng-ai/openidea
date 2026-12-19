import { create } from "zustand";

interface Recovery {
  phase: "silent" | "connecting" | "slow" | "failed" | "stopped";
  leave(): void;
  retry(): void;
}

export const usePhoneRecovery = create<{ current: Recovery | null }>(() => ({ current: null }));

/** Reattach window-scoped state without replacing the mounted project or its views. */
interface Participant {
  pause?(): void;
  resume(signal: AbortSignal): Promise<void>;
}

export const phoneParticipants = new Set<Participant>();

export function onPhoneReconnect(participant: Participant) {
  phoneParticipants.add(participant);
  return () => phoneParticipants.delete(participant);
}
