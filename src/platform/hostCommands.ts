import { create } from "zustand";
import { useRemote } from "./remote";

/** A phone connects to a desktop or directly to a host without entering desktop remote mode. */
export const usePairedHost = create<{ commands: string[]; host: boolean } | null>(() => null);

/** The connection that owns project commands. Local builds have all their own commands. */
export function commandSession() {
  return useRemote.getState().session ?? usePairedHost.getState();
}

export function hostSupports(command: string) {
  const session = commandSession();
  return !session || session.commands.includes(command);
}
